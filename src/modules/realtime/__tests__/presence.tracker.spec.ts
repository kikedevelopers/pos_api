import type { DataSource } from 'typeorm';

import { PRESENCE_GRACE_MS, PresenceTracker } from '../presence.tracker';
import { RealtimeGateway } from '../realtime.gateway';

const make = (query = jest.fn().mockResolvedValue([])) => {
  const tracker = new PresenceTracker({ query } as unknown as DataSource);
  const changes = jest.fn();
  tracker.onChange(changes);
  return { tracker, query, changes };
};

describe('PresenceTracker', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('marca en línea en la primera conexión y avisa una sola vez', async () => {
    const { tracker, query, changes } = make();

    await tracker.connected(7, 1);
    await tracker.connected(7, 1);

    expect(tracker.isOnline(7)).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(changes).toHaveBeenCalledWith({ user_id: 7, company_id: 1 });
  });

  it('con otra ventana abierta sigue en línea', async () => {
    const { tracker } = make();
    await tracker.connected(7, 1);
    await tracker.connected(7, 1);

    tracker.disconnected(7);
    jest.advanceTimersByTime(PRESENCE_GRACE_MS * 2);

    expect(tracker.isOnline(7)).toBe(true);
  });

  it('sale tras el margen y guarda la hora en que se fue', async () => {
    const { tracker, query, changes } = make();
    jest.setSystemTime(new Date('2026-12-21T15:00:00.000Z'));
    await tracker.connected(7, 1);

    tracker.disconnected(7);
    expect(tracker.isOnline(7)).toBe(true);
    await jest.advanceTimersByTimeAsync(PRESENCE_GRACE_MS);

    expect(tracker.isOnline(7)).toBe(false);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('last_seen_at'), [
      7,
      new Date('2026-12-21T15:00:00.000Z'),
    ]);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('volver dentro del margen no reinicia la hora ni avisa', async () => {
    const { tracker, query, changes } = make();
    await tracker.connected(7, 1);
    tracker.disconnected(7);

    await tracker.connected(7, 1);
    await jest.advanceTimersByTimeAsync(PRESENCE_GRACE_MS * 2);

    expect(tracker.isOnline(7)).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('desconectar a quien no está no hace nada', () => {
    const { tracker, query } = make();

    tracker.disconnected(99);

    expect(query).not.toHaveBeenCalled();
  });

  it('un fallo de la base no rompe la conexión', async () => {
    const { tracker } = make(jest.fn().mockRejectedValue(new Error('sin base')));

    await expect(tracker.connected(7, 1)).resolves.toBeUndefined();
    expect(tracker.isOnline(7)).toBe(true);
  });

  it('al apagar el servidor anota la salida de quienes estaban', async () => {
    const { tracker, query } = make();
    await tracker.connected(7, 1);
    await tracker.connected(8, 1);
    query.mockClear();

    await tracker.onModuleDestroy();

    expect(query).toHaveBeenCalledTimes(2);
    expect(tracker.isOnline(7)).toBe(false);
  });
});

describe('RealtimeGateway — presencia', () => {
  const connect = (payload: Record<string, unknown>) => {
    const presence = { connected: jest.fn(), disconnected: jest.fn() };
    const gateway = new RealtimeGateway(
      { verify: jest.fn().mockReturnValue(payload) } as never,
      { getOrThrow: jest.fn().mockReturnValue('secret') } as never,
      presence as never,
    );
    const client = {
      data: {},
      handshake: { auth: { token: 't' }, headers: {} },
      join: jest.fn(),
      disconnect: jest.fn(),
    };
    gateway.handleConnection(client as never);
    gateway.handleDisconnect(client as never);
    return presence;
  };

  it('cuenta la conexión y la desconexión de un usuario de la app', () => {
    const presence = connect({ user_id: 4, company_id: 1, type: 'employee' });

    expect(presence.connected).toHaveBeenCalledWith(4, 1);
    expect(presence.disconnected).toHaveBeenCalledWith(4);
  });

  it('el portal de la cuenta no pone a nadie en línea', () => {
    const presence = connect({ user_id: 4, company_id: 1, type: 'owner', scope: 'portal' });

    expect(presence.connected).not.toHaveBeenCalled();
    expect(presence.disconnected).not.toHaveBeenCalled();
  });
});
