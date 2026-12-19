import type { ConfigService } from '@nestjs/config';
import type { DataSource, Repository } from 'typeorm';

import type { WhatsappConfig } from '@/config/whatsapp.config';

import {
  connectSessionKey,
  signConnectSession,
} from '../channels/whatsapp/whatsapp-connect-session';
import {
  WhatsappConnectionService,
  mapNameStatus,
} from '../channels/whatsapp/whatsapp-connection.service';
import {
  WhatsappGraphError,
  type WhatsappGraphClient,
} from '../channels/whatsapp/whatsapp-graph.client';
import { clearSendFailures, recordSendFailure } from '../channels/whatsapp/whatsapp-send-health';
import { resolveWhatsappToken, sealWhatsappToken } from '../channels/whatsapp/whatsapp-token';
import type { SalesBotConfigEntity } from '../entities/sales-bot-config.entity';

const SECRET = 'x'.repeat(40);
const SESSION_KEY = connectSessionKey('app-secret', SECRET);

const config: WhatsappConfig = {
  appSecret: 'app-secret',
  verifyToken: 'verify',
  accessToken: 'shared-token',
  graphApiVersion: 'v21.0',
  appId: '2660352431103511',
  signupConfigId: '1112684218356191',
  connectPageUrl: 'https://placepos.kikedevs.com/conectar-whatsapp',
  tokenSecret: SECRET,
};

const connectedRow = (overrides: Partial<SalesBotConfigEntity> = {}): SalesBotConfigEntity =>
  ({
    company_id: '7',
    channel: 'whatsapp',
    enabled: true,
    owner_chat_id: '573000000000',
    whatsapp_phone_number_id: '111111',
    whatsapp_waba_id: '222222',
    whatsapp_access_token: sealWhatsappToken('tenant-token', SECRET),
    whatsapp_connected_at: new Date('2026-12-01T00:00:00Z'),
    whatsapp_display_phone: '+57 300 1112233',
    whatsapp_verified_name: 'Granero La 21',
    whatsapp_token_expires_at: null,
    whatsapp_coexistence: false,
    ...overrides,
  }) as SalesBotConfigEntity;

const setup = (
  options: {
    row?: SalesBotConfigEntity | null;
    phoneOwner?: SalesBotConfigEntity | null;
    config?: Partial<WhatsappConfig>;
  } = {},
) => {
  const findOne = jest.fn(({ where }: { where: Record<string, unknown> }) =>
    Promise.resolve(
      'whatsapp_phone_number_id' in where ? (options.phoneOwner ?? null) : (options.row ?? null),
    ),
  );
  const save = jest.fn((entity: SalesBotConfigEntity) => Promise.resolve(entity));
  const create = jest.fn((value: object) => ({ ...value }) as SalesBotConfigEntity);
  const repo = { findOne, save, create } as unknown as Repository<SalesBotConfigEntity>;
  const configService = {
    getOrThrow: jest.fn().mockReturnValue({ ...config, ...options.config }),
  } as unknown as ConfigService;
  const dataSource = {
    query: jest.fn().mockResolvedValue([{ name: 'Granero La 21' }]),
  } as unknown as DataSource;

  const graph = {
    exchangeCode: jest.fn().mockResolvedValue({ access_token: 'tenant-token', expires_in: null }),
    listPhoneNumbers: jest.fn().mockResolvedValue([
      { id: '111111', display_phone_number: '+57 300 1112233', verified_name: 'Granero La 21' },
      { id: '333333', display_phone_number: '+57 301 0000000', verified_name: null },
    ]),
    subscribeApp: jest.fn().mockResolvedValue(undefined),
    unsubscribeApp: jest.fn().mockResolvedValue(undefined),
    registerPhone: jest.fn().mockResolvedValue(undefined),
    requestSmbSync: jest.fn().mockResolvedValue(undefined),
    getNameState: jest.fn().mockResolvedValue({ name_status: 'APPROVED', new_name_status: 'NONE' }),
    setTwoStepPin: jest.fn().mockResolvedValue(undefined),
    createTemplate: jest.fn().mockResolvedValue(undefined),
    uploadTemplateSample: jest.fn().mockResolvedValue('HANDLE'),
  };
  const wait = jest.fn().mockResolvedValue(undefined);
  class TestService extends WhatsappConnectionService {
    protected wait(ms: number): Promise<void> {
      return wait(ms) as Promise<void>;
    }

    protected createGraphClient(): WhatsappGraphClient {
      return graph as unknown as WhatsappGraphClient;
    }
  }
  const service = new TestService(repo, configService, dataSource);
  const session = signConnectSession({ company_id: 7, user_id: 4 }, SESSION_KEY).token;
  return { service, graph, save, findOne, session, wait };
};

