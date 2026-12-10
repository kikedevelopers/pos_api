import {
  BURST_GRACE_MS,
  BURST_INCOMPLETE_GRACE_MS,
  burstGraceMs,
  looksIncomplete,
} from '../internal/burst-timing';

describe('looksIncomplete', () => {
  it.each([
    'Tienes flor de jamaica y',
    'quiero una libra de',
    'Hola',
    'hol',
    'Buenas tardes',
    'buenos días!',
    'necesito arroz,',
    'mira...',
    'HOLA 👋',
  ])('"%s" parece cortado', (text) => {
    expect(looksIncomplete(text)).toBe(true);
  });

  it.each([
    'Arandanos??',
    '???',
    'Tienes flor de jamaica?',
    'quiero 2 libras de arroz',
    'Gracias.',
    'sí',
    'Listo 👍',
    '',
    '   ',
  ])('"%s" parece completo', (text) => {
    expect(looksIncomplete(text)).toBe(false);
  });
});

describe('burstGraceMs', () => {
  it('un mensaje completo arranca casi de inmediato', () => {
    expect(burstGraceMs('¿Tienes jamaica?')).toBe(BURST_GRACE_MS);
  });

  it('uno cortado da un respiro corto', () => {
    expect(burstGraceMs('Hola')).toBe(BURST_INCOMPLETE_GRACE_MS);
  });
});
