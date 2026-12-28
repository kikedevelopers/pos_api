import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import type { WhatsappConnectionService } from '../channels/whatsapp/whatsapp-connection.service';
import {
  TICKET_MAX_BYTES,
  WhatsappOutboundService,
} from '../channels/whatsapp/whatsapp-outbound.service';
import { WhatsappWindowService } from '../channels/whatsapp/whatsapp-window.service';
import { WhatsappClient } from '../channels/whatsapp/whatsapp.client';

const PNG = Buffer.from('png-bytes').toString('base64');
const PHONE = '300 111 2233';
const TO = '573001112233';

const setup = (options: { connected?: boolean; open?: boolean } = {}) => {
  const credentials = jest
    .fn()
    .mockResolvedValue(
      options.connected === false ? null : { phoneNumberId: '111', token: 'tenant' },
    );
  const connection = { credentials } as unknown as WhatsappConnectionService;
  const isOpen = jest.fn().mockResolvedValue(options.open ?? true);
  const windows = { isOpen } as unknown as WhatsappWindowService;
  const configService = {
    get: jest.fn().mockReturnValue({ graphApiVersion: 'v21.0' }),
  } as unknown as ConfigService;
  const service = new WhatsappOutboundService(connection, windows, configService);
  return {
    service,
    isOpen,
    upload: jest.spyOn(WhatsappClient.prototype, 'uploadMedia').mockResolvedValue('MEDIA'),
    image: jest.spyOn(WhatsappClient.prototype, 'sendImage').mockResolvedValue(true),
    text: jest.spyOn(WhatsappClient.prototype, 'sendText').mockResolvedValue(true),
    template: jest.spyOn(WhatsappClient.prototype, 'sendTemplate').mockResolvedValue(true),
  };
};

afterEach(() => jest.restoreAllMocks());

describe('WhatsappOutboundService.sendTicket', () => {
  it('dentro de las 24 h envía la imagen con su pie', async () => {
    const h = setup();
    await h.service.sendTicket(7, PHONE, PNG);
    expect(h.image).toHaveBeenCalledWith(
      expect.objectContaining({ to: TO, mediaId: 'MEDIA', caption: 'Gracias por su compra' }),
    );
    expect(h.template).not.toHaveBeenCalled();
  });

  it('fuera de las 24 h usa la plantilla con la imagen en la cabecera', async () => {
    const h = setup({ open: false });
    await h.service.sendTicket(7, PHONE, PNG);
    expect(h.image).not.toHaveBeenCalled();
    expect(h.template).toHaveBeenCalledWith(
      expect.objectContaining({ to: TO, name: 'placepos_comprobante', language: 'es' }),
    );
  });

  it('plantilla sin aprobar: lo explica', async () => {
    const h = setup({ open: false });
    h.template.mockResolvedValue(false);
    await expect(h.service.sendTicket(7, PHONE, PNG)).rejects.toMatchObject({
      response: { code: 'WHATSAPP_TEMPLATE_UNAVAILABLE' },
    });
  });

  it.each([
    ['número inválido', '12', PNG, 'WHATSAPP_INVALID_NUMBER'],
    ['imagen vacía', PHONE, '', 'WHATSAPP_INVALID_TICKET'],
    [
      'imagen enorme',
      PHONE,
      Buffer.alloc(TICKET_MAX_BYTES + 1).toString('base64'),
      'WHATSAPP_INVALID_TICKET',
    ],
  ])('rechaza %s sin subir nada', async (_label, phone, image, code) => {
    const h = setup();
    await expect(h.service.sendTicket(7, phone, image)).rejects.toMatchObject({
      response: { code },
    });
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('sin conexión', async () => {
    const h = setup({ connected: false });
    await expect(h.service.sendTicket(7, PHONE, PNG)).rejects.toMatchObject({
      response: { code: 'WHATSAPP_NOT_CONNECTED' },
    });
  });

  it.each(['upload', 'image'] as const)('si Meta falla en %s avisa', async (step) => {
    const h = setup();
    if (step === 'upload') h.upload.mockResolvedValue(null);
    else h.image.mockResolvedValue(false);
    await expect(h.service.sendTicket(7, PHONE, PNG)).rejects.toMatchObject({
      response: { code: 'WHATSAPP_SEND_FAILED' },
    });
  });
});

describe('WhatsappOutboundService.sendText', () => {
  it('envía dentro de la ventana y devuelve el número normalizado', async () => {
    const h = setup();
    await expect(h.service.sendText(7, PHONE, 'Hola')).resolves.toBe(TO);
    expect(h.text).toHaveBeenCalledWith(expect.objectContaining({ to: TO, token: 'tenant' }));
  });

  it('fuera de la ventana no intenta enviar', async () => {
    const h = setup({ open: false });
    await expect(h.service.sendText(7, PHONE, 'Hola')).rejects.toMatchObject({
      response: { code: 'WHATSAPP_WINDOW_CLOSED' },
    });
    expect(h.text).not.toHaveBeenCalled();
  });

  it('si Meta falla avisa', async () => {
    const h = setup();
    h.text.mockResolvedValue(false);
    await expect(h.service.sendText(7, PHONE, 'Hola')).rejects.toMatchObject({
      response: { code: 'WHATSAPP_SEND_FAILED' },
    });
  });
});

describe('WhatsappOutboundService.notifyOwner', () => {
  const credentials = { phoneNumberId: '111', token: 'tenant' };

  it('con la ventana abierta manda el texto completo', async () => {
    const h = setup();
    await expect(h.service.notifyOwner(7, credentials, PHONE, 'Pedido\nnuevo')).resolves.toBe(true);
    expect(h.text).toHaveBeenCalledWith(expect.objectContaining({ text: 'Pedido\nnuevo' }));
  });

  it('con la ventana cerrada usa la plantilla en una sola línea', async () => {
    const h = setup({ open: false });
    await h.service.notifyOwner(7, credentials, PHONE, 'Pedido\nnuevo');
    expect(h.template.mock.calls[0][0].components).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: 'Pedido · nuevo' }] },
    ]);
  });

  it('un número inválido no envía nada', async () => {
    const h = setup();
    await expect(h.service.notifyOwner(7, credentials, 'abc', 'x')).resolves.toBe(false);
    expect(h.text).not.toHaveBeenCalled();
  });
});

