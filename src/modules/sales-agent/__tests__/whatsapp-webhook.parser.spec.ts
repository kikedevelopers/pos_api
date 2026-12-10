import {
  parseWhatsappEchoes,
  parseWhatsappWebhook,
} from '../channels/whatsapp/whatsapp-webhook.parser';

const textEvent = (overrides?: {
  phoneNumberId?: string;
  from?: string;
  body?: string;
  name?: string;
  id?: string;
}) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'waba-1',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: {
              display_phone_number: '573001112233',
              phone_number_id: overrides?.phoneNumberId ?? '111222333',
            },
            contacts: [
              {
                profile: { name: overrides?.name ?? 'María' },
                wa_id: overrides?.from ?? '573009998877',
              },
            ],
            messages: [
              {
                from: overrides?.from ?? '573009998877',
                id: overrides?.id ?? 'wamid.ABC',
                timestamp: '1700000000',
                type: 'text',
                text: { body: overrides?.body ?? '  Hola, ¿tienes arroz?  ' },
              },
            ],
          },
        },
      ],
    },
  ],
});

describe('parseWhatsappWebhook', () => {
  it('extrae un mensaje de texto con su phone_number_id y el nombre del remitente', () => {
    expect(parseWhatsappWebhook(textEvent())).toEqual([
      {
        phoneNumberId: '111222333',
        displayPhoneNumber: '573001112233',
        from: '573009998877',
        text: 'Hola, ¿tienes arroz?',
        senderName: 'María',
        messageId: 'wamid.ABC',
      },
    ]);
  });

  it('sin display_phone_number en metadata, omite displayPhoneNumber', () => {
    const event = textEvent() as {
      entry: Array<{ changes: Array<{ value: { metadata: Record<string, unknown> } }> }>;
    };
    delete event.entry[0].changes[0].value.metadata.display_phone_number;
    const [message] = parseWhatsappWebhook(event);
    expect(message).toBeDefined();
    expect(message).not.toHaveProperty('displayPhoneNumber');
  });

  it('ignora eventos de estado (statuses) sin mensajes', () => {
    const statusEvent = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '111' },
                statuses: [{ id: 'wamid.X', status: 'delivered' }],
              },
            },
          ],
        },
      ],
    };
    expect(parseWhatsappWebhook(statusEvent)).toEqual([]);
  });

  it('ignora mensajes que no son de texto (imagen/audio)', () => {
    const imageEvent = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: '111' },
                messages: [{ from: '57300', id: 'wamid.IMG', type: 'image', image: { id: 'x' } }],
              },
            },
          ],
        },
      ],
    };
    expect(parseWhatsappWebhook(imageEvent)).toEqual([]);
  });

  it('descarta un mensaje de texto vacío', () => {
    expect(parseWhatsappWebhook(textEvent({ body: '   ' }))).toEqual([]);
  });

  it('sin phone_number_id no devuelve nada', () => {
    const noMeta = {
      entry: [
        {
          changes: [
            { value: { messages: [{ from: '1', id: 'a', type: 'text', text: { body: 'hola' } }] } },
          ],
        },
      ],
    };
    expect(parseWhatsappWebhook(noMeta)).toEqual([]);
  });

  it('ante payloads inválidos devuelve lista vacía (no lanza)', () => {
    expect(parseWhatsappWebhook(undefined)).toEqual([]);
    expect(parseWhatsappWebhook(null)).toEqual([]);
    expect(parseWhatsappWebhook({})).toEqual([]);
    expect(parseWhatsappWebhook({ entry: 'nope' })).toEqual([]);
  });

  it('mensaje sin nombre en contacts queda sin senderName', () => {
    const noContact = {
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: '999' },
                messages: [{ from: '57301', id: 'wamid.N', type: 'text', text: { body: 'hola' } }],
              },
            },
          ],
        },
      ],
    };
    expect(parseWhatsappWebhook(noContact)).toEqual([
      {
        phoneNumberId: '999',
        from: '57301',
        text: 'hola',
        senderName: undefined,
        messageId: 'wamid.N',
      },
    ]);
  });
});