const input = (session: string, overrides: object = {}) => ({
  session,
  code: 'CODE',
  waba_id: '222222',
  phone_number_id: '111111',
  ...overrides,
});

describe('WhatsappConnectionService.status', () => {
  it('disponible y sin conectar', async () => {
    const { service } = setup();
    await expect(service.status(7)).resolves.toMatchObject({ available: true, connected: false });
  });

  it.each(['appId', 'signupConfigId', 'appSecret', 'tokenSecret'] as const)(
    'sin %s en el servidor la conexión no se ofrece',
    async (key) => {
      const { service } = setup({ config: { [key]: '' } });
      await expect(service.status(7)).resolves.toMatchObject({ available: false });
    },
  );

  it('conectado: muestra número y nombre, nunca el token', async () => {
    const { service } = setup({ row: connectedRow() });
    const status = await service.status(7);
    expect(status).toMatchObject({
      connected: true,
      phone: '+57 300 1112233',
      name: 'Granero La 21',
      needs_reconnect: false,
    });
    expect(JSON.stringify(status)).not.toContain('tenant-token');
  });

  it('una configuración manual antigua no cuenta como conectada', async () => {
    const { service } = setup({ row: connectedRow({ whatsapp_connected_at: null }) });
    await expect(service.status(7)).resolves.toMatchObject({ connected: false, phone: null });
  });

  it('pide reconectar si el permiso está por vencer', async () => {
    const soon = new Date(Date.now() + 2 * 86_400_000);
    const { service } = setup({ row: connectedRow({ whatsapp_token_expires_at: soon }) });
    await expect(service.status(7)).resolves.toMatchObject({ needs_reconnect: true });
  });

  it('pide reconectar si el token guardado ya no se puede descifrar', async () => {
    const { service } = setup({
      row: connectedRow(),
      config: { tokenSecret: 'y'.repeat(40) },
    });
    await expect(service.status(7)).resolves.toMatchObject({ needs_reconnect: true });
    await expect(service.credentials(7)).resolves.toBeNull();
  });
});

describe('WhatsappConnectionService.createSession / sessionInfo', () => {
  it('genera el enlace con el pase en el fragmento', () => {
    const { service } = setup();
    const { url } = service.createSession(7, 4);
    expect(url.startsWith('https://placepos.kikedevs.com/conectar-whatsapp#')).toBe(true);
  });

  it('sin Meta configurado no genera enlace', () => {
    const { service } = setup({ config: { appId: '' } });
    expect(() => service.createSession(7, 4)).toThrow('todavía no está disponible');
  });

  it('entrega a la página solo datos públicos', async () => {
    const { service, session } = setup();
    await expect(service.sessionInfo(session)).resolves.toEqual({
      app_id: '2660352431103511',
      config_id: '1112684218356191',
      graph_version: 'v21.0',
      business_name: 'Granero La 21',
    });
  });

  it('rechaza un pase falsificado', async () => {
    const { service } = setup();
    const forged = signConnectSession({ company_id: 7, user_id: 4 }, 'otro-secreto').token;
    await expect(service.sessionInfo(forged)).rejects.toThrow('El enlace venció');
  });
});

