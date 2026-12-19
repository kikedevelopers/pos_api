import {
  WhatsappGraphClient,
  WhatsappGraphError,
} from '../channels/whatsapp/whatsapp-graph.client';
import { WhatsappClient } from '../channels/whatsapp/whatsapp.client';

const reply = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

const mockFetch = (...responses: Array<Response | Error>) => {
  const spy = jest.spyOn(global, 'fetch');
  for (const response of responses) {
    if (response instanceof Error) spy.mockRejectedValueOnce(response);
    else spy.mockResolvedValueOnce(response);
  }
  return spy;
};

afterEach(() => jest.restoreAllMocks());

const client = new WhatsappGraphClient('v21.0');

describe('WhatsappGraphClient', () => {
  it('canjea el código', async () => {
    const spy = mockFetch(reply({ access_token: 'T', expires_in: 0 }));
    await expect(client.exchangeCode({ appId: '1', appSecret: 's', code: 'c' })).resolves.toEqual({
      access_token: 'T',
      expires_in: null,
    });
    expect(String(spy.mock.calls[0][0])).toContain('/v21.0/oauth/access_token?client_id=1');
  });

  it('sin token en la respuesta es un error', async () => {
    mockFetch(reply({}));
    await expect(client.exchangeCode({ appId: '1', appSecret: 's', code: 'c' })).rejects.toThrow(
      WhatsappGraphError,
    );
  });

  it.each(['smb_app_state_sync', 'history'] as const)(
    'pide la sincronización %s del número',
    async (syncType) => {
      const spy = mockFetch(reply({ request_id: 'r' }));
      await client.requestSmbSync('3', 'T', syncType);
      expect(String(spy.mock.calls[0][0])).toContain('/v21.0/3/smb_app_data');
      expect(spy.mock.calls[0][1]?.method).toBe('POST');
      expect(JSON.parse(spy.mock.calls[0][1]?.body as string)).toEqual({
        messaging_product: 'whatsapp',
        sync_type: syncType,
      });
    },
  );

  it('si Meta rechaza la sincronización, lo informa con su estado', async () => {
    mockFetch(reply({ error: { message: 'Ya se pidió', code: 100 } }, 400));
    await expect(client.requestSmbSync('3', 'T', 'history')).rejects.toMatchObject({
      status: 400,
      code: 100,
    });
  });

  it('lee el estado del nombre del número', async () => {
    const spy = mockFetch(reply({ name_status: 'APPROVED', new_name_status: 'NONE' }));
    await expect(client.getNameState('3', 'T')).resolves.toEqual({
      name_status: 'APPROVED',
      new_name_status: 'NONE',
    });
    expect(String(spy.mock.calls[0][0])).toContain('/v21.0/3?fields=name_status,new_name_status');
  });

  it('si Meta no informa el estado del nombre, devuelve nulos', async () => {
    mockFetch(reply({}));
    await expect(client.getNameState('3', 'T')).resolves.toEqual({
      name_status: null,
      new_name_status: null,
    });
  });

  it('fija el PIN de verificación en dos pasos del número', async () => {
    const spy = mockFetch(reply({ success: true }));
    await client.setTwoStepPin('3', 'T', '123456');
    expect(String(spy.mock.calls[0][0])).toContain('/v21.0/3');
    expect(spy.mock.calls[0][1]?.method).toBe('POST');
    expect(spy.mock.calls[0][1]?.body).toBe('{"pin":"123456"}');
  });

  it('lista los números y descarta los que no traen id', async () => {
    mockFetch(reply({ data: [{ id: '1', display_phone_number: '+57' }, {}] }));
    await expect(client.listPhoneNumbers('2', 'T')).resolves.toEqual([
      { id: '1', display_phone_number: '+57', verified_name: null },
    ]);
  });

  it('suscribe, desuscribe, registra y crea plantillas con el token en la cabecera', async () => {
    const spy = mockFetch(reply({}), reply({}), reply({}), reply({}));
    await client.subscribeApp('2', 'T');
    await client.unsubscribeApp('2', 'T');
    await client.registerPhone('3', 'T', '123456');
    await client.createTemplate('2', 'T', { name: 'x' });
    expect(spy.mock.calls.map(([, init]) => init?.method)).toEqual([
      'POST',
      'DELETE',
      'POST',
      'POST',
    ]);
    expect(spy.mock.calls[2][1]?.body).toBe('{"messaging_product":"whatsapp","pin":"123456"}');
    expect((spy.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe(
      'Bearer T',
    );
  });

  it('sube el archivo de ejemplo en dos pasos', async () => {
    mockFetch(reply({ id: 'upload:abc' }), reply({ h: 'HANDLE' }));
    await expect(
      client.uploadTemplateSample({
        appId: '1',
        token: 'T',
        data: Buffer.from('x'),
        mimeType: 'image/png',
      }),
    ).resolves.toBe('HANDLE');
  });

  it.each([
    ['sin sesión de subida', [reply({})]],
    ['sin handle', [reply({ id: 'upload:abc' }), reply({})]],
  ])('subida %s falla', async (_label, responses) => {
    mockFetch(...responses);
    await expect(
      client.uploadTemplateSample({
        appId: '1',
        token: 'T',
        data: Buffer.from('x'),
        mimeType: 'image/png',
      }),
    ).rejects.toThrow(WhatsappGraphError);
  });

  it('propaga el mensaje de Meta sin filtrar secretos', async () => {
    mockFetch(reply({ error: { message: 'Código inválido', code: 100 } }, 400));
    await expect(
      client.exchangeCode({ appId: '1', appSecret: 'SECRETO', code: 'c' }),
    ).rejects.toMatchObject({ message: 'Código inválido', code: 100, status: 400 });
  });

  it('un fallo de red es un error controlado', async () => {
    mockFetch(new Error('ECONNRESET'));
    await expect(client.subscribeApp('2', 'T')).rejects.toThrow('No se pudo contactar a Meta');
  });
});

describe('WhatsappClient · plantillas y archivos', () => {
  const api = new WhatsappClient('v21.0');

  it('envía una plantilla', async () => {
    const spy = mockFetch(reply({}));
    await expect(
      api.sendTemplate({ phoneNumberId: '1', to: '57', token: 'T', name: 'n', language: 'es' }),
    ).resolves.toBe(true);
    expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toMatchObject({
      type: 'template',
      template: { name: 'n', language: { code: 'es' } },
    });
  });

  it('descarga una nota de voz', async () => {
    mockFetch(reply({ url: 'https://media', file_size: 3 }), new Response('abc'));
    const data = await api.downloadMedia({ mediaId: 'M', token: 'T', maxBytes: 10 });
    expect(data?.toString()).toBe('abc');
  });

  it.each([
    ['Meta rechaza el id', [reply({}, 404)]],
    ['no viene URL', [reply({})]],
    ['pesa de más según Meta', [reply({ url: 'https://m', file_size: 999 })]],
    ['la descarga falla', [reply({ url: 'https://m' }), reply({}, 500)]],
    ['el archivo real pesa de más', [reply({ url: 'https://m' }), new Response('x'.repeat(50))]],
    ['se cae la red', [new Error('red')]],
  ])('si %s devuelve null', async (_label, responses) => {
    mockFetch(...responses);
    await expect(api.downloadMedia({ mediaId: 'M', token: 'T', maxBytes: 10 })).resolves.toBeNull();
  });
});
