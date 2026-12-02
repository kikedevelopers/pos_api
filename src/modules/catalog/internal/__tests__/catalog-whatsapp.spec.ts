import { validateWhatsappNumber, WHATSAPP_NUMBER_PATTERN } from '../catalog-whatsapp';

describe('validateWhatsappNumber', () => {
  it('antepone el 57 a un celular colombiano de 10 dígitos', () => {
    expect(validateWhatsappNumber('3001234567')).toEqual({ ok: true, number: '573001234567' });
  });

  it('limpia espacios, guiones, paréntesis y el "+"', () => {
    expect(validateWhatsappNumber('+57 300 123-4567')).toEqual({ ok: true, number: '573001234567' });
    expect(validateWhatsappNumber('(300) 123 4567')).toEqual({ ok: true, number: '573001234567' });
  });

  it('respeta un número internacional que ya trae indicativo (11 a 15 dígitos)', () => {
    expect(validateWhatsappNumber('+58 412 1234567')).toEqual({ ok: true, number: '584121234567' });
    expect(validateWhatsappNumber('123456789012345')).toEqual({ ok: true, number: '123456789012345' });
  });

  it.each([null, undefined, '', '   ', '+ - ()'])('trata «%s» como borrar el número', (raw) => {
    expect(validateWhatsappNumber(raw)).toEqual({ ok: true, number: null });
  });

  it.each(['12345', '6011234567', '1234567890123456', 'abc123'])(
    'rechaza «%s» (no parece un WhatsApp)',
    (raw) => {
      expect(validateWhatsappNumber(raw)).toEqual({ ok: false });
    },
  );

  it('todo número aceptado cumple el patrón del CHECK de la base', () => {
    for (const raw of ['3001234567', '+58 412 1234567', '123456789012345']) {
      const result = validateWhatsappNumber(raw);
      expect(result.ok && result.number && WHATSAPP_NUMBER_PATTERN.test(result.number)).toBe(true);
    }
  });
});
