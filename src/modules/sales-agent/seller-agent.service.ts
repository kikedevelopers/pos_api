import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import type { SalesBotConfig } from '@/config/sales-bot.config';
import { GeminiClient } from '@/modules/ai/internal/gemini-client';
import { buildGeminiRequest, hasSendableContent } from '@/modules/ai/internal/gemini-request';
import type { ChatTurn, GeminiContent, GeminiPart } from '@/modules/ai/internal/gemini.types';
import { todayUtcDate } from '@/modules/reports/internal/range';

import { nowBogota } from '@/common/utils/dayjs';

import { buildSellerGreeting, timeOfDayFromHour } from './internal/greeting';
import {
  buildSellerSystemPrompt,
  MAX_PROMPT_CATEGORIES,
  MAX_PROMPT_UNAVAILABLE,
  SELLER_ASSISTANT_NAME,
} from './internal/seller-prompt';
import { isBsuid } from './channels/whatsapp/whatsapp-recipient';
import { MARKED_OUT_SQL } from './internal/availability';
import { SELLER_TOOLS } from './internal/seller-tools';
import {
  buildHoursState,
  CLOSED_OFF_TOPIC_LIMIT,
  FOLLOW_UP_PROMPT_BLOCK,
  ORDER_INTEREST_MESSAGE,
  ORDER_INTEREST_TOOL,
  ORDER_TOOLS,
} from './internal/business-hours-prompt';
import type { BusinessHours } from '@/modules/companies/entities/business-hours.type';
import {
  SELLABLE_SQL,
  SellerToolRunner,
  type SellerToolContext,
} from './internal/seller-tool-runner';
import { accessibleProductsPredicate } from '@/modules/products/internal/accessible-products.helper';
import type { ClosedOrder, ProductPhoto, SellerReply } from './internal/types';
import { DEFAULT_SALES_BOT_DELIVERY_MODES } from './entities/sales-bot-settings.entity';
import { SalesBotSettingsService } from './sales-bot-settings.service';
import { ReplyGroundingService } from './reply-grounding.service';
import { correctionMessage, UNVERIFIED_REPLY } from './internal/grounding';
import { ConversationGuardService } from './conversation-guard.service';
import type { SessionKey } from './internal/session-store';
import { buildOffTopicClassifierPrompt, parseOffTopicVerdict } from './internal/off-topic';
import { SellerCartService } from './seller-cart.service';
import { SalesAgentAccessService } from '@/modules/sales-agent-access/sales-agent-access.service';
import { addUsage, EMPTY_USAGE } from '@/modules/ai/internal/ai-usage';
import { describeCartForPrompt } from './internal/cart';
import { followUpSendAt } from './internal/pending-chats';
import { PendingChatsService } from './pending-chats.service';
import { ReplyStopwatch } from './internal/reply-timing';

/** Opciones por mensaje que el canal le pasa al vendedor. */
export interface SellerMessageOptions {
  /** `true` si es el primer mensaje del cliente hoy (hora Colombia). */
  firstMessageOfDay?: boolean;
  /**
   * El canal puede enviar fotos de productos: devuelve los productos cuya foto
   * ya se envió hoy en el chat (no se repiten). Sin esto, el agente no adjunta
   * fotos.
   */
  photosSentToday?: () => Promise<Set<number>>;
  /**
   * Se aborta si el cliente escribió otra vez y conviene rehacer la respuesta
   * con todo. La respuesta abortada vuelve con `aborted: true` (no se envía).
   */
  signal?: AbortSignal;
  /**
   * Se llama justo ANTES de algo irreversible (cerrar, cambiar o cancelar un
   * pedido): desde ahí la respuesta ya no debe abortarse.
   */
  onCommit?: () => void;
  /** Cuándo llegó el primer mensaje de la ráfaga (epoch ms), para medir la cola. */
  receivedAt?: number;
}

/** Tope de una ronda de la IA (con un reintento) antes de darla por caída. */
export const SELLER_ROUND_TIMEOUT_MS = 20_000;
/** Tope de una respuesta completa: el cliente nunca espera más que esto. */
export const SELLER_REPLY_BUDGET_MS = 40_000;

