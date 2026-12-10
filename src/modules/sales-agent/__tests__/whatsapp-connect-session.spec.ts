import {
  CONNECT_SESSION_TTL_MS,
  readConnectSession,
  signConnectSession,
} from '../channels/whatsapp/whatsapp-connect-session';
import { phoneFromQrChatId, toWhatsappNumber } from '../channels/whatsapp/whatsapp-phone';
import { toTemplateParameter } from '../channels/whatsapp/whatsapp-templates';
import { resolveWhatsappToken, sealWhatsappToken } from '../channels/whatsapp/whatsapp-token';
import type { SalesBotConfigEntity } from '../entities/sales-bot-config.entity';

const NOW = 1_800_000_000_000;

describe('pase de conexión de WhatsApp', () => {
  const { token } = signConnectSession({ company_id: 7, user_id: 4 }, 'secreto', NOW);

  it('se lee dentro de su vigencia', () => {
    expect(readConnectSession(token, 'secreto', NOW + 1000)).toMatchObject({ company_id: 7 });
  });

  it('vence', () => {
    expect(readConnectSession(token, 'secreto', NOW + CONNECT_SESSION_TTL_MS + 1)).toBeNull();
  });

  it('rechaza otro secreto, cuerpo alterado o basura', () => {
    const [, signature] = token.split('.');
    const body = Buffer.from(
      JSON.stringify({ company_id: 99, user_id: 4, expires_at: NOW + 1000 }),
    ).toString('base64url');
    expect(readConnectSession(token, 'otro', NOW)).toBeNull();
    expect(readConnectSession(`${body}.${signature}`, 'secreto', NOW)).toBeNull();
    for (const bad of ['', 'abc', 'a.b.c', undefined, null]) {
      expect(readConnectSession(bad, 'secreto', NOW)).toBeNull();
    }
    expect(readConnectSession(token, '', NOW)).toBeNull();
  });
});

describe('token de WhatsApp por negocio', () => {
  const secret = 's'.repeat(40);
  const shared = { accessToken: 'shared', tokenSecret: secret } as never;
  const row = (value: Partial<SalesBotConfigEntity>) => value as SalesBotConfigEntity;

  it('descifra el token guardado', () => {
    const sealed = sealWhatsappToken('EAAG-real', secret);
    expect(resolveWhatsappToken(row({ whatsapp_access_token: sealed }), shared)).toBe('EAAG-real');
  });

  it('un token cifrado ilegible no cae al compartido', () => {
    const sealed = sealWhatsappToken('EAAG-real', 'z'.repeat(40));
    expect(resolveWhatsappToken(row({ whatsapp_access_token: sealed }), shared)).toBe('');
  });

  it('configuración manual: texto plano o el compartido', () => {
    expect(resolveWhatsappToken(row({ whatsapp_access_token: 'propio' }), shared)).toBe('propio');
    expect(resolveWhatsappToken(row({ whatsapp_access_token: null }), shared)).toBe('shared');
    expect(resolveWhatsappToken(null, undefined)).toBe('');
  });

  it('conectado con el botón y sin token: nunca usa el compartido', () => {
    expect(resolveWhatsappToken(row({ whatsapp_connected_at: new Date() }), shared)).toBe('');
  });
});

describe('números y parámetros', () => {
  it('antepone 57 al móvil colombiano y rechaza lo inválido', () => {
    expect(toWhatsappNumber('300 111-2233')).toBe('573001112233');
    expect(toWhatsappNumber('+1 (555) 123-4567')).toBe('15551234567');
    for (const bad of ['', '12345', '1'.repeat(16), null, undefined]) {
      expect(toWhatsappNumber(bad)).toBeNull();
    }
  });

  it('saca el número de un chat QR, no de un @lid ni un grupo', () => {
    expect(phoneFromQrChatId('573001112233:4@s.whatsapp.net')).toBe('573001112233');
    expect(phoneFromQrChatId('999@lid')).toBeNull();
    expect(phoneFromQrChatId('123-456@g.us')).toBeNull();
  });

  it('aplana un aviso para que Meta lo acepte como variable', () => {
    const value = toTemplateParameter('*Pedido nuevo*\n\n2 x Arroz\t  $8.000');
    expect(value).toBe('Pedido nuevo · 2 x Arroz $8.000');
    expect(toTemplateParameter('a'.repeat(900))).toHaveLength(600);
  });
});
