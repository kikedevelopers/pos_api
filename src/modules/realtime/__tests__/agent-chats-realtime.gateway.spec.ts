import {
  AGENT_CHATS_CHANGED_EVENT,
  AGENT_CHATS_TYPING_EVENT,
  RealtimeGateway,
} from '../realtime.gateway';

/**
 * Agente → Chats lo ven también empleados con rol Administrador: la señal va a
 * la room company-wide y solo lleva el id del chat y el motivo (sin datos del
 * cliente).
 */
describe('RealtimeGateway · agent-chats:changed', () => {
  function build() {
    const emit = jest.fn();
    const to = jest.fn().mockReturnValue({ emit });
    const gateway = new RealtimeGateway(
      { verify: jest.fn() } as never,
      { getOrThrow: jest.fn().mockReturnValue('secret') } as never,
      { connected: jest.fn(), disconnected: jest.fn() } as never,
    );
    (gateway as unknown as { server: unknown }).server = { to };
    return { gateway, to, emit };
  }

  it('emite a la room company-wide con el chat y el motivo', () => {
    const { gateway, to, emit } = build();

    gateway.emitAgentChatsChanged(42, { conversation_id: 9, reason: 'message' });

    expect(to).toHaveBeenCalledWith('company:42');
    expect(emit).toHaveBeenCalledWith(AGENT_CHATS_CHANGED_EVENT, {
      companyId: 42,
      conversation_id: 9,
      reason: 'message',
    });
  });

  it('el companyId del payload no puede apuntar a otro negocio', () => {
    const { gateway, emit } = build();

    gateway.emitAgentChatsChanged(42, {
      companyId: 7,
      conversation_id: 9,
      reason: 'control',
    } as never);

    expect(emit).toHaveBeenCalledWith(
      AGENT_CHATS_CHANGED_EVENT,
      expect.objectContaining({ companyId: 42, reason: 'control' }),
    );
  });

  it('escribiendo…: a la room del negocio, sin datos del cliente y sin poder cambiar de negocio', () => {
    const { gateway, to, emit } = build();

    gateway.emitAgentChatsTyping(42, { companyId: 7, conversation_id: 9, active: true } as never);

    expect(to).toHaveBeenCalledWith('company:42');
    expect(emit).toHaveBeenCalledWith(AGENT_CHATS_TYPING_EVENT, {
      companyId: 42,
      conversation_id: 9,
      active: true,
    });
  });
});