/** Herramientas que cambian pedidos: al llamarlas la respuesta ya no se aborta. */
const COMMITTING_TOOLS: ReadonlySet<string> = new Set([
  'close_order',
  'modify_last_order',
  'cancel_last_order',
]);

/** El cliente escribió de nuevo y la respuesta se rehará con todo. */
class SellerAbortedError extends Error {
  constructor() {
    super('La respuesta del vendedor se canceló por un mensaje nuevo.');
  }
}

const SELLER_TIMEOUT_ERROR = 'La IA tardó demasiado en responder.';

/** Datos públicos del negocio para el vendedor. */
interface BusinessProfile {
  name: string;
  address: string | null;
  phone: string | null;
  /** Categorías con productos vendibles (para responder "¿venden X?"). */
  categories: string[];
}

/** Vigencia de la caché de datos del negocio (5 min). */
const BUSINESS_PROFILE_TTL_MS = 5 * 60 * 1000;

/** Nota de voz del cliente (base64) que el canal descargó. */
export interface SellerAudioInput {
  /** Negocio que recibe la nota de voz (su consumo de IA suma a la cuenta). */
  companyId: number;
  /** Contenido del audio en base64 (sin prefijo `data:`). */
  data: string;
  /** Tipo MIME (`audio/ogg; codecs=opus` en WhatsApp/Telegram). */
  mime_type: string;
}

/** Tope del audio en base64 (~12 MB): notas de voz de varios minutos caben. */
export const MAX_AUDIO_BASE64_LENGTH = 16 * 1024 * 1024;

/** Respuesta cuando no se pudo entender (o procesar) una nota de voz. */
export const AUDIO_NOT_UNDERSTOOD_REPLY =
  'Uy, no logré escuchar bien tu audio 🙈 ¿Me lo escribes o me mandas otro, por favor?';

const TRANSCRIBE_INSTRUCTION =
  'Transcribe literalmente lo que dice esta nota de voz (español de Colombia). Devuelve SOLO el texto dicho, sin comillas, etiquetas ni comentarios. Si no hay voz o no se entiende nada, responde exactamente: [inaudible]';

/** Último recurso cuando el servidor no tiene IA o algo falla feo. */
/**
 * Se agotaron las rondas sin respuesta del modelo. NUNCA promete volver ("dame
 * un momento"): el agente no puede escribir por su cuenta; le pide al cliente
 * que lo repita para seguir.
 */
export const ROUNDS_EXHAUSTED_REPLY =
  'Quiero asegurarme de anotarlo bien: ¿me confirmas de nuevo lo último que necesitas, por favor? 🙏';

const throwIfAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) {
    throw new SellerAbortedError();
  }
};

const FALLBACK_REPLY =
  'Disculpa, en este momento no puedo atenderte por aquí. Por favor intenta de nuevo en unos minutos. 🙏';

/**
 * Cerebro del vendedor Place para canales de chat. Orquesta el ciclo de Gemini
 * con function calling (igual que el chat del dueño, pero SIN streaming: el bot
 * responde un mensaje completo) usando la persona de vendedor y solo las
 * herramientas de inventario del negocio.
 */
@Injectable()
export class SalesAgentService {
  private readonly logger = new Logger(SalesAgentService.name);
  private readonly profileCache = new Map<number, { profile: BusinessProfile; at: number }>();

  constructor(
    private readonly configService: ConfigService,
    private readonly gemini: GeminiClient,
    private readonly toolRunner: SellerToolRunner,
    private readonly dataSource: DataSource,
    private readonly botSettings: SalesBotSettingsService,
    private readonly cart: SellerCartService,
    private readonly access: SalesAgentAccessService,
    private readonly guard: ConversationGuardService,
    private readonly grounding: ReplyGroundingService,
    private readonly pending: PendingChatsService,
  ) {}

  private get config(): SalesBotConfig {
    return this.configService.getOrThrow<SalesBotConfig>('salesBot');
  }

  /**
   * Precarga lo que el agente consulta en cada respuesta (datos del negocio y
   * ajustes), para que el primer mensaje tras un reinicio no pague consultas en
   * frío. Nunca lanza.
   */
  async warmUp(companyId: number): Promise<void> {
    try {
      await Promise.all([this.businessProfile(companyId), this.botSettings.get(companyId)]);
    } catch (error) {
      this.logger.warn({ err: error, companyId }, 'No se pudo precargar el agente.');
    }
  }