describe('WhatsappConnectionService.complete', () => {
  it('canjea, suscribe, registra y guarda el token CIFRADO', async () => {
    const h = setup();
    const status = await h.service.complete(input(h.session));
    expect(status).toMatchObject({ connected: true, phone: '+57 300 1112233' });
    expect(h.graph.subscribeApp).toHaveBeenCalledWith('222222', 'tenant-token');
    expect(h.graph.registerPhone).toHaveBeenCalledWith(
      '111111',
      'tenant-token',
      expect.stringMatching(/^\d{6}$/),
    );
    const saved = h.save.mock.calls[0][0];
    expect(saved.company_id).toBe('7');
    expect(saved.enabled).toBe(false);
    expect(saved.whatsapp_access_token).not.toContain('tenant-token');
    expect(resolveWhatsappToken(saved, config)).toBe('tenant-token');
  });

  it('conserva el agente encendido y el número de avisos de quien venía por QR', async () => {
    const h = setup({
      row: connectedRow({ whatsapp_connected_at: null, whatsapp_access_token: null }),
    });
    await h.service.complete(input(h.session));
    expect(h.save.mock.calls[0][0]).toMatchObject({
      enabled: true,
      owner_chat_id: '573000000000',
    });
  });

  it('con coexistencia NO registra el número (sacaría al teléfono)', async () => {
    const h = setup();
    await h.service.complete(input(h.session, { coexistence: true, phone_number_id: null }));
    expect(h.graph.registerPhone).not.toHaveBeenCalled();
    expect(h.save.mock.calls[0][0]).toMatchObject({
      whatsapp_coexistence: true,
      whatsapp_phone_number_id: '111111',
    });
  });

  it('guarda el vencimiento cuando Meta lo informa', async () => {
    const h = setup();
    h.graph.exchangeCode.mockResolvedValue({ access_token: 't', expires_in: 3600 });
    await h.service.complete(input(h.session));
    const expires = h.save.mock.calls[0][0].whatsapp_token_expires_at as Date;
    expect(expires.getTime()).toBeGreaterThan(Date.now() + 3_500_000);
  });

  it('crea las plantillas, y si fallan la conexión igual queda', async () => {
    const h = setup();
    h.graph.createTemplate.mockRejectedValue(new Error('duplicada'));
    await expect(h.service.complete(input(h.session))).resolves.toMatchObject({ connected: true });
    await expect(h.service.ensureTemplates('222222', 't')).resolves.toBeUndefined();
  });

  it('no acepta un número que la cuenta autorizada no tiene', async () => {
    const h = setup();
    await expect(
      h.service.complete(input(h.session, { phone_number_id: '999999' })),
    ).rejects.toThrow('no tiene ese número');
    expect(h.save).not.toHaveBeenCalled();
    expect(h.graph.subscribeApp).not.toHaveBeenCalled();
  });

  it('no deja tomar el número de otro negocio', async () => {
    const h = setup({ phoneOwner: connectedRow({ company_id: '99' }) });
    await expect(h.service.complete(input(h.session))).rejects.toThrow('otro negocio');
    expect(h.save).not.toHaveBeenCalled();
  });

  it('traduce el índice único (carrera entre dos negocios)', async () => {
    const h = setup();
    h.save.mockRejectedValue({ code: '23505' });
    await expect(h.service.complete(input(h.session))).rejects.toThrow('otro negocio');
  });

  it.each(['exchangeCode', 'listPhoneNumbers', 'subscribeApp', 'registerPhone'] as const)(
    'si Meta falla en %s no guarda nada y explica el motivo',
    async (step) => {
      const h = setup();
      h.graph[step].mockRejectedValue(new WhatsappGraphError('Código vencido', 400));
      await expect(h.service.complete(input(h.session))).rejects.toThrow('Código vencido');
      expect(h.save).not.toHaveBeenCalled();
    },
  );

  it('con el pase vencido ni siquiera habla con Meta', async () => {
    const h = setup();
    const old = signConnectSession(
      { company_id: 7, user_id: 4 },
      SESSION_KEY,
      Date.now() - 60 * 60_000,
    ).token;
    await expect(h.service.complete(input(old))).rejects.toThrow('El enlace venció');
    expect(h.graph.exchangeCode).not.toHaveBeenCalled();
  });
});

