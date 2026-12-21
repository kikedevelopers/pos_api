import { ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { OWN_AI_REQUIRED_ERROR } from './internal/gemini-client';
import { AiProviderConnectionsService } from '@/modules/ai-providers/ai-provider-connections.service';
import { Company } from '@/modules/companies/entities/company.entity';
import type { AuthUser } from '@/common/types/jwt-payload.type';

import {
  AiAttachmentsAction,
  type AiAttachmentView,
  type UploadedAttachmentFile,
} from './actions/ai-attachments.action';
import { AiCreditsAction, creditsDay, type CreditReservation } from './actions/ai-credits.action';
import { GenerateAiGreetingAction, type AiGreeting } from './actions/generate-ai-greeting.action';
import { ResolveAiActorAction } from './actions/resolve-ai-actor.action';
import {
  StreamAiChatAction,
  type AiStreamEvent,
  type StreamAiChatParams,
} from './actions/stream-ai-chat.action';
import { GeminiClient } from './internal/gemini-client';
import type { AiCreditsStatus } from './internal/ai-usage';
import { ASSISTANT_NAME } from './internal/system-prompt';
import { toolSummariesFor, type AiToolSummary } from './internal/tool-catalog';

export type { AiStreamEvent, AiGreeting, AiToolSummary };

/** Estado del módulo que el cliente consulta antes de abrir el chat. */
export interface AiStatus {
  enabled: boolean;
  /** Nombre del asistente. El cliente lo muestra tal cual. */
  assistantName: string;
  defaultModel: string;
  models: string[];
  /** Herramientas que ESTE usuario puede usar de verdad (según sus permisos). */
  tools: AiToolSummary[];
  /**
   * Preguntas diarias de la cuenta: con `remaining = 0` el chat se bloquea.
   * `null` = sin tope (el negocio usa su propia cuenta de IA).
   */
  credits: AiCreditsStatus | null;
  /** `true` si responde la cuenta de IA propia del negocio. */
  own_ai_account: boolean;
  /** Falta conectar la IA del negocio: el chat no responde hasta hacerlo. */
  needs_own_ai: boolean;
}

/** Mensaje para el cliente cuando la cuenta agotó sus preguntas del día. */
export const CREDITS_EXHAUSTED_MESSAGE =
  'Ya usaste todas las consultas de Place disponibles por hoy. Podrás volver a preguntarle mañana.';

/**
 * Facade del módulo `ai`. Sin lógica: delega en las actions.
 */
@Injectable()
export class AiService {
  constructor(
    private readonly streamAiChat: StreamAiChatAction,
    private readonly generateGreeting: GenerateAiGreetingAction,
    private readonly resolveActor: ResolveAiActorAction,
    private readonly geminiClient: GeminiClient,
    private readonly credits: AiCreditsAction,
    private readonly attachments: AiAttachmentsAction,
    @InjectRepository(Company)
    private readonly companiesRepo: Repository<Company>,
    @Optional() private readonly connections?: AiProviderConnectionsService,
  ) {}

  /** `true` si el negocio conectó su propia cuenta de IA (sin tope diario). */
  private async usesOwnAccount(companyId: number): Promise<boolean> {
    return (await this.connections?.usesOwnAccount(companyId)) ?? false;
  }

  /** `true` si la cuenta (company) tiene habilitado el acceso a Place. */
  private async isCompanyAiEnabled(companyId: number): Promise<boolean> {
    const company = await this.companiesRepo.findOne({
      where: { id: String(companyId) },
      select: { id: true, ai_enabled: true },
    });
    return company?.ai_enabled === true;
  }

  /** Lanza 403 si la cuenta no tiene Place o no ha conectado su propia IA. */
  async assertAvailableFor(companyId: number): Promise<void> {
    if (!(await this.isCompanyAiEnabled(companyId))) {
      throw new ForbiddenException({
        message: 'El asistente Place no está habilitado para tu cuenta.',
        payload: { code: 'AI_NOT_ENABLED' },
      });
    }
    // Cada negocio paga su IA: Place nunca consume la de PlacePOS.
    if (!(await this.usesOwnAccount(companyId))) {
      throw new ForbiddenException({
        message: OWN_AI_REQUIRED_ERROR,
        payload: { code: 'AI_NOT_CONNECTED' },
      });
    }
  }

  async status(user: AuthUser, companyId: number): Promise<AiStatus> {
    const [actor, enabled, own] = await Promise.all([
      this.resolveActor.execute(user, companyId),
      this.isCompanyAiEnabled(companyId),
      this.usesOwnAccount(companyId),
    ]);

    return {
      enabled,
      assistantName: ASSISTANT_NAME,
      defaultModel: this.geminiClient.resolveModel(),
      models: this.geminiClient.allowedModels,
      tools: toolSummariesFor(actor),
      // Con IA propia no hay tope diario de PlacePOS.
      credits: null,
      own_ai_account: own,
      needs_own_ai: !own,
    };
  }

  /**
   * Gate de un mensaje al chat, como error HTTP normal antes de abrir el
   * stream. El negocio paga sus tokens: no se descuentan créditos.
   */
  async reserveChatCredit(companyId: number): Promise<CreditReservation> {
    await this.assertAvailableFor(companyId);
    return { company_id: companyId, day: creditsDay(), status: null, unmetered: true };
  }

  /** Devuelve el crédito de un mensaje cuya respuesta falló. */
  refundChatCredit(reservation: CreditReservation): Promise<void> {
    if (reservation.unmetered) {
      return Promise.resolve();
    }
    return this.credits.refund(reservation);
  }

  async greeting(user: AuthUser, companyId: number): Promise<AiGreeting> {
    // Gate por cuenta: sin acceso o sin IA propia no se llama a ninguna IA.
    await this.assertAvailableFor(companyId);
    return this.generateGreeting.execute(user, companyId, Date.now(), true);
  }

  /**
   * Sube una foto o un PDF para el chat. Exige que Place esté habilitado, pero
   * no gasta consultas: el crédito se cobra al preguntar.
   */
  async uploadAttachment(
    user: AuthUser,
    companyId: number,
    file: UploadedAttachmentFile | undefined,
  ): Promise<AiAttachmentView> {
    await this.assertAvailableFor(companyId);
    return this.attachments.upload({ company_id: companyId, user_id: user.user_id, file });
  }

  async chat(params: StreamAiChatParams): Promise<void> {
    // Defensa en profundidad: el controller ya bloquea antes de abrir el stream,
    // pero re-validamos aquí por si se invoca el service por otra vía.
    await this.assertAvailableFor(params.companyId);
    return this.streamAiChat.execute(params);
  }
}