  /** `true` si el vendedor puede operar (IA configurada en el servidor). */
  isReady(): boolean {
    return this.gemini.isEnabled();
  }

  /**
   * El agente de ventas SOLO atiende con la cuenta de IA propia del negocio
   * (Configuraciones → Inteligencia artificial).
   */
  hasOwnAi(companyId: number): Promise<boolean> {
    return this.gemini.hasOwnAccount(companyId);
  }

  /**
   * Atiende un mensaje del cliente. `turns` ya incluye el mensaje nuevo al final.
   * Nunca lanza: cualquier fallo se traduce en una respuesta cordial para no
   * dejar al cliente en visto.
   */
  async handleMessage(
    context: SellerToolContext,
    turns: ChatTurn[],
    options: SellerMessageOptions = {},
  ): Promise<SellerReply> {
    // Sin IA propia no responde: el mensaje queda en Agente → Chats.
    if (!(await this.hasOwnAi(context.companyId))) {
      return { reply: '', orders: [], silent: true };
    }

    try {
      // Filtro anti-troll: una conversación EN SILENCIO no pasa por el agente
      // (miles de tokens); un clasificador mínimo decide si volvió a ser algo
      // del negocio. Si no, no se responde nada.
      if (context.conversation) {
        const state = await this.guard.get(context.conversation);
        if (state.muted) {
          if (!(await this.isAboutBusiness(context.companyId, trailingUserText(turns)))) {
            return { reply: '', orders: [], silent: true };
          }
          await this.guard.unmute(context.conversation);
        }
      }

      const turn = { offTopic: false };
      const result = await this.run(context, turns, options, turn);
      // Un mensaje del negocio reinicia el conteo de fuera de tema.
      if (context.conversation && !turn.offTopic) {
        await this.guard.resetStrikes(context.conversation);
      }
      await this.trackPending(context, result);
      return result;
    } catch (error) {
      if (error instanceof SellerAbortedError || options.signal?.aborted) {
        return { reply: '', orders: [], aborted: true };
      }
      this.logger.error(
        { err: error, companyId: context.companyId, channel: context.channel },
        'Fallo atendiendo mensaje del vendedor',
      );
      if (context.conversation) {
        await this.pending.flagError(context.conversation, 'exception');
      }
      return { reply: FALLBACK_REPLY, orders: [] };
    }
  }

  /** Deja al día Agente → Pendientes según cómo salió la respuesta. */
  private async trackPending(context: SellerToolContext, result: SellerReply): Promise<void> {
    const key = context.conversation;
    if (!key || result.aborted || result.silent) {
      return;
    }

    const sendAt = followUpSendAt(await this.businessHours(context.companyId));
    if (result.failure) {
      await this.pending.flagError(key, result.failure);
    } else if (result.reply) {
      await this.pending.markAnswered(key, { businessOpen: sendAt === null });
    }
    if (result.order_interest && sendAt) {
      await this.pending.scheduleFollowUp(key, sendAt);
    }
  }

  /**
   * Transcribe una nota de voz del cliente a texto, para atenderla como un
   * mensaje escrito (misma memoria, mismo flujo en todos los canales). Devuelve
   * `null` si no hay IA, el audio no es válido o no se entendió nada. Nunca lanza.
   */
  async transcribeAudio(audio: SellerAudioInput): Promise<string | null> {
    const data = audio.data?.trim() ?? '';
    const mimeType = audio.mime_type?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!data || !mimeType.startsWith('audio/')) {
      return null;
    }
    if (data.length > MAX_AUDIO_BASE64_LENGTH) {
      return null;
    }