describe('WhatsappConnectionService.disconnect', () => {
  it('desuscribe y borra la conexión, conservando agente y avisos', async () => {
    const h = setup({ row: connectedRow() });
    const status = await h.service.disconnect(7);
    expect(status.connected).toBe(false);
    expect(h.graph.unsubscribeApp).toHaveBeenCalledWith('222222', 'tenant-token');
    expect(h.save.mock.calls[0][0]).toMatchObject({
      enabled: true,
      owner_chat_id: '573000000000',
      whatsapp_access_token: null,
      whatsapp_phone_number_id: null,
    });
  });

  it('si Meta no responde, igual desconecta', async () => {
    const h = setup({ row: connectedRow() });
    h.graph.unsubscribeApp.mockRejectedValue(new Error('revocado'));
    await expect(h.service.disconnect(7)).resolves.toMatchObject({ connected: false });
  });

  it('sin conexión directa no toca la configuración manual', async () => {
    const h = setup({ row: connectedRow({ whatsapp_connected_at: null }) });
    await h.service.disconnect(7);
    expect(h.save).not.toHaveBeenCalled();
  });
});

describe('WhatsappConnectionService: el pase solo vale en el servidor que lo creó', () => {
  const OTHER_SERVER = { tokenSecret: 'y'.repeat(40) };
  const tokenOf = (url: string): string => url.split('#')[1];

  it('otro servidor con la MISMA app de Meta lo rechaza y no toca ningún negocio', async () => {
    const local = setup();
    const production = setup({ config: OTHER_SERVER });
    const token = tokenOf(local.service.createSession(13, 4).url);

    await expect(production.service.sessionInfo(token)).rejects.toMatchObject({
      response: { code: 'WHATSAPP_CONNECT_SESSION_EXPIRED' },
    });
    await expect(production.service.complete(input(token))).rejects.toMatchObject({
      response: { code: 'WHATSAPP_CONNECT_SESSION_EXPIRED' },
    });
    expect(production.graph.exchangeCode).not.toHaveBeenCalled();
    expect(production.save).not.toHaveBeenCalled();
  });

  it('el servidor que lo creó sí lo acepta', async () => {
    const { service } = setup();
    const token = tokenOf(service.createSession(13, 4).url);
    await expect(service.sessionInfo(token)).resolves.toMatchObject({
      business_name: 'Granero La 21',
    });
  });

  it('un pase firmado solo con la clave de la app de Meta ya no sirve', async () => {
    const { service } = setup();
    const legacy = signConnectSession({ company_id: 7, user_id: 4 }, 'app-secret').token;
    await expect(service.sessionInfo(legacy)).rejects.toMatchObject({
      response: { code: 'WHATSAPP_CONNECT_SESSION_EXPIRED' },
    });
  });
});