const wrap = (value: unknown, field = 'messages') => ({
  entry: [{ changes: [{ field, value }] }],
});

describe('parseWhatsappWebhook · notas de voz', () => {
  it('extrae el audio con su id de archivo y el texto vacío', () => {
    const [message] = parseWhatsappWebhook(
      wrap({
        metadata: { phone_number_id: '111' },
        messages: [
          { from: '57301', id: 'a', type: 'audio', audio: { id: 'M1', mime_type: 'audio/ogg' } },
        ],
      }),
    );
    expect(message).toMatchObject({ text: '', audio: { mediaId: 'M1', mimeType: 'audio/ogg' } });
  });

  it('un audio sin id se descarta', () => {
    expect(
      parseWhatsappWebhook(
        wrap({
          metadata: { phone_number_id: '111' },
          messages: [{ from: '57301', id: 'a', type: 'audio', audio: {} }],
        }),
      ),
    ).toEqual([]);
  });
});

describe('parseWhatsappEchoes', () => {
  const value = {
    metadata: { phone_number_id: '111' },
    message_echoes: [
      { to: '57301', id: 'e1', timestamp: '1700000000', type: 'text', text: { body: ' Hola ' } },
      { to: '57302', id: 'e2', type: 'image' },
      { id: 'sin-destino' },
    ],
  };

  it('extrae lo enviado desde el teléfono, con o sin texto', () => {
    expect(parseWhatsappEchoes(wrap(value, 'smb_message_echoes'), 5000)).toEqual([
      { phoneNumberId: '111', to: '57301', text: 'Hola', messageId: 'e1', sentAt: 1700000000000 },
      { phoneNumberId: '111', to: '57302', text: '', messageId: 'e2', sentAt: 5000 },
    ]);
  });

  it('ignora otros campos del webhook y payloads inválidos', () => {
    expect(parseWhatsappEchoes(wrap(value, 'messages'))).toEqual([]);
    expect(parseWhatsappEchoes(wrap({ message_echoes: [] }, 'smb_message_echoes'))).toEqual([]);
    expect(parseWhatsappEchoes(null)).toEqual([]);
    expect(parseWhatsappEchoes({ entry: [{}] })).toEqual([]);
  });

  it('un eco nunca se confunde con un mensaje de un cliente', () => {
    expect(parseWhatsappWebhook(wrap(value, 'smb_message_echoes'))).toEqual([]);
  });
});

describe('parseWhatsappWebhook: lo que llega al sincronizar no se contesta', () => {
  const event = (field: string, value: object) => ({
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [{ field, value: { metadata: { phone_number_id: '111222333' }, ...value } }],
      },
    ],
  });
  const oldMessages = [
    { from: '573009998877', id: 'wamid.OLD1', type: 'text', text: { body: 'pedido viejo' } },
    { from: '573009998877', id: 'wamid.OLD2', type: 'audio', audio: { id: 'media-1' } },
  ];

  it('ignora mensajes antiguos del historial aunque vengan en `messages`', () => {
    expect(parseWhatsappWebhook(event('history', { messages: oldMessages }))).toEqual([]);
    expect(parseWhatsappEchoes(event('history', { messages: oldMessages }))).toEqual([]);
  });

  it.each([
    ['history', { history: [{ threads: [] }] }],
    ['smb_app_state_sync', { state_sync: [{ type: 'contact' }] }],
    ['account_update', { event: 'PARTNER_ADDED' }],
  ])('acepta %s sin producir mensajes ni romperse', (field, value) => {
    expect(parseWhatsappWebhook(event(field, value))).toEqual([]);
    expect(parseWhatsappEchoes(event(field, value))).toEqual([]);
  });

  it('sigue leyendo los mensajes nuevos', () => {
    expect(parseWhatsappWebhook(event('messages', { messages: oldMessages }))).toHaveLength(2);
  });
});
