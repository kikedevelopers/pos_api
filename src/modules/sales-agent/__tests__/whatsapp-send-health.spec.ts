import {
  DISPLAY_NAME_BLOCK_WINDOW_MS,
  DISPLAY_NAME_NOT_APPROVED_CODE,
  clearSendFailures,
  isDisplayNameBlocked,
  recordSendFailure,
} from '../channels/whatsapp/whatsapp-send-health';

afterEach(() => clearSendFailures('111'));

describe('rastro de envíos rechazados por el nombre del número', () => {
  it('sin rechazos no hay bloqueo', () => {
    expect(isDisplayNameBlocked('111')).toBe(false);
  });

  it('el error 131037 marca el número como bloqueado', () => {
    recordSendFailure('111', DISPLAY_NAME_NOT_APPROVED_CODE);
    expect(isDisplayNameBlocked('111')).toBe(true);
  });

  it.each([undefined, 100, 131047, 131005])('el código %p no bloquea', (code) => {
    recordSendFailure('111', code);
    expect(isDisplayNameBlocked('111')).toBe(false);
  });

  it('un número no afecta a otro', () => {
    recordSendFailure('111', DISPLAY_NAME_NOT_APPROVED_CODE);
    expect(isDisplayNameBlocked('222')).toBe(false);
  });

  it('el bloqueo vence con el tiempo', () => {
    const now = 1_000_000;
    recordSendFailure('111', DISPLAY_NAME_NOT_APPROVED_CODE, now);
    expect(isDisplayNameBlocked('111', now + DISPLAY_NAME_BLOCK_WINDOW_MS - 1)).toBe(true);
    expect(isDisplayNameBlocked('111', now + DISPLAY_NAME_BLOCK_WINDOW_MS + 1)).toBe(false);
  });

  it('se limpia al aprobarse el nombre', () => {
    recordSendFailure('111', DISPLAY_NAME_NOT_APPROVED_CODE);
    clearSendFailures('111');
    expect(isDisplayNameBlocked('111')).toBe(false);
  });

  it('un número vacío nunca se registra', () => {
    recordSendFailure('', DISPLAY_NAME_NOT_APPROVED_CODE);
    expect(isDisplayNameBlocked('')).toBe(false);
  });
});