describe('WhatsappConnectionService: sincronización de un número con coexistencia', () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const requested = (h: ReturnType<typeof setup>) =>
    h.graph.requestSmbSync.mock.calls.map((call: unknown[]) => call[2]);

  it('al conectar pide contactos y después historial, con el token del negocio', async () => {
    const h = setup();
    await h.service.complete(input(h.session, { coexistence: true }));
    await flush();
    expect(h.graph.requestSmbSync.mock.calls).toEqual([
      ['111111', 'tenant-token', 'smb_app_state_sync'],
      ['111111', 'tenant-token', 'history'],
    ]);
  });

  it('un número sin coexistencia no se sincroniza', async () => {
    const h = setup();
    await h.service.complete(input(h.session));
    await flush();
    expect(h.graph.requestSmbSync).not.toHaveBeenCalled();
  });

  it('si la conexión no se guarda, no se gasta la sincronización', async () => {
    const h = setup();
    h.save.mockRejectedValue({ code: '23505' });
    await expect(h.service.complete(input(h.session, { coexistence: true }))).rejects.toThrow();
    await flush();
    expect(h.graph.requestSmbSync).not.toHaveBeenCalled();
  });

  it('que Meta la rechace no tumba la conexión', async () => {
    const h = setup();
    h.graph.requestSmbSync.mockRejectedValue(new WhatsappGraphError('Ya se pidió', 400));
    await expect(
      h.service.complete(input(h.session, { coexistence: true })),
    ).resolves.toMatchObject({ connected: true });
  });

  it('un rechazo de Meta no se reintenta, pero igual pide el historial', async () => {
    const h = setup();
    h.graph.requestSmbSync.mockRejectedValueOnce(new WhatsappGraphError('No aplica', 400));
    await h.service.syncPhoneAppData('111111', 't', 7);
    expect(requested(h)).toEqual(['smb_app_state_sync', 'history']);
    expect(h.wait).not.toHaveBeenCalled();
  });

  it('un fallo pasajero se reintenta antes de seguir', async () => {
    const h = setup();
    h.graph.requestSmbSync.mockRejectedValueOnce(new WhatsappGraphError('Sin red', 502));
    await h.service.syncPhoneAppData('111111', 't', 7);
    expect(requested(h)).toEqual(['smb_app_state_sync', 'smb_app_state_sync', 'history']);
    expect(h.wait).toHaveBeenCalledTimes(1);
  });

  it('se rinde tras tres intentos por cada una, sin lanzar', async () => {
    const h = setup();
    h.graph.requestSmbSync.mockRejectedValue(new WhatsappGraphError('Caído', 503));
    await expect(h.service.syncPhoneAppData('111111', 't', 7)).resolves.toBeUndefined();
    expect(h.graph.requestSmbSync).toHaveBeenCalledTimes(6);
    expect(h.wait).toHaveBeenCalledTimes(4);
  });
});

describe('mapNameStatus', () => {
  it.each([
    ['APPROVED', 'NONE', 'approved'],
    ['APPROVED', null, 'approved'],
    ['APPROVED', 'APPROVED', 'approved'],
    ['APPROVED', 'PENDING_REVIEW', 'pending'],
    ['PENDING_REVIEW', 'NONE', 'pending'],
    ['NONE', 'PENDING_REVIEW', 'pending'],
    ['DECLINED', 'NONE', 'rejected'],
    ['APPROVED', 'DECLINED', 'rejected'],
    ['AVAILABLE_WITHOUT_REVIEW', 'NONE', 'unknown'],
    ['AVAILABLE_WITHOUT_REVIEW', 'AVAILABLE_WITHOUT_REVIEW', 'unknown'],
    ['APPROVED', 'AVAILABLE_WITHOUT_REVIEW', 'unknown'],
    ['EXPIRED', 'NONE', 'unknown'],
    [null, null, 'unknown'],
    [undefined, undefined, 'unknown'],
  ])('name_status %p / nuevo %p → %s', (name, next, expected) => {
    expect(mapNameStatus(name, next)).toBe(expected);
  });
});

