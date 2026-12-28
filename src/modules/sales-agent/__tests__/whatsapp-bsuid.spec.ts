import { isBsuid, phoneOrNull, recipientFields } from '../channels/whatsapp/whatsapp-recipient';
import {
  parseWhatsappEchoes,
  parseWhatsappWebhook,
} from '../channels/whatsapp/whatsapp-webhook.parser';
import { WhatsappClient } from '../channels/whatsapp/whatsapp.client';

const BSUID = 'CO.13491208655302741918';
const PHONE = '573001112233';

const event = (value: Record<string, unknown>, field = 'messages') => ({
  entry: [{ changes: [{ field, value: { metadata: { phone_number_id: '111' }, ...value } }] }],
});
const inbound = (message: Record<string, unknown>, contact?: Record<string, unknown>) =>
  event({
    contacts: contact ? [contact] : [],
    messages: [{ id: 'wamid.1', type: 'text', text: { body: 'Hola' }, ...message }],
  });

describe('BSUID · identificación', () => {
  it.each([BSUID, 'US.ENT.11815799212886844830', `CO.${'a'.repeat(128)}`])('reconoce %s', (id) => {
    expect(isBsuid(id)).toBe(true);
    expect(phoneOrNull(id)).toBeNull();
    expect(recipientFields(id)).toEqual({ recipient: id });
  });

  it.each([PHONE, '', 'co.123', 'CO.', 'CO.12-3', `CO.${'a'.repeat(129)}`, '57@s.whatsapp.net'])(
    'no confunde "%s" con un BSUID',
    (id) => {
      expect(isBsuid(id)).toBe(false);
      expect(recipientFields(id)).toEqual({ to: id });
    },
  );
});

describe('BSUID · webhook entrante', () => {
  it('atiende al cliente que llega sin número, con su nombre de perfil', () => {
    const body = inbound(
      { from_user_id: BSUID },
      { user_id: BSUID, profile: { name: 'Mari', username: 'maritorres' } },
    );
    expect(parseWhatsappWebhook(body)).toEqual([
      expect.objectContaining({ from: BSUID, senderName: 'Mari', text: 'Hola' }),
    ]);
  });

  it.each(['maritorres', '@maritorres'])('sin nombre usa el usuario (%s)', (username) => {
    const body = inbound({ from_user_id: BSUID }, { user_id: BSUID, profile: { username } });
    expect(parseWhatsappWebhook(body)[0].senderName).toBe('@maritorres');
  });

  it('con número y BSUID manda el número, para no partir el historial', () => {
    const body = inbound(
      { from: PHONE, from_user_id: BSUID },
      { wa_id: PHONE, user_id: BSUID, profile: { name: 'María' } },
    );
    expect(parseWhatsappWebhook(body)).toEqual([
      expect.objectContaining({ from: PHONE, senderName: 'María' }),
    ]);
  });

  it('sin número ni BSUID se ignora', () => {
    expect(parseWhatsappWebhook(inbound({}))).toEqual([]);
  });
});

describe('BSUID · lo escrito desde el teléfono', () => {
  const echo = (fields: Record<string, unknown>) =>
    parseWhatsappEchoes(
      event({ message_echoes: [{ id: 'e1', ...fields }] }, 'smb_message_echoes'),
    );

  it('sin número, el chat es el BSUID', () => {
    expect(echo({ to_user_id: BSUID })).toEqual([expect.objectContaining({ to: BSUID })]);
    expect(echo({ to_user_id: BSUID })[0]).not.toHaveProperty('toUserId');
  });

  it('con ambos, conserva también el BSUID para pausar ese chat', () => {
    expect(echo({ to: PHONE, to_user_id: BSUID })).toEqual([
      expect.objectContaining({ to: PHONE, toUserId: BSUID }),
    ]);
  });

  it('sin destinatario se ignora', () => {
    expect(echo({})).toEqual([]);
  });
});

describe('BSUID · envío', () => {
  afterEach(() => jest.restoreAllMocks());

  const sentBody = async (send: (client: WhatsappClient) => Promise<boolean>) => {
    const spy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({}) } as unknown as Response);
    await send(new WhatsappClient());
    return JSON.parse(String((spy.mock.calls[0][1] as RequestInit).body));
  };
  const base = { phoneNumberId: '111', to: BSUID, token: 't' };

  it.each([
    ['texto', (c: WhatsappClient) => c.sendText({ ...base, text: 'Hola' })],
    ['imagen', (c: WhatsappClient) => c.sendImage({ ...base, mediaId: 'M' })],
    ['plantilla', (c: WhatsappClient) => c.sendTemplate({ ...base, name: 'x', language: 'es' })],
  ])('%s: usa recipient y no to', async (_kind, send) => {
    const body = await sentBody(send);
    expect(body.recipient).toBe(BSUID);
    expect(body).not.toHaveProperty('to');
  });
});
