import { randomInt } from 'node:crypto';

import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import type { WhatsappConfig } from '@/config/whatsapp.config';
import { isUsableSecret } from '@/modules/ai-providers/internal/secret-box';

import { rowsOf } from '../../agent-chat-log.service';
import { SALES_BOT_CHANNELS, SalesBotConfigEntity } from '../../entities/sales-bot-config.entity';
import {
  connectSessionKey,
  readConnectSession,
  signConnectSession,
} from './whatsapp-connect-session';
import {
  WhatsappGraphClient,
  WhatsappGraphError,
  type WhatsappPhoneNumber,
  type WhatsappSmbSyncType,
} from './whatsapp-graph.client';
import {
  TICKET_SAMPLE_PNG_BASE64,
  ownerNoticeTemplate,
  ticketTemplate,
} from './whatsapp-templates';
import { clearSendFailures, isDisplayNameBlocked } from './whatsapp-send-health';
import { resolveWhatsappToken, sealWhatsappToken } from './whatsapp-token';
import type { WhatsappNameDecision } from './whatsapp-webhook.parser';

/** Con menos de estos días para vencer, la app pide reconectar. */
export const RECONNECT_WARNING_DAYS = 7;

/** En este orden los pide Meta: primero contactos, después historial. */
const SMB_SYNC_TYPES: WhatsappSmbSyncType[] = ['smb_app_state_sync', 'history'];
/** Intentos por sincronización cuando Meta falla de forma pasajera. */
const SMB_SYNC_ATTEMPTS = 3;
const SMB_SYNC_RETRY_MS = 5_000;
/** Cuánto se reutiliza la respuesta de Meta sobre el nombre (la app sondea el estado). */
const NAME_STATUS_TTL_MS = 60_000;

/**
 * Estado del nombre del número ante Meta. Mientras no esté aprobado, un número
 * asignado por Meta no puede enviar mensajes.
 * - `approved`: aprobado; `pending`: en revisión o enviando bloqueado por eso;
 * - `rejected`: Meta lo rechazó; `unknown`: no aplica o no se pudo saber.
 */
export type WhatsappNameStatus = 'approved' | 'pending' | 'rejected' | 'unknown';

export interface WhatsappConnectionStatus {
  /** El servidor tiene Meta configurado: se ofrece "Conectar WhatsApp". */
  available: boolean;
  connected: boolean;
  phone: string | null;
  name: string | null;
  /** El número sigue usándose en la app WhatsApp Business del teléfono. */
  coexistence: boolean;
  connected_at: string | null;
  expires_at: string | null;
  /** El permiso de Meta venció o está por vencer. */
  needs_reconnect: boolean;
  name_status: WhatsappNameStatus;
}

export interface CompleteConnectionInput {
  session: string;
  code: string;
  waba_id: string;
  phone_number_id?: string | null;
  coexistence?: boolean;
}

export interface WhatsappCredentials {
  phoneNumberId: string;
  token: string;
  entity: SalesBotConfigEntity;
}

/**
 * Conexión directa con Meta por negocio ("Conectar WhatsApp"): abre la sesión
 * de conexión, completa el alta que devuelve el registro insertado, informa el
 * estado y desconecta.
 */
@Injectable()
export class WhatsappConnectionService {
  private readonly logger = new Logger(WhatsappConnectionService.name);
  private readonly nameCache = new Map<number, { at: number; value: WhatsappNameStatus }>();

  constructor(
    @InjectRepository(SalesBotConfigEntity)
    private readonly repo: Repository<SalesBotConfigEntity>,
    private readonly configService: ConfigService,
    private readonly dataSource: DataSource,
  ) {}

  private get config(): WhatsappConfig {
    return this.configService.getOrThrow<WhatsappConfig>('whatsapp');
  }

  private get sessionKey(): string {
    return connectSessionKey(this.config.appSecret, this.config.tokenSecret ?? '');
  }

  isAvailable(): boolean {
    const { appId, appSecret, signupConfigId, tokenSecret } = this.config;
    return Boolean(appId && appSecret && signupConfigId && isUsableSecret(tokenSecret));
  }

  async status(companyId: number): Promise<WhatsappConnectionStatus> {
    const entity = await this.findEntity(companyId);
    return this.toStatus(entity, await this.nameStatusOf(companyId, entity));
  }