describe('WhatsappConnectionService: estado del nombre del número', () => {
  afterEach(() => clearSendFailures('111111'));

  it('aprobado por Meta', async () => {
    const h = setup({ row: connectedRow() });
    await expect(h.service.status(7)).resolves.toMatchObject({ name_status: 'approved' });
    expect(h.graph.getNameState).toHaveBeenCalledWith('111111', 'tenant-token');
  });

  it('en revisión', async () => {
    const h = setup({ row: connectedRow() });
    h.graph.getNameState.mockResolvedValue({
      name_status: 'PENDING_REVIEW',
      new_name_status: 'NONE',
    });
    await expect(h.service.status(7)).resolves.toMatchObject({ name_status: 'pending' });
  });

  it('rechazado', async () => {
    const h = setup({ row: connectedRow() });
    h.graph.getNameState.mockResolvedValue({ name_status: 'DECLINED', new_name_status: null });
    await expect(h.service.status(7)).resolves.toMatchObject({ name_status: 'rejected' });
  });

  it('«disponible sin revisión» con envíos rechazados se muestra como pendiente', async () => {
    const h = setup({ row: connectedRow() });
    h.graph.getNameState.mockResolvedValue({
      name_status: 'AVAILABLE_WITHOUT_REVIEW',
      new_name_status: 'AVAILABLE_WITHOUT_REVIEW',
    });
    recordSendFailure('111111', 131037);
    await expect(h.service.status(7)).resolves.toMatchObject({ name_status: 'pending' });
  });

  it('«disponible sin revisión» sin rechazos no avisa nada', async () => {
    const h = setup({ row: connectedRow() });
    h.graph.getNameState.mockResolvedValue({
      name_status: 'AVAILABLE_WITHOUT_REVIEW',
      new_name_status: null,
    });
    await expect(h.service.status(7)).resolves.toMatchObject({ name_status: 'unknown' });
  });

  it('si Meta ya lo aprobó, un rechazo viejo no lo contradice y se borra', async () => {
    const h = setup({ row: connectedRow() });
    recordSendFailure('111111', 131037);
    await expect(h.service.status(7)).resolves.toMatchObject({ name_status: 'approved' });
    h.graph.getNameState.mockResolvedValue({ name_status: 'NONE', new_name_status: null });
    const again = setup({ row: connectedRow() });
    again.graph.getNameState.mockResolvedValue({ name_status: 'NONE', new_name_status: null });
    await expect(again.service.status(7)).resolves.toMatchObject({ name_status: 'unknown' });
  });

  it('si Meta no responde, usa los rechazos recientes y no rompe el estado', async () => {
    const h = setup({ row: connectedRow() });
    h.graph.getNameState.mockRejectedValue(new WhatsappGraphError('caído', 502));
    await expect(h.service.status(7)).resolves.toMatchObject({
      connected: true,
      name_status: 'unknown',
    });
    const blocked = setup({ row: connectedRow() });
    blocked.graph.getNameState.mockRejectedValue(new WhatsappGraphError('caído', 502));
    recordSendFailure('111111', 131037);
    await expect(blocked.service.status(7)).resolves.toMatchObject({ name_status: 'pending' });
  });

  it('reutiliza la respuesta de Meta durante un minuto', async () => {
    const h = setup({ row: connectedRow() });
    await h.service.status(7);
    await h.service.status(7);
    await h.service.status(7);
    expect(h.graph.getNameState).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['sin conexión', null],
    [
      'con coexistencia (conserva el nombre de su app)',
      connectedRow({ whatsapp_coexistence: true }),
    ],
    ['con una configuración manual antigua', connectedRow({ whatsapp_connected_at: null })],
  ])('%s: no consulta a Meta', async (_label, row) => {
    const h = setup({ row });
    await expect(h.service.status(7)).resolves.toMatchObject({ name_status: 'unknown' });
    expect(h.graph.getNameState).not.toHaveBeenCalled();
  });

  it('con el token ilegible no consulta a Meta', async () => {
    const h = setup({ row: connectedRow(), config: { tokenSecret: 'y'.repeat(40) } });
    await expect(h.service.status(7)).resolves.toMatchObject({ name_status: 'unknown' });
    expect(h.graph.getNameState).not.toHaveBeenCalled();
  });
});