describe('WhatsappWindowService', () => {
  const make = (rows: unknown[]) => {
    const query = jest.fn().mockResolvedValue(rows);
    return { query, service: new WhatsappWindowService({ query } as unknown as DataSource) };
  };

  it.each([
    [1, true],
    [23, true],
    [23.99, false],
    [30, false],
  ])('último mensaje hace %s h → abierta: %s', async (hours, open) => {
    const { service } = make([{ last_inbound_at: new Date(Date.now() - hours * 3_600_000) }]);
    await expect(service.isOpen(7, TO)).resolves.toBe(open);
  });

  it('sin mensajes previos está cerrada', async () => {
    await expect(make([]).service.isOpen(7, TO)).resolves.toBe(false);
  });

  it('anota cada mensaje entrante y no lanza si la base falla', async () => {
    const { query, service } = make([]);
    await service.noteInbound([{ phoneNumberId: '111', from: TO }]);
    expect(query.mock.calls[0][1]).toEqual(['111', TO]);
    query.mockRejectedValue(new Error('caída'));
    await expect(
      service.noteInbound([{ phoneNumberId: '111', from: TO }]),
    ).resolves.toBeUndefined();
  });
});

describe('WhatsappOutboundService.sendText a un cliente sin número', () => {
  const BSUID = 'CO.13491208655302741918';

  it('envía al BSUID tal cual, sin convertirlo en número', async () => {
    const h = setup();
    await expect(h.service.sendText(7, BSUID, 'Hola')).resolves.toBe(BSUID);
    expect(h.text).toHaveBeenCalledWith(expect.objectContaining({ to: BSUID }));
    expect(h.isOpen).toHaveBeenCalledWith(7, BSUID);
  });

  it('fuera de las 24 h no envía', async () => {
    const h = setup({ open: false });
    await expect(h.service.sendText(7, BSUID, 'Hola')).rejects.toBeDefined();
    expect(h.text).not.toHaveBeenCalled();
  });
});
