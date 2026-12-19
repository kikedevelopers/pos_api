import { clearSendFailures, isDisplayNameBlocked } from '../channels/whatsapp/whatsapp-send-health';
import { WhatsappClient } from '../channels/whatsapp/whatsapp.client';

const response = (ok: boolean, body: unknown): Response =>
  ({ ok, status: ok ? 200 : 400, json: async () => body }) as unknown as Response;

describe('WhatsappClient — imágenes', () => {
  afterEach(() => jest.restoreAllMocks());
  const upload = {
    phoneNumberId: '111',
    token: 'TOKEN',
    data: Buffer.from('img'),
    mimeType: 'image/webp',
    filename: 'jamaica.webp',
  };

  it('uploadMedia sube el archivo y devuelve su id', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(response(true, { id: 'MEDIA-1' }));
    await expect(new WhatsappClient('v21.0').uploadMedia(upload)).resolves.toBe('MEDIA-1');
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://graph.facebook.com/v21.0/111/media');
    expect(init.headers).toEqual({ Authorization: 'Bearer TOKEN' });
    const form = init.body as FormData;
    expect(form.get('messaging_product')).toBe('whatsapp');
    expect(form.get('type')).toBe('image/webp');
  });

  it('uploadMedia ante error de Graph, respuesta sin id o fallo de red → null', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(response(false, { error: { code: 1 } }));
    const client = new WhatsappClient();
    await expect(client.uploadMedia(upload)).resolves.toBeNull();
    fetchSpy.mockResolvedValueOnce(response(true, {}));
    await expect(client.uploadMedia(upload)).resolves.toBeNull();
    fetchSpy.mockRejectedValueOnce(new Error('red'));
    await expect(client.uploadMedia(upload)).resolves.toBeNull();
  });

  it('sendImage envía la imagen subida con su pie', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(response(true, {}));
    const ok = await new WhatsappClient().sendImage({
      phoneNumberId: '111',
      to: '57300',
      token: 'TOKEN',
      mediaId: 'MEDIA-1',
      caption: 'A $8.000',
    });
    expect(ok).toBe(true);
    const body = JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body));
    expect(body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '57300',
      type: 'image',
      image: { id: 'MEDIA-1', caption: 'A $8.000' },
    });
  });

  it('sendImage sin pie no manda caption', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(response(true, {}));
    await new WhatsappClient().sendImage({ phoneNumberId: '1', to: '2', token: 't', mediaId: 'M' });
    const body = JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body));
    expect(body.image).toEqual({ id: 'M' });
  });
});

describe('WhatsappClient — nombre del número sin aprobar', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    clearSendFailures('555');
  });
  const send = (client: WhatsappClient) =>
    client.sendText({ phoneNumberId: '555', to: '57300', text: 'hola', token: 'T' });

  it('el rechazo 131037 queda registrado y el envío falla', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(response(false, { error: { code: 131037 } }));
    await expect(send(new WhatsappClient())).resolves.toBe(false);
    expect(isDisplayNameBlocked('555')).toBe(true);
  });

  it('otro error de Graph no se confunde con el del nombre', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(response(false, { error: { code: 131047 } }));
    await expect(send(new WhatsappClient())).resolves.toBe(false);
    expect(isDisplayNameBlocked('555')).toBe(false);
  });

  it('una respuesta de error que no es JSON tampoco rompe el envío', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error('html');
      },
    } as unknown as Response);
    await expect(send(new WhatsappClient())).resolves.toBe(false);
    expect(isDisplayNameBlocked('555')).toBe(false);
  });

  it('un envío exitoso no deja rastro', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(response(true, {}));
    await expect(send(new WhatsappClient())).resolves.toBe(true);
    expect(isDisplayNameBlocked('555')).toBe(false);
  });
});
