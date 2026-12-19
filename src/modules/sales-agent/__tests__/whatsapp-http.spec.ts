import { createHmac } from 'node:crypto';

import type { ConfigService } from '@nestjs/config';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { IS_PUBLIC_KEY } from '@/common/decorators/public.decorator';
import { AdminLevelGuard } from '@/common/guards/admin-level.guard';

import { CompleteConnectionDto } from '../channels/whatsapp/dto/whatsapp-connection.dto';
import {
  WhatsappConnectionController,
  WhatsappConnectPageController,
} from '../channels/whatsapp/whatsapp-connection.controller';
import type { WhatsappConnectionService } from '../channels/whatsapp/whatsapp-connection.service';
import type { WhatsappHandlerService } from '../channels/whatsapp/whatsapp-handler.service';
import { WhatsappWebhookController } from '../channels/whatsapp/whatsapp.controller';
import type { WhatsappWindowService } from '../channels/whatsapp/whatsapp-window.service';

const guardsOf = (method: keyof WhatsappConnectionController): unknown[] =>
  Reflect.getMetadata(GUARDS_METADATA, WhatsappConnectionController.prototype[method]) ?? [];

describe('permisos de /whatsapp', () => {
  it('conectar y desconectar son de nivel admin', () => {
    expect(guardsOf('createSession')).toContain(AdminLevelGuard);
    expect(guardsOf('disconnect')).toContain(AdminLevelGuard);
  });

  it('ver el estado y enviar un comprobante sirven a cualquier usuario', () => {
    expect(guardsOf('status')).toEqual([]);
    expect(guardsOf('sendTicket')).toEqual([]);
  });

  it('solo la página de conexión es pública', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, WhatsappConnectPageController)).toBe(true);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, WhatsappConnectionController)).toBeUndefined();
  });

  it('la página pública no recibe datos sensibles al completar', async () => {
    const complete = jest.fn().mockResolvedValue({
      connected: true,
      phone: '+57 300',
      name: 'Granero',
      expires_at: 'x',
      available: true,
    });
    const controller = new WhatsappConnectPageController({
      complete,
    } as unknown as WhatsappConnectionService);
    await expect(
      controller.complete({ session: 's', code: 'c', waba_id: '222222' }),
    ).resolves.toEqual({ connected: true, phone: '+57 300', name: 'Granero' });
  });
});

describe('CompleteConnectionDto', () => {
  const base = { session: 's', code: 'c', waba_id: '123456' };
  const errors = async (value: object) =>
    (await validate(plainToInstance(CompleteConnectionDto, value))).map((e) => e.property);

  it('acepta lo que manda la página', async () => {
    await expect(errors({ ...base, phone_number_id: null, coexistence: true })).resolves.toEqual(
      [],
    );
  });

  it.each([
    [{ waba_id: '../me' }, 'waba_id'],
    [{ phone_number_id: 'abc' }, 'phone_number_id'],
    [{ code: '' }, 'code'],
    [{ session: '' }, 'session'],
    [{ coexistence: 'si' }, 'coexistence'],
  ])('rechaza %p', async (override, property) => {
    await expect(errors({ ...base, ...override })).resolves.toContain(property);
  });
});

describe('webhook de WhatsApp', () => {
  const secret = 'app-secret';
  const make = () => {
    const process = jest.fn().mockResolvedValue(undefined);
    const processEchoes = jest.fn().mockResolvedValue(undefined);
    const noteInbound = jest.fn().mockResolvedValue(undefined);
    const handleNameDecision = jest.fn().mockResolvedValue(undefined);
    const controller = new WhatsappWebhookController(
      { process, processEchoes } as unknown as WhatsappHandlerService,
      { getOrThrow: () => ({ appSecret: secret }) } as unknown as ConfigService,
      { noteInbound } as unknown as WhatsappWindowService,
      { handleNameDecision } as unknown as WhatsappConnectionService,
    );
    const send = (body: unknown, signWith = secret) => {
      const rawBody = Buffer.from(JSON.stringify(body));
      const signature = `sha256=${createHmac('sha256', signWith).update(rawBody).digest('hex')}`;
      return controller.receive({ rawBody } as never, body, signature);
    };
    return { send, process, processEchoes, noteInbound, handleNameDecision };
  };
  const event = (field: string, value: object) => ({
    entry: [{ changes: [{ field, value: { metadata: { phone_number_id: '111' }, ...value } }] }],
  });

  it('anota la ventana de 24 h antes de procesar el mensaje', async () => {
    const h = make();
    h.send(
      event('messages', {
        messages: [{ from: '57301', id: 'a', type: 'text', text: { body: 'hola' } }],
      }),
    );
    await new Promise(setImmediate);
    expect(h.noteInbound).toHaveBeenCalled();
    expect(h.process).toHaveBeenCalled();
    expect(h.noteInbound.mock.invocationCallOrder[0]).toBeLessThan(
      h.process.mock.invocationCallOrder[0],
    );
  });

  it('entrega los ecos del teléfono sin tratarlos como mensajes de clientes', () => {
    const h = make();
    h.send(event('smb_message_echoes', { message_echoes: [{ to: '57301', id: 'e' }] }));
    expect(h.processEchoes).toHaveBeenCalled();
    expect(h.process).not.toHaveBeenCalled();
  });

  it('entrega la aprobación del nombre a la conexión, sin tratarla como mensaje', () => {
    const h = make();
    h.send({
      entry: [
        {
          id: 'waba-9',
          changes: [{ field: 'phone_number_name_update', value: { decision: 'APPROVED' } }],
        },
      ],
    });
    expect(h.handleNameDecision).toHaveBeenCalledWith({ wabaId: 'waba-9', decision: 'APPROVED' });
    expect(h.process).not.toHaveBeenCalled();
    expect(h.processEchoes).not.toHaveBeenCalled();
  });

  it('un mensaje normal no toca el nombre del número', () => {
    const h = make();
    h.send(event('messages', {}));
    expect(h.handleNameDecision).not.toHaveBeenCalled();
  });

  it('con firma ajena no procesa nada', () => {
    const h = make();
    expect(() => h.send(event('messages', {}), 'otro')).toThrow('Firma');
    expect(h.noteInbound).not.toHaveBeenCalled();
    expect(h.processEchoes).not.toHaveBeenCalled();
    expect(h.handleNameDecision).not.toHaveBeenCalled();
  });
});