  /**
   * Estado del nombre del número. Solo aplica a un número que opera por la
   * plataforma (sin coexistencia). Nunca lanza: ante un fallo de Meta cae a la
   * señal de envíos rechazados.
   */
  async nameStatusOf(
    companyId: number,
    entity: SalesBotConfigEntity | null,
  ): Promise<WhatsappNameStatus> {
    if (!entity || !isMetaConnected(entity) || entity.whatsapp_coexistence) {
      return 'unknown';
    }
    const cached = this.nameCache.get(companyId);
    if (cached && Date.now() - cached.at < NAME_STATUS_TTL_MS) {
      return cached.value;
    }
    const phoneId = entity.whatsapp_phone_number_id as string;
    let value: WhatsappNameStatus = 'unknown';
    const token = resolveWhatsappToken(entity, this.config);
    if (token) {
      try {
        const state = await this.createGraphClient().getNameState(phoneId, token);
        value = mapNameStatus(state.name_status, state.new_name_status);
      } catch (error) {
        this.logger.warn({ err: error, companyId }, 'No se pudo leer el estado del nombre.');
      }
    }
    if (value === 'approved') {
      clearSendFailures(phoneId);
    } else if (value !== 'rejected' && isDisplayNameBlocked(phoneId)) {
      value = 'pending';
    }
    this.nameCache.set(companyId, { at: Date.now(), value });
    return value;
  }

  /**
   * Meta resolvió el nombre de un número. Si lo aprobó, el número se vuelve a
   * registrar (lo exige Meta para poder enviar). Nunca lanza.
   */
  async handleNameDecision(decision: WhatsappNameDecision): Promise<void> {
    try {
      const entity = await this.repo.findOne({
        where: { channel: SALES_BOT_CHANNELS.WHATSAPP, whatsapp_waba_id: decision.wabaId },
      });
      if (!entity || !isMetaConnected(entity)) {
        return;
      }
      const companyId = Number(entity.company_id);
      this.nameCache.delete(companyId);
      if (decision.decision !== 'APPROVED') {
        this.logger.warn({ companyId, decision: decision.decision }, 'Meta no aprobó el nombre.');
        return;
      }
      const phoneId = entity.whatsapp_phone_number_id as string;
      clearSendFailures(phoneId);
      const token = resolveWhatsappToken(entity, this.config);
      if (!token || entity.whatsapp_coexistence) {
        return;
      }
      const graph = this.createGraphClient();
      const pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
      // El PIN de la conexión no se guardó: se fija uno nuevo y se registra con él.
      await graph.setTwoStepPin(phoneId, token, pin);
      await graph.registerPhone(phoneId, token, pin);
      this.logger.log({ companyId }, 'Número registrado de nuevo tras aprobarse el nombre.');
    } catch (error) {
      this.logger.error(
        { err: error },
        'No se pudo completar el registro tras aprobarse el nombre.',
      );
    }
  }

  /** ¿El negocio opera por la conexión directa con Meta? */
  async isConnected(companyId: number): Promise<boolean> {
    return isMetaConnected(await this.findEntity(companyId));
  }

  /** Número y token para enviar; `null` si no está conectado o el token no sirve. */
  async credentials(companyId: number): Promise<WhatsappCredentials | null> {
    const entity = await this.findEntity(companyId);
    if (!entity || !isMetaConnected(entity)) {
      return null;
    }
    const token = resolveWhatsappToken(entity, this.config);
    return token
      ? { phoneNumberId: entity.whatsapp_phone_number_id as string, token, entity }
      : null;
  }

  /** Enlace temporal a la página donde el dueño autoriza su WhatsApp. */
  createSession(companyId: number, userId: number): { url: string; expires_at: string } {
    this.assertAvailable();
    const { token, expires_at } = signConnectSession(
      { company_id: companyId, user_id: userId },
      this.sessionKey,
    );
    // En el fragmento (#): no viaja a ningún servidor ni queda en sus logs.
    return {
      url: `${this.config.connectPageUrl}#${token}`,
      expires_at: new Date(expires_at).toISOString(),
    };
  }

  /** Lo que la página pública necesita para abrir el registro de Meta. */
  async sessionInfo(
    token: string,
  ): Promise<{ app_id: string; config_id: string; graph_version: string; business_name: string }> {
    const session = this.readSession(token);
    const rows = rowsOf<{ name: string }>(
      await this.dataSource.query(`SELECT name FROM companies WHERE id = $1`, [
        String(session.company_id),
      ]),
    );
    return {
      app_id: this.config.appId as string,
      config_id: this.config.signupConfigId as string,
      graph_version: this.config.graphApiVersion,
      business_name: rows[0]?.name ?? '',
    };
  }