describe('WhatsappConnectionService.handleNameDecision', () => {
  afterEach(() => clearSendFailures('111111'));

  it('al aprobarse fija un PIN nuevo y registra de nuevo el número con ese PIN', async () => {
    const h = setup({ row: connectedRow() });
    recordSendFailure('111111', 131037);
    await h.service.handleNameDecision({ wabaId: '222222', decision: 'APPROVED' });
    const pin = h.graph.setTwoStepPin.mock.calls[0][2] as string;
    expect(pin).toMatch(/^\d{6}$/);
    expect(h.graph.setTwoStepPin).toHaveBeenCalledWith('111111', 'tenant-token', pin);
    expect(h.graph.registerPhone).toHaveBeenCalledWith('111111', 'tenant-token', pin);
    expect(h.graph.setTwoStepPin.mock.invocationCallOrder[0]).toBeLessThan(
      h.graph.registerPhone.mock.invocationCallOrder[0],
    );
  });

  it('al aprobarse el estado se vuelve a consultar a Meta', async () => {
    const h = setup({ row: connectedRow() });
    await h.service.status(7);
    await h.service.handleNameDecision({ wabaId: '222222', decision: 'APPROVED' });
    await h.service.status(7);
    expect(h.graph.getNameState).toHaveBeenCalledTimes(2);
  });

  it.each(['REJECTED', 'OTHER'] as const)('con %s no registra nada', async (decision) => {
    const h = setup({ row: connectedRow() });
    await h.service.handleNameDecision({ wabaId: '222222', decision });
    expect(h.graph.setTwoStepPin).not.toHaveBeenCalled();
    expect(h.graph.registerPhone).not.toHaveBeenCalled();
  });

  it('una cuenta que no es de ningún negocio se ignora', async () => {
    const h = setup({ row: null });
    await h.service.handleNameDecision({ wabaId: '999', decision: 'APPROVED' });
    expect(h.graph.registerPhone).not.toHaveBeenCalled();
  });

  it('un negocio desconectado no se toca', async () => {
    const h = setup({ row: connectedRow({ whatsapp_connected_at: null }) });
    await h.service.handleNameDecision({ wabaId: '222222', decision: 'APPROVED' });
    expect(h.graph.registerPhone).not.toHaveBeenCalled();
  });

  it('un número con coexistencia no se vuelve a registrar (sacaría al teléfono)', async () => {
    const h = setup({ row: connectedRow({ whatsapp_coexistence: true }) });
    await h.service.handleNameDecision({ wabaId: '222222', decision: 'APPROVED' });
    expect(h.graph.setTwoStepPin).not.toHaveBeenCalled();
    expect(h.graph.registerPhone).not.toHaveBeenCalled();
  });

  it('con el token ilegible no intenta nada', async () => {
    const h = setup({ row: connectedRow(), config: { tokenSecret: 'y'.repeat(40) } });
    await h.service.handleNameDecision({ wabaId: '222222', decision: 'APPROVED' });
    expect(h.graph.registerPhone).not.toHaveBeenCalled();
  });

  it('si Meta falla, no lanza y no registra con un PIN a medias', async () => {
    const h = setup({ row: connectedRow() });
    h.graph.setTwoStepPin.mockRejectedValue(new WhatsappGraphError('PIN inválido', 400));
    await expect(
      h.service.handleNameDecision({ wabaId: '222222', decision: 'APPROVED' }),
    ).resolves.toBeUndefined();
    expect(h.graph.registerPhone).not.toHaveBeenCalled();
  });

  it('si la base de datos falla, tampoco lanza', async () => {
    const h = setup({ row: connectedRow() });
    h.findOne.mockRejectedValue(new Error('db caída'));
    await expect(
      h.service.handleNameDecision({ wabaId: '222222', decision: 'APPROVED' }),
    ).resolves.toBeUndefined();
  });
});
