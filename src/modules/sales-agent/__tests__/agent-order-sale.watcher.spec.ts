import type { DataSource, QueryRunner } from 'typeorm';

import { AgentOrderSaleWatcher } from '../agent-order-sale.watcher';
import type { SalesAgentOrdersService } from '../sales-agent-orders.service';

const setup = () => {
  const onTicketsChanged = jest.fn().mockResolvedValue(undefined);
  const dataSource = { subscribers: [] as unknown[] } as unknown as DataSource;
  const watcher = new AgentOrderSaleWatcher(dataSource, {
    onTicketsChanged,
  } as unknown as SalesAgentOrdersService);
  const runner = (active: boolean) => ({ isTransactionActive: active }) as unknown as QueryRunner;
  const insert = (queryRunner: QueryRunner, event_type: string, sale_invoice_id = '90') =>
    watcher.afterInsert({
      queryRunner,
      entity: { company_id: '7', sale_invoice_id, event_type },
    } as never);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return { watcher, dataSource, onTicketsChanged, runner, insert, flush };
};

describe('AgentOrderSaleWatcher', () => {
  it('se registra UNA vez como subscriber y escucha el historial de ventas', () => {
    const h = setup();
    h.watcher.onModuleInit();
    h.watcher.onModuleInit();
    expect(h.dataSource.subscribers).toEqual([h.watcher]);
    expect(h.watcher.listenTo().name).toBe('SaleStatusHistory');
  });

  it('cobro dentro de una transacción: actúa SOLO tras el commit y resuelve la solicitud', async () => {
    const h = setup();
    const tx = h.runner(true);
    h.insert(tx, 'PAID');
    await h.flush();
    expect(h.onTicketsChanged).not.toHaveBeenCalled();
    h.watcher.afterTransactionCommit({ queryRunner: tx } as never);
    await h.flush();
    expect(h.onTicketsChanged).toHaveBeenCalledWith(7, [90], true);
  });

  it('edición del pedido resuelve; anulación solo refresca', async () => {
    const h = setup();
    const tx = h.runner(true);
    h.insert(tx, 'ORDER_EDITED', '90');
    h.insert(tx, 'VOIDED', '91');
    h.watcher.afterTransactionCommit({ queryRunner: tx } as never);
    await h.flush();
    expect(h.onTicketsChanged).toHaveBeenCalledWith(7, [90], true);
    expect(h.onTicketsChanged).toHaveBeenCalledWith(7, [91], false);
  });

  it('rollback: no avisa nada', async () => {
    const h = setup();
    const tx = h.runner(true);
    h.insert(tx, 'PAID');
    h.watcher.afterTransactionRollback({ queryRunner: tx } as never);
    h.watcher.afterTransactionCommit({ queryRunner: tx } as never);
    await h.flush();
    expect(h.onTicketsChanged).not.toHaveBeenCalled();
  });

  it('fuera de transacción actúa de inmediato', async () => {
    const h = setup();
    h.insert(h.runner(false), 'COLLECTED');
    await h.flush();
    expect(h.onTicketsChanged).toHaveBeenCalledWith(7, [90], true);
  });

  it('ignora eventos que no mueven el tablero (abono, creación)', async () => {
    const h = setup();
    const tx = h.runner(true);
    h.insert(tx, 'INSTALLMENT');
    h.insert(tx, 'CREATED');
    h.watcher.afterTransactionCommit({ queryRunner: tx } as never);
    await h.flush();
    expect(h.onTicketsChanged).not.toHaveBeenCalled();
  });

  it('nunca lanza: ni con datos raros ni si el refresco falla', async () => {
    const h = setup();
    expect(() => h.watcher.afterInsert({ queryRunner: h.runner(true) } as never)).not.toThrow();
    h.onTicketsChanged.mockRejectedValueOnce(new Error('db'));
    h.insert(h.runner(false), 'PAID');
    await h.flush();
    expect(h.onTicketsChanged).toHaveBeenCalled();
  });
});