  /** Cierra el alta con lo que devolvió el registro insertado de Meta. */
  async complete(input: CompleteConnectionInput): Promise<WhatsappConnectionStatus> {
    const { company_id: companyId } = this.readSession(input.session);
    const graph = this.createGraphClient();
    const wabaId = input.waba_id.trim();
    const coexistence = Boolean(input.coexistence);

    const access = await this.fromMeta(() =>
      graph.exchangeCode({
        appId: this.config.appId as string,
        appSecret: this.config.appSecret,
        code: input.code.trim(),
      }),
    );
    // Los números se leen CON el token del negocio: nadie puede conectar un
    // número que no autorizó, aunque falsifique el id que manda la página.
    const phones = await this.fromMeta(() => graph.listPhoneNumbers(wabaId, access.access_token));
    const phone = pickPhone(phones, input.phone_number_id);

    const entity =
      (await this.findEntity(companyId)) ??
      this.repo.create({
        company_id: String(companyId),
        channel: SALES_BOT_CHANNELS.WHATSAPP,
        enabled: false,
      });
    const owner = await this.repo.findOne({ where: { whatsapp_phone_number_id: phone.id } });
    if (owner && owner.company_id !== String(companyId)) {
      throw numberTaken();
    }

    await this.fromMeta(() => graph.subscribeApp(wabaId, access.access_token));
    // Con coexistencia el número ya está activo en el teléfono: registrarlo lo sacaría.
    if (!coexistence) {
      const pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
      await this.fromMeta(() => graph.registerPhone(phone.id, access.access_token, pin));
    }

    entity.whatsapp_phone_number_id = phone.id;
    entity.whatsapp_waba_id = wabaId;
    entity.whatsapp_access_token = sealWhatsappToken(
      access.access_token,
      this.config.tokenSecret as string,
    );
    entity.whatsapp_display_phone = phone.display_phone_number || null;
    entity.whatsapp_verified_name = phone.verified_name;
    entity.whatsapp_connected_at = new Date();
    entity.whatsapp_token_expires_at = access.expires_in
      ? new Date(Date.now() + access.expires_in * 1000)
      : null;
    entity.whatsapp_coexistence = coexistence;

    let saved: SalesBotConfigEntity;
    try {
      saved = await this.repo.save(entity);
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') {
        throw numberTaken();
      }
      throw error;
    }
    // Las plantillas no bloquean la conexión (Meta las revisa aparte).
    void this.ensureTemplates(wabaId, access.access_token);
    if (coexistence) {
      void this.syncPhoneAppData(phone.id, access.access_token, companyId);
    }
    return this.toStatus(saved);
  }

  /** Desconecta. El encendido del agente y el número de avisos se conservan. */
  async disconnect(companyId: number): Promise<WhatsappConnectionStatus> {
    const entity = await this.findEntity(companyId);
    if (!entity || !isMetaConnected(entity)) {
      return this.toStatus(entity);
    }
    const token = resolveWhatsappToken(entity, this.config);
    if (token && entity.whatsapp_waba_id) {
      try {
        await this.createGraphClient().unsubscribeApp(entity.whatsapp_waba_id, token);
      } catch (error) {
        // El token pudo haberse revocado desde Meta: igual se desconecta aquí.
        this.logger.warn({ err: error, companyId }, 'Meta no confirmó la desconexión.');
      }
    }
    entity.whatsapp_phone_number_id = null;
    entity.whatsapp_waba_id = null;
    entity.whatsapp_access_token = null;
    entity.whatsapp_display_phone = null;
    entity.whatsapp_verified_name = null;
    entity.whatsapp_connected_at = null;
    entity.whatsapp_token_expires_at = null;
    entity.whatsapp_coexistence = false;
    this.nameCache.delete(companyId);
    return this.toStatus(await this.repo.save(entity));
  }

  /**
   * Sincronización obligatoria de un número con coexistencia. Nunca lanza: la
   * conexión ya quedó hecha; si Meta la rechaza queda en el log.
   */
  async syncPhoneAppData(phoneNumberId: string, token: string, companyId: number): Promise<void> {
    const graph = this.createGraphClient();
    for (const syncType of SMB_SYNC_TYPES) {
      for (let attempt = 1; attempt <= SMB_SYNC_ATTEMPTS; attempt += 1) {
        try {
          await graph.requestSmbSync(phoneNumberId, token, syncType);
          break;
        } catch (error) {
          // Un rechazo de Meta (4xx) no cambia al insistir.
          const transient = error instanceof WhatsappGraphError && error.status >= 500;
          if (!transient || attempt === SMB_SYNC_ATTEMPTS) {
            this.logger.error(
              { err: error, companyId, syncType },
              'Meta no aceptó la sincronización del número; hay 24 h desde la conexión.',
            );
            break;
          }
          await this.wait(SMB_SYNC_RETRY_MS * attempt);
        }
      }
    }
  }

  /** Crea las plantillas del negocio. Nunca lanza: si ya existen o fallan, deja log. */
  async ensureTemplates(wabaId: string, token: string): Promise<void> {
    const graph = this.createGraphClient();
    try {
      await graph.createTemplate(wabaId, token, ownerNoticeTemplate());
    } catch (error) {
      this.logger.warn({ err: error, wabaId }, 'No se creó la plantilla de avisos.');
    }
    try {
      const handle = await graph.uploadTemplateSample({
        appId: this.config.appId as string,
        token,
        data: Buffer.from(TICKET_SAMPLE_PNG_BASE64, 'base64'),
        mimeType: 'image/png',
      });
      await graph.createTemplate(wabaId, token, ticketTemplate(handle));
    } catch (error) {
      this.logger.warn({ err: error, wabaId }, 'No se creó la plantilla del comprobante.');
    }
  }

  /** Pausa entre reintentos (se sustituye en las pruebas). */
  protected wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Fábrica del cliente (se sustituye en las pruebas). */
  protected createGraphClient(): WhatsappGraphClient {
    return new WhatsappGraphClient(this.config.graphApiVersion);
  }

  private findEntity(companyId: number): Promise<SalesBotConfigEntity | null> {
    return this.repo.findOne({
      where: { company_id: String(companyId), channel: SALES_BOT_CHANNELS.WHATSAPP },
    });
  }

  private toStatus(
    entity: SalesBotConfigEntity | null,
    nameStatus: WhatsappNameStatus = 'unknown',
  ): WhatsappConnectionStatus {
    const connected = isMetaConnected(entity);
    const expiresAt = connected ? (entity?.whatsapp_token_expires_at ?? null) : null;
    const unreadable = connected && !resolveWhatsappToken(entity, this.config);
    const expiring =
      expiresAt !== null && expiresAt.getTime() - Date.now() < RECONNECT_WARNING_DAYS * 86_400_000;
    return {
      available: this.isAvailable(),
      connected,
      phone: connected ? (entity?.whatsapp_display_phone ?? null) : null,
      name: connected ? (entity?.whatsapp_verified_name ?? null) : null,
      coexistence: connected && Boolean(entity?.whatsapp_coexistence),
      connected_at: connected ? (entity?.whatsapp_connected_at?.toISOString() ?? null) : null,
      expires_at: expiresAt?.toISOString() ?? null,
      needs_reconnect: unreadable || expiring,
      name_status: connected ? nameStatus : 'unknown',
    };
  }

  private assertAvailable(): void {
    if (!this.isAvailable()) {
      throw new ServiceUnavailableException({
        code: 'WHATSAPP_CONNECT_UNAVAILABLE',
        message: 'La conexión con Meta todavía no está disponible.',
      });
    }
  }

  private readSession(token: string): { company_id: number; user_id: number } {
    this.assertAvailable();
    const session = readConnectSession(token, this.sessionKey);
    if (!session) {
      throw new UnauthorizedException({
        code: 'WHATSAPP_CONNECT_SESSION_EXPIRED',
        message: 'El enlace venció. Vuelve a PlacePOS y pulsa «Conectar WhatsApp» otra vez.',
      });
    }
    return session;
  }

  /** Traduce un fallo de Meta a un error que la página puede mostrar. */
  private async fromMeta<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof WhatsappGraphError) {
        this.logger.warn(
          { status: error.status, code: error.code, detail: error.message },
          'Meta rechazó un paso de la conexión de WhatsApp.',
        );
        throw new BadGatewayException({
          code: 'WHATSAPP_CONNECT_META_ERROR',
          message: `Meta no pudo completar la conexión: ${error.message}`,
        });
      }
      throw error;
    }
  }
}