    try {
      const body = {
        contents: [
          {
            role: 'user' as const,
            parts: [{ inlineData: { mimeType, data } }, { text: TRANSCRIBE_INSTRUCTION }],
          },
        ],
        generationConfig: {
          temperature: 0,
          topP: 1,
          maxOutputTokens: 2048,
          thinkingConfig: { thinkingBudget: this.config.thinkingBudget },
        },
      };
      const model = this.gemini.resolveModel(this.config.model);
      const result = await this.streamRoundWithRetry(body, model, { companyId: audio.companyId });
      await this.access.recordUsage({
        companyId: audio.companyId,
        kind: 'sales_agent_audio',
        model,
        usage: result.usage,
        rounds: 1,
      });
      const text = result.error ? '' : result.text.trim();
      if (!text || /^\[?inaudible\]?\.?$/i.test(text)) {
        return null;
      }
      return text;
    } catch (error) {
      this.logger.error({ err: error }, 'No se pudo transcribir la nota de voz');
      return null;
    }
  }

  /**
   * Saludo + presentación del vendedor (nombre, negocio, tono de la
   * personalidad y franja horaria de Colombia). Lo usan los canales cuando el
   * cliente reinicia la conversación (/start). No llama a la IA.
   */
  async greeting(companyId: number): Promise<string> {
    const { name: businessName } = await this.businessProfile(companyId);
    // La persona es la misma en todos los canales (ajustes del agente).
    const settings = await this.botSettings.get(companyId);
    return buildSellerGreeting({
      assistantName: settings.bot_name || SELLER_ASSISTANT_NAME,
      businessName,
      personality: settings.personality,
      timeOfDay: timeOfDayFromHour(nowBogota().hour()),
    });
  }

  /** ¿La conversación está en silencio por mensajes fuera de tema? */
  async isMuted(conversation: SessionKey): Promise<boolean> {
    return (await this.guard.get(conversation)).muted;
  }

  /**
   * Clasificador mínimo (unas decenas de tokens): ¿el mensaje es para el
   * negocio? Solo un "SI" claro cuenta; ante un fallo, NO (sigue en silencio).
   */
  private async isAboutBusiness(companyId: number, message: string): Promise<boolean> {
    if (!message.trim()) {
      return false;
    }
    const business = await this.businessProfile(companyId);
    const budget = this.config.thinkingBudget;
    const body = {
      contents: [
        {
          role: 'user' as const,
          parts: [
            {
              text: buildOffTopicClassifierPrompt({
                businessName: business.name,
                categories: business.categories,
                message,
              }),
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        topP: 1,
        maxOutputTokens: budget + 16,
        thinkingConfig: { thinkingBudget: budget },
      },
    };
    const model = this.gemini.resolveModel(this.config.model);
    try {
      const result = await this.streamRoundWithRetry(body, model, { companyId });
      await this.access.recordUsage({
        companyId,
        kind: 'sales_agent',
        model: result.provider_model ?? model,
        usage: result.usage,
        rounds: 1,
      });
      return !result.error && parseOffTopicVerdict(result.text);
    } catch (error) {
      this.logger.warn(
        { err: error, companyId },
        'No pude clasificar el mensaje (sigue en silencio).',
      );
      return false;
    }
  }

  private async run(
    context: SellerToolContext,
    turns: ChatTurn[],
    options: SellerMessageOptions,
    turn: { offTopic: boolean } = { offTopic: false },
  ): Promise<SellerReply> {
    const config = this.config;
    const watch = new ReplyStopwatch(Date.now, options.receivedAt);
    const deadline = Date.now() + SELLER_REPLY_BUDGET_MS;
    const { signal } = options;
    const business = await this.businessProfile(context.companyId);
    const settings = await this.botSettings.get(context.companyId);
    // Entregas: las decide el dueño en "Ajustes del agente", nunca se deducen.
    const deliveryModes = settings.delivery_modes ?? DEFAULT_SALES_BOT_DELIVERY_MODES;
    const deliveryOptions = {
      pickupAvailable: deliveryModes.includes('pickup'),
      deliveryAvailable: deliveryModes.includes('delivery'),
    };
    // Dónde se recoge: la del ajuste o, si no la puso, la del negocio.
    const pickupAddress = settings.pickup_address?.trim() || business.address;
    const cart = context.conversation ? await this.cart.get(context.conversation) : null;
    const model = this.gemini.resolveModel(config.model);
    const hours = buildHoursState(await this.businessHours(context.companyId));
    // Cerrado y con el seguimiento encendido: se anota a quien quiera pedir.
    const followUp =
      hours.closed &&
      settings.after_hours_follow_up_enabled === true &&
      Boolean(context.conversation);
    // Un pedido a medias cuando cerramos ya es intención de compra.
    let orderInterest = followUp && (cart?.items.length ?? 0) > 0;
    const interest = (): Pick<SellerReply, 'order_interest'> =>
      orderInterest ? { order_interest: true } : {};

    const systemPrompt = buildSellerSystemPrompt({
      businessName: business.name,
      businessAddress: business.address,
      businessPhone: business.phone,
      delivery: { ...deliveryOptions, pickupAddress },
      channel: context.channel,
      today: todayUtcDate(),
      customerName: context.chatDisplayName,
      customerPhoneUnknown: context.channel === 'whatsapp' && isBsuid(context.chatId),
      assistantName: settings.bot_name,
      personality: settings.personality,
      firstMessageOfDay: options.firstMessageOfDay,
      timeOfDay: timeOfDayFromHour(nowBogota().hour()),
      stockPolicy: settings.stock_policy,
      ownerStyle: {
        greeting: settings.greeting_style,
        selling: settings.selling_style,
        closing: settings.closing_style,
      },
      paymentMethods: settings.payment_methods,
      paymentInstructions: settings.payment_instructions,
      catalogCategories: business.categories,
      // Sin caché y en cada respuesta: lo que se marca agotado rige al instante.
      unavailableProducts: await this.unavailableProducts(context.companyId),
      // Cerrado no se muestra el carrito: sus instrucciones empujan a cerrar.
      cartBlock:
        context.conversation && !hours.closed
          ? describeCartForPrompt(cart, deliveryOptions)
          : undefined,
      hoursBlock: followUp ? `${hours.block}${FOLLOW_UP_PROMPT_BLOCK}` : hours.block,
    });
    // Las herramientas también obedecen la política de stock (ocultan el stock
    // al modelo cuando el negocio pide ofrecer siempre).
    // Fotos de esta respuesta: la consulta de "ya enviadas hoy" se hace una
    // sola vez y solo si el agente intenta adjuntar alguna.
    const images: ProductPhoto[] = [];
    const sentToday = options.photosSentToday;
    let sentTodayOnce: Promise<Set<number>> | null = null;
    const toolContext: SellerToolContext = {
      ...context,
      stockPolicy: settings.stock_policy,
      // Cerrado el filtro es estricto, aunque de día esté más suelto o apagado.
      offTopicLimit: hours.closed ? CLOSED_OFF_TOPIC_LIMIT : settings.off_topic_limit,
      ...(hours.closed ? { ordersClosed: true } : {}),
      ...deliveryOptions,
      ...(sentToday
        ? {
            photos: {
              picked: images,
              sentToday: () => (sentTodayOnce ??= sentToday()),
            },
          }
        : {}),
    };

    const body = buildGeminiRequest({
      turns,
      systemPrompt,
      temperature: config.temperature,
      maxOutputTokens: config.maxOutputTokens,
      tools: SELLER_TOOLS.filter((tool) =>
        tool.name === ORDER_INTEREST_TOOL
          ? followUp
          : !(hours.closed && ORDER_TOOLS.has(tool.name)),
      ),
    });

    // Vendedor = razonamiento BAJO para responder más rápido sin perder criterio.
    // Con herramientas este modelo NO acepta thinkingBudget 0 (error 400), así que
    // se usa un presupuesto bajo configurable. `thinkingConfig` no está en el tipo
    // compartido (el chat del dueño razona a fondo), por eso se agrega solo aquí.
    (body.generationConfig as { thinkingConfig?: { thinkingBudget: number } }).thinkingConfig = {
      thinkingBudget: config.thinkingBudget,
    };

    if (!hasSendableContent(body)) {
      return { reply: '¿En qué te puedo ayudar? 😊', orders: [] };
    }

    const orders: ClosedOrder[] = [];
    // Avisos de texto para el negocio (cancelación, solicitud sobre un pedido tomado).
    const notices: string[] = [];
    const roundTexts: string[] = [];
    // Consumo del mensaje: SUMA de todas sus rondas; suma a la IA de la cuenta.
    let usage = EMPTY_USAGE;
    let rounds = 0;
    // Modelo que respondió (la cuenta propia del negocio, si la conectó).
    let usedModel = model;

    // Nada sale sin comprobarse contra el inventario. Con un pedido recién
    // cerrado o cambiado, el texto habla del carrito real y no se toca.
    const unsupportedIn = (reply: string): Promise<string[] | null> =>
      orders.length > 0 || notices.length > 0
        ? Promise.resolve([])
        : this.grounding.findUnsupported({
            companyId: context.companyId,
            reply,
            categories: business.categories,
            stockPolicy: settings.stock_policy,
            signal,
          });
    const verified = async (reply: string): Promise<string> =>
      (await unsupportedIn(reply))?.length === 0 ? reply : UNVERIFIED_REPLY;
    let corrected = false;

    try {
      for (let round = 0; round <= config.maxToolRounds; round += 1) {
        const isLastRound = round === config.maxToolRounds;
        // Última ronda: las herramientas siguen declaradas (el historial las
        // usa) pero con `NONE` el modelo TIENE que responder con texto. Antes se
        // quitaban y a veces igual devolvía otra llamada, y el cliente recibía
        // un "dame un momento" que nunca tenía seguimiento.
        const roundBody: typeof body = isLastRound
          ? { ...body, toolConfig: { functionCallingConfig: { mode: 'NONE' } } }
          : body;

        throwIfAborted(signal);
        const result = await watch.round(() =>
          this.streamRoundWithRetry(roundBody, model, {
            signal,
            deadline,
            companyId: context.companyId,
          }),
        );
        usage = addUsage(usage, result.usage);
        if (result.provider_model) {
          usedModel = result.provider_model;
        }
        rounds += 1;

        if (result.error) {
          watch.timedOut = result.error === SELLER_TIMEOUT_ERROR;
          const partial = joinTexts(roundTexts);
          return withImages(
            {
              reply: partial ? await verified(partial) : FALLBACK_REPLY,
              orders,
              notices,
              ...(partial ? {} : { failure: 'model_error' as const }),
              ...interest(),
            },
            images,
          );
        }

        if (result.text.trim().length > 0) {
          roundTexts.push(result.text.trim());
        }

        // Sin llamadas a herramientas → el vendedor ya respondió.
        if (result.functionCalls.length === 0) {
          const reply = joinTexts(roundTexts);
          if (!reply) {
            // El modelo no dijo nada: sin pedido ni aviso, es un fallo.
            const unanswered = orders.length === 0 && notices.length === 0 && !turn.offTopic;
            return withImages(
              {
                reply: '¿Te puedo ayudar con algo más? 😊',
                orders,
                notices,
                ...(unanswered ? { failure: 'empty_reply' as const } : {}),
                ...interest(),
              },
              images,
            );
          }
          const unsupported = await unsupportedIn(reply);
          throwIfAborted(signal);
          if (unsupported?.length === 0) {
            return withImages({ reply, orders, notices, ...interest() }, images);
          }
          this.logger.warn(
            { companyId: context.companyId, unsupported, corrected },
            'Respuesta retenida: no coincide con el inventario',
          );
          // Una sola oportunidad de rehacerla (con las herramientas a mano).
          if (corrected || isLastRound) {
            return { reply: UNVERIFIED_REPLY, orders, notices, ...interest() };
          }
          corrected = true;
          roundTexts.length = 0;
          body.contents.push(
            { role: 'model', parts: result.parts.length > 0 ? result.parts : [{ text: reply }] },
            { role: 'user', parts: [{ text: correctionMessage(unsupported) }] },
          );
          continue;
        }

        // Ronda de herramientas: se reenvían las partes del modelo tal cual
        // (incluyen firmas de razonamiento que la API exige devolver intactas).
        const modelContent: GeminiContent = {
          role: 'model',
          parts: result.parts.length > 0 ? result.parts : [{ text: result.text }],
        };
        body.contents.push(modelContent);

        const responseParts: GeminiPart[] = [];
        for (const call of result.functionCalls) {
          if (COMMITTING_TOOLS.has(call.name)) {
            // Desde aquí la respuesta ya cambió un pedido: no se rehace.
            options.onCommit?.();
          } else {
            throwIfAborted(signal);
          }
          if (followUp && (call.name === ORDER_INTEREST_TOOL || ORDER_TOOLS.has(call.name))) {
            orderInterest = true;
          }
          if (call.name === ORDER_INTEREST_TOOL) {
            responseParts.push({
              functionResponse: {
                name: call.name,
                response: { message: ORDER_INTEREST_MESSAGE },
              },
            });
            continue;
          }
          const execution = await watch.tool(call.name, () =>
            this.toolRunner.execute(call, toolContext),
          );
          if (execution.order) {
            orders.push(execution.order);
          }
          if (execution.notice) {
            notices.push(execution.notice);
          }
          if (execution.offTopic) {
            turn.offTopic = true;
          }
          if (execution.image) {
            images.push(execution.image);
          }
          responseParts.push({
            functionResponse: { name: call.name, response: execution.response },
          });
        }
        body.contents.push({ role: 'user', parts: responseParts });
      }

      // Se agotaron las rondas: devuelve lo que haya dicho, o un cierre cordial.
      const reply = joinTexts(roundTexts);
      return withImages(
        {
          // Sin promesas de "ya te confirmo": el agente solo habla cuando el
          // cliente escribe, así que se le pide a él que confirme.
          reply: reply ? await verified(reply) : ROUNDS_EXHAUSTED_REPLY,
          orders,
          notices,
          ...(reply ? {} : { failure: 'empty_reply' as const }),
          ...interest(),
        },
        images,
      );
    } catch (error) {
      if (error instanceof SellerAbortedError) {
        watch.aborted = true;
      }
      throw error;
    } finally {
      const timing = watch.summary();
      this.logger.log(
        { agent_reply_timing: timing, companyId: context.companyId, channel: context.channel },
        'agent_reply_timing',
      );
      await this.access.recordUsage({
        companyId: context.companyId,
        kind: 'sales_agent',
        model: usedModel,
        usage,
        rounds,
        latencyMs: timing.total_ms,
      });
    }
  }

  /**
   * Corre una ronda de Gemini con UN reintento ante error. El cliente ya
   * reintenta los errores HTTP transitorios, pero no los fallos de transporte
   * (fetch que revienta / corte de stream), que en algunas redes aparecen de
   * forma intermitente. Como el bot NO hace streaming al cliente (solo usa el
   * texto final), repetir una ronda fallida es seguro: no duplica nada visible.
   */
  private async streamRoundWithRetry(
    body: Parameters<GeminiClient['streamRound']>[0],
    model: string,
    limits: { signal?: AbortSignal; deadline?: number; companyId?: number } = {},
  ): Promise<Awaited<ReturnType<GeminiClient['streamRound']>>> {
    const { signal, deadline, companyId } = limits;
    let last: Awaited<ReturnType<GeminiClient['streamRound']>> = {
      text: '',
      parts: [],
      functionCalls: [],
      error: SELLER_TIMEOUT_ERROR,
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      throwIfAborted(signal);
      const remaining = (deadline ?? Number.POSITIVE_INFINITY) - Date.now();
      if (remaining <= 0) {
        break;
      }
      // Cada intento tiene su propio tope (y nunca pasa del presupuesto total).
      const timer = new AbortController();
      const handle = setTimeout(() => timer.abort(), Math.min(SELLER_ROUND_TIMEOUT_MS, remaining));
      const roundSignal = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
      let result: Awaited<ReturnType<GeminiClient['streamRound']>>;
      try {
        result = await this.gemini.streamRound(body, {
          model,
          onText: () => undefined,
          signal: roundSignal,
          company_id: companyId,
          own_account_only: true,
        });
      } finally {
        clearTimeout(handle);
      }
      throwIfAborted(signal);
      if (!result.error && !timer.signal.aborted) {
        return result;
      }
      last = timer.signal.aborted ? { ...result, error: SELLER_TIMEOUT_ERROR } : result;
      this.logger.warn(
        { model, attempt: attempt + 1, error: last.error },
        'La ronda del vendedor falló; se reintenta una vez.',
      );
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    return last;
  }

  /**
   * Datos públicos del negocio (nombre, dirección, teléfono) que el vendedor
   * puede dar al cliente. Caché corta: si el dueño edita su dirección, el
   * agente la toma en pocos minutos.
   */
  private async businessProfile(companyId: number): Promise<BusinessProfile> {
    const cached = this.profileCache.get(companyId);
    if (cached && Date.now() - cached.at < BUSINESS_PROFILE_TTL_MS) {
      return cached.profile;
    }

    const rows = await this.dataSource.query<
      Array<{ name: string | null; address: string | null; phone_number: string | null }>
    >('SELECT name, address, phone_number FROM companies WHERE id = $1 LIMIT 1', [companyId]);
    const row = rows[0];
    const profile: BusinessProfile = {
      name: row?.name?.trim() || 'nuestro negocio',
      address: row?.address?.trim() || null,
      phone: row?.phone_number?.trim() || null,
      categories: await this.catalogCategories(companyId),
    };
    this.profileCache.set(companyId, { profile, at: Date.now() });
    return profile;
  }

  /**
   * Horario de atención, sin caché: un cambio del dueño rige en el siguiente
   * mensaje. Si falla la lectura, el agente sigue como si atendiera siempre.
   */
  private async businessHours(companyId: number): Promise<BusinessHours | null> {
    try {
      const rows = await this.dataSource.query<Array<{ business_hours?: BusinessHours | null }>>(
        'SELECT business_hours FROM companies WHERE id = $1 LIMIT 1',
        [companyId],
      );
      return rows[0]?.business_hours ?? null;
    } catch (error) {
      this.logger.warn({ err: error, companyId }, 'No se pudo leer el horario de atención');
      return null;
    }
  }

  /**
   * Productos marcados «fuera de stock». Van en el prompt para que el agente no
   * los ofrezca de memoria (por lo dicho antes en la charla) sin volver a buscar.
   */
  private async unavailableProducts(companyId: number): Promise<string[]> {
    try {
      const access = accessibleProductsPredicate('p', companyId, 1);
      const rows = await this.dataSource.query<Array<{ unavailable_name?: string | null }>>(
        `SELECT p.name AS unavailable_name
           FROM products p
          WHERE ${access.sql}
            AND ${SELLABLE_SQL}
            AND ${MARKED_OUT_SQL}
          ORDER BY p.name ASC
          LIMIT $${access.params.length + 1}`,
        [...access.params, MAX_PROMPT_UNAVAILABLE],
      );
      return rows.map((r) => r.unavailable_name?.trim() ?? '').filter((name) => name.length > 0);
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudieron leer los productos agotados');
      return [];
    }
  }

  /**
   * Categorías que tienen al menos un producto vendible del negocio (propios o
   * compartidos por otra sucursal). Si falla, el agente sigue sin la lista.
   */
  private async catalogCategories(companyId: number): Promise<string[]> {
    try {
      const access = accessibleProductsPredicate('p', companyId, 1);
      const rows = await this.dataSource.query<Array<{ name: string | null }>>(
        `SELECT DISTINCT cat.name
           FROM products p
           JOIN categories cat ON cat.id = p.category_id
          WHERE ${access.sql}
            AND ${SELLABLE_SQL}
          ORDER BY cat.name ASC
          LIMIT $${access.params.length + 1}`,
        [...access.params, MAX_PROMPT_CATEGORIES],
      );
      return rows.map((r) => r.name?.trim() ?? '').filter((name) => name.length > 0);
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudieron leer las categorías del catálogo');
      return [];
    }
  }
}

/** Une los textos de cada ronda con un salto, evitando dobles vacíos. */
const joinTexts = (texts: string[]): string =>
  texts
    .map((text) => text.trim())
    .filter((text) => text.length > 0)
    .join('\n\n')
    .trim();

/**
 * Lo último que escribió el cliente: TODOS sus mensajes seguidos desde la
 * última respuesta (una ráfaga "Hola" / "tienes jamaica" / "???" se lee junta).
 */
export const trailingUserText = (turns: readonly ChatTurn[]): string => {
  const texts: string[] = [];
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index].role !== 'user') {
      break;
    }
    texts.unshift(turns[index].content ?? '');
  }
  return texts
    .map((text) => text.trim())
    .filter((text) => text.length > 0)
    .join('\n');
};

/** Suma las fotos elegidas a la respuesta (solo si hay alguna). */
const withImages = (reply: SellerReply, images: ProductPhoto[]): SellerReply =>
  images.length > 0 ? { ...reply, images: [...images] } : reply;