/** Traduce lo que informa Meta sobre el nombre a un estado simple. */
export const mapNameStatus = (
  nameStatus: string | null | undefined,
  newNameStatus: string | null | undefined,
): WhatsappNameStatus => {
  const states = [nameStatus, newNameStatus];
  if (states.includes('DECLINED')) {
    return 'rejected';
  }
  if (states.includes('PENDING_REVIEW')) {
    return 'pending';
  }
  const changing = newNameStatus && newNameStatus !== 'NONE' && newNameStatus !== 'APPROVED';
  if (nameStatus === 'APPROVED' && !changing) {
    return 'approved';
  }
  return 'unknown';
};

export const isMetaConnected = (entity: SalesBotConfigEntity | null | undefined): boolean =>
  Boolean(
    entity?.whatsapp_connected_at &&
    entity.whatsapp_phone_number_id &&
    entity.whatsapp_access_token,
  );

const pickPhone = (
  phones: WhatsappPhoneNumber[],
  requested: string | null | undefined,
): WhatsappPhoneNumber => {
  const wanted = requested?.trim();
  const phone = wanted ? phones.find((item) => item.id === wanted) : phones[0];
  if (!phone) {
    throw new BadRequestException({
      code: 'WHATSAPP_CONNECT_NO_NUMBER',
      message: 'La cuenta que autorizaste no tiene ese número de WhatsApp.',
    });
  }
  return phone;
};

const numberTaken = (): ConflictException =>
  new ConflictException({
    code: 'WHATSAPP_NUMBER_TAKEN',
    message: 'Ese número de WhatsApp ya está conectado en otro negocio.',
  });
