import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { DataSource } from 'typeorm';

import type { ProductImageStorageService } from '@/modules/product-images/product-image-storage.service';
import type { PushNotificationsService } from '@/modules/push-notifications/push-notifications.service';
import type { AuthUser } from '@/common/types/jwt-payload.type';
import type { PresenceTracker } from '@/modules/realtime/presence.tracker';
import type { RealtimeGateway } from '@/modules/realtime/realtime.gateway';
import type { ResolveEffectivePermissionsAction } from '@/modules/roles/actions/resolve-effective-permissions.action';
import { Purchase } from '@/modules/purchases/entities/purchase.entity';
import { FindPurchaseAction } from '@/modules/purchases/actions/find-purchase.action';
import type { PurchasesService } from '@/modules/purchases/purchases.service';
import { FindSaleAction } from '@/modules/sales/actions/find-sale.action';
import { SaleInvoice } from '@/modules/sales/entities/sale-invoice.entity';
import type { SalesService } from '@/modules/sales/sales.service';
import { SharedDocumentViewer } from '@/modules/team-chat/internal/shared-document-viewer';
import { PERMISSION_KEYS } from '@/modules/roles/internal/permission-catalog';
import { SharedDocumentsReader } from '@/modules/team-chat/internal/shared-documents';
import { ChatFileUrlSigner } from '@/modules/team-chat/internal/chat-file-url';
import { TeamDirectoryReader } from '@/modules/team-chat/internal/team-directory';
import { TeamChatPurge } from '@/modules/team-chat/team-chat.purge';
import { TEAM_MESSAGES_PAGE_SIZE, TeamChatService } from '@/modules/team-chat/team-chat.service';

import {
  cleanupCompany,
  createDisposableBranch,
  createDisposableCompany,
  insertCompanyMember,
  insertOwnerUser,
  tryInitDataSource,
} from './helpers/e2e-db';

/** Chats del equipo contra Postgres real. Skip limpio si no hay BD. */
const MAIN = '__E2E_TEAM_CHAT_MAIN__';
const BRANCH = '__E2E_TEAM_CHAT_BRANCH__';
const OTHER = '__E2E_TEAM_CHAT_OTHER__';

describe('Chats del equipo (e2e, pos_db)', () => {
  let ds: DataSource | null = null;
  let service: TeamChatService;
  let documents: SharedDocumentsReader;
  let viewer: SharedDocumentViewer;
  const emit = jest.fn();
  const notifyTeamMessage = jest.fn(async () => undefined);
  const bucket = new Map<string, Buffer>();
  const storage = {
    upload: jest.fn(async (p: { objectName: string; buffer: Buffer }) => {
      bucket.set(p.objectName, p.buffer);
    }),
    remove: jest.fn(async (name: string) => {
      bucket.delete(name);
      return true;
    }),
  };
  const PDF = Buffer.from('%PDF-1.7 contenido de prueba');
  const online = new Set<number>();
  let permissions: string[] = [];
  let main_id = 0;
  let branch_id = 0;
  let other_id = 0;
  let owner_id = 0;
  let outsider_id = 0;
  let cashier_id = 0;
  let seller_id = 0;
  let cashier_employee_id = 0;

  const insertEmployee = async (
    company_id: number,
    name: string,
    options: { login?: boolean; archived?: boolean } = {},
  ): Promise<{ id: number }> => {
    const login = options.login ?? true;
    const username = login ? `e2e_tc_${name}_${Date.now()}` : null;
    const [row] = await ds!.query(
      `INSERT INTO employees (company_id, name, role, login_enabled, username, password, is_archived)
       VALUES ($1, $2, 'employee', $3, $4, $5, $6) RETURNING id`,
      [company_id, name, login, username, login ? 'x' : null, options.archived ?? false],
    );
    return { id: Number(row.id) };
  };

  const userIdOf = async (company_id: number, name: string): Promise<number> => {
    const list = await service.contacts(company_id, owner_id);
    return list.find((c) => c.name === name)!.user_id;
  };

  const send = (
    from: number,
    to: number,
    body: string,
    key = `msg-${Math.random()}`.slice(0, 40),
  ) => service.send(main_id, from, to, { body, client_message_id: key.replace('.', '-') });

  const cleanupAll = async (): Promise<void> => {
    for (const name of [BRANCH, OTHER, MAIN]) {
      const rows = await ds!.query(`SELECT id FROM companies WHERE name = $1`, [name]);
      for (const row of rows) {
        await ds!.query(`DELETE FROM employees WHERE company_id = $1`, [row.id]);
        await cleanupCompany(ds!, Number(row.id));
      }
    }
  };

  beforeAll(async () => {
    ds = await tryInitDataSource();
    if (!ds) {
      // eslint-disable-next-line no-console
      console.warn('[e2e] pos_db no disponible — team-chat e2e SKIPPED.');
      return;
    }
    await cleanupAll();
    service = new TeamChatService(
      ds,
      new TeamDirectoryReader(ds),
      { emitToUsers: emit } as unknown as RealtimeGateway,
      {
        isOnline: (id: number) => online.has(id),
        onChange: jest.fn(),
      } as unknown as PresenceTracker,
      storage as unknown as ProductImageStorageService,
      new ChatFileUrlSigner({ getOrThrow: () => 'secreto-de-prueba' } as never),
      (documents = new SharedDocumentsReader(ds, {
        execute: async () => permissions,
      } as unknown as ResolveEffectivePermissionsAction)),
      { notifyTeamMessage } as unknown as PushNotificationsService,
    );
    const sales = new FindSaleAction(ds.getRepository(SaleInvoice));
    const purchases = new FindPurchaseAction(ds.getRepository(Purchase));
    viewer = new SharedDocumentViewer(
      ds,
      new TeamDirectoryReader(ds),
      {
        findOne: (id: number, company: number) => sales.execute(id, company),
      } as unknown as SalesService,
      {
        findOne: (id: number, company: number) => purchases.execute(id, company),
      } as unknown as PurchasesService,
      { execute: async () => permissions } as unknown as ResolveEffectivePermissionsAction,
    );
    main_id = await createDisposableCompany(ds, MAIN);
    branch_id = await createDisposableBranch(ds, BRANCH);
    other_id = await createDisposableCompany(ds, OTHER);
    owner_id = await insertOwnerUser(ds, main_id, 'team_chat_owner');
    outsider_id = await insertOwnerUser(ds, other_id, 'team_chat_outsider');
    await insertCompanyMember(ds, owner_id, main_id);
    await insertCompanyMember(ds, owner_id, branch_id);
    cashier_employee_id = (await insertEmployee(main_id, 'Cajera')).id;
    await insertEmployee(branch_id, 'Vendedor');
    await insertEmployee(main_id, 'SinAcceso', { login: false });
    await insertEmployee(main_id, 'Archivado', { archived: true });
    await ds.query(
      `INSERT INTO app_settings (company_id, key, value)
       VALUES ($1, 'team_chat_cross_branch_enabled', 'true')`,
      [main_id],
    );
    cashier_id = (await service.contacts(main_id, owner_id)).find(
      (c) => c.name === 'Cajera',
    )!.user_id;
    seller_id = await userIdOf(main_id, 'Vendedor');
  });

  afterAll(async () => {
    if (ds) {
      await cleanupAll();
      await ds.destroy();
    }
  });

  const itDb = (name: string, fn: () => Promise<void>): void => {
    it(name, async () => {
      if (ds) {
        await fn();
      }
    });
  };

  itDb('lista dueño y empleados con acceso de todas las sucursales, y nadie más', async () => {
    const fromCashier = await service.contacts(main_id, cashier_id);
    expect(fromCashier.map((c) => c.name).sort()).toEqual(['E2E Owner', 'Vendedor']);
    expect(fromCashier.find((c) => c.name === 'Vendedor')!.company_name).toBe(BRANCH);

    const fromBranch = await service.contacts(branch_id, seller_id);
    expect(fromBranch.map((c) => c.name).sort()).toEqual(['Cajera', 'E2E Owner']);
  });

  itDb('entrega el mensaje, cuenta no leídos y marca "visto"', async () => {
    await send(cashier_id, seller_id, 'Hola');
    const last = await send(cashier_id, seller_id, '¿Hay café?');

    expect(await service.unreadCount(branch_id, seller_id)).toBe(2);
    expect(await service.unreadCount(main_id, cashier_id)).toBe(0);
    const [top] = await service.contacts(branch_id, seller_id);
    expect(top.last_message).toMatchObject({ preview: '¿Hay café?', from_me: false });
    expect((await service.messages(main_id, cashier_id, seller_id)).peer_last_read_id).toBe(0);

    await service.markRead(branch_id, seller_id, cashier_id, last.id);

    expect(await service.unreadCount(branch_id, seller_id)).toBe(0);
    const page = await service.messages(main_id, cashier_id, seller_id);
    expect(page.peer_last_read_id).toBe(last.id);
    expect(page.messages.map((m) => m.body)).toEqual(['Hola', '¿Hay café?']);
    expect(emit).toHaveBeenCalledWith(
      [cashier_id, seller_id],
      'team-chat:changed',
      expect.objectContaining({ reason: 'message' }),
    );
  });

  itDb('marcar leído no pasa de lo que existe en ese chat', async () => {
    const foreign = await send(owner_id, seller_id, 'privado');
    await send(owner_id, cashier_id, 'para ti');
    await service.markRead(main_id, cashier_id, owner_id, foreign.id);

    expect(await service.unreadCount(main_id, cashier_id)).toBe(1);
  });

  itDb('reintentar el mismo envío no duplica', async () => {
    const first = await send(owner_id, cashier_id, 'una vez', 'retry-key-0001');
    const second = await send(owner_id, cashier_id, 'una vez', 'retry-key-0001');

    expect(second.id).toBe(first.id);
    await expect(send(owner_id, seller_id, 'x', 'retry-key-0001')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  itDb('nadie lee la conversación de otros dos', async () => {
    await send(cashier_id, seller_id, 'entre nosotros');

    const asOwner = await service.messages(main_id, owner_id, seller_id);

    expect(asOwner.messages.map((m) => m.body)).not.toContain('entre nosotros');
  });

  itDb('aísla negocios: ni se escribe ni se lee hacia fuera', async () => {
    await expect(send(cashier_id, outsider_id, 'x')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.contacts(main_id, outsider_id)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.messages(other_id, outsider_id, cashier_id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(send(cashier_id, cashier_id, 'a mí')).rejects.toBeInstanceOf(NotFoundException);
  });

  itDb('pagina el historial hacia atrás', async () => {
    for (let i = 0; i < TEAM_MESSAGES_PAGE_SIZE + 3; i += 1) {
      await send(owner_id, seller_id, `n${i}`, `page-key-${String(i).padStart(4, '0')}`);
    }
    const latest = await service.messages(main_id, owner_id, seller_id);
    expect(latest.messages).toHaveLength(TEAM_MESSAGES_PAGE_SIZE);
    expect(latest.has_more).toBe(true);

    const older = await service.messages(main_id, owner_id, seller_id, latest.messages[0].id);
    expect(older.has_more).toBe(false);
    expect(older.messages.at(-1)!.id).toBeLessThan(latest.messages[0].id);
  });

  itDb('muestra en línea y desde cuándo', async () => {
    await ds!.query(`UPDATE users SET online_since = '2026-12-21T13:00:00Z' WHERE id = $1`, [
      seller_id,
    ]);
    online.add(seller_id);
    let seller = (await service.contacts(main_id, owner_id)).find((c) => c.user_id === seller_id)!;
    expect(seller).toMatchObject({ is_online: true, presence_since: '2026-12-21T13:00:00.000Z' });

    online.delete(seller_id);
    await ds!.query(`UPDATE users SET last_seen_at = '2026-12-21T17:30:00Z' WHERE id = $1`, [
      seller_id,
    ]);
    seller = (await service.contacts(main_id, owner_id)).find((c) => c.user_id === seller_id)!;
    expect(seller).toMatchObject({ is_online: false, presence_since: '2026-12-21T17:30:00.000Z' });

    const never = (await service.contacts(main_id, owner_id)).find(
      (c) => c.user_id === cashier_id,
    )!;
    expect(never).toMatchObject({ is_online: false, presence_since: null });
  });

  const attach = (from: number, to: number, key: string, body = '') =>
    service.send(
      main_id,
      from,
      to,
      { body, client_message_id: key },
      { originalname: 'factura.pdf', buffer: PDF },
    );
  const lastFrom = async (viewer: number, peer: number) =>
    (await service.messages(main_id, viewer, peer)).messages.at(-1)!;

  itDb('guarda el adjunto en chats-media y lo entrega con enlace firmado', async () => {
    const sent = await attach(owner_id, seller_id, 'file-key-0001');

    expect(sent.body).toBe('');
    expect(sent.attachment).toMatchObject({ name: 'factura.pdf', mime: 'application/pdf' });
    expect(sent.attachment!.url).toMatch(new RegExp(`^/team-chat/files/${sent.id}\\?e=`));
    const stored = [...bucket.keys()];
    expect(stored).toHaveLength(1);
    expect(stored[0].startsWith(`chats-media/${main_id}/`)).toBe(true);

    const contact = (await service.contacts(branch_id, seller_id)).find(
      (c) => c.user_id === owner_id,
    )!;
    expect(contact.last_message!.preview).toBe('Archivo: factura.pdf');

    // Reintentar no deja una segunda copia en el bucket.
    expect((await attach(owner_id, seller_id, 'file-key-0001')).id).toBe(sent.id);
    expect(bucket.size).toBe(1);
  });

  itDb('rechaza el mensaje vacío y los archivos no permitidos', async () => {
    await expect(send(owner_id, seller_id, '')).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.send(
        main_id,
        owner_id,
        seller_id,
        { client_message_id: 'file-key-0002' },
        { originalname: 'video.mp4', buffer: Buffer.from('....ftypisom video de prueba') },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  itDb('pasa de enviado a recibido y a leído', async () => {
    const sent = await send(seller_id, owner_id, 'para los checks');
    let page = await service.messages(branch_id, seller_id, owner_id);
    expect(page.peer_last_delivered_id).toBeLessThan(sent.id);

    await service.contacts(main_id, owner_id);
    page = await service.messages(branch_id, seller_id, owner_id);
    expect(page.peer_last_delivered_id).toBe(sent.id);
    expect(page.peer_last_read_id).toBeLessThan(sent.id);
    expect(emit).toHaveBeenCalledWith([seller_id], 'team-chat:changed', {
      from_user_id: owner_id,
      reason: 'receipt',
    });

    await service.markRead(main_id, owner_id, seller_id, sent.id);
    page = await service.messages(branch_id, seller_id, owner_id);
    expect(page.peer_last_read_id).toBe(sent.id);
  });

  itDb('eliminar oculta el contenido pero conserva la fila y el archivo', async () => {
    const sent = await attach(owner_id, seller_id, 'file-key-0003', 'con nota');
    const unreadBefore = await service.unreadCount(branch_id, seller_id);

    await service.remove(main_id, owner_id, seller_id, sent.id);

    const view = await lastFrom(seller_id, owner_id);
    expect(view).toMatchObject({ id: sent.id, deleted: true, body: '', attachment: null });
    expect(await service.unreadCount(branch_id, seller_id)).toBe(unreadBefore - 1);
    const contact = (await service.contacts(branch_id, seller_id)).find(
      (c) => c.user_id === owner_id,
    )!;
    expect(contact.last_message!.preview).toBe('Mensaje eliminado por el usuario');
    const [row] = await ds!.query(
      'SELECT body, attachment_path, deleted_at FROM team_messages WHERE id = $1',
      [sent.id],
    );
    expect(row.body).toBe('con nota');
    expect(row.deleted_at).not.toBeNull();
    expect(bucket.has(row.attachment_path)).toBe(true);
  });

  itDb('eliminar una IMAGEN la borra también del bucket', async () => {
    const sent = await service.send(
      main_id,
      owner_id,
      seller_id,
      { client_message_id: 'img-key-0001' },
      {
        originalname: 'foto.png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
      },
    );
    const [{ attachment_path }] = await ds!.query(
      'SELECT attachment_path FROM team_messages WHERE id = $1',
      [sent.id],
    );
    expect(bucket.has(attachment_path)).toBe(true);

    await expect(service.remove(branch_id, seller_id, owner_id, sent.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(bucket.has(attachment_path)).toBe(true);

    await service.remove(main_id, owner_id, seller_id, sent.id);
    expect(bucket.has(attachment_path)).toBe(false);
    expect((await lastFrom(seller_id, owner_id)).deleted).toBe(true);
  });

  itDb('el aviso de borrado lleva el id del mensaje', async () => {
    const message = await send(owner_id, seller_id, 'para borrar');
    emit.mockClear();
    await service.remove(main_id, owner_id, seller_id, message.id);
    expect(emit).toHaveBeenCalledWith(
      [owner_id, seller_id],
      'team-chat:changed',
      expect.objectContaining({ reason: 'deleted', message_id: message.id }),
    );
  });

  itDb('solo quien escribió puede eliminar su mensaje', async () => {
    const sent = await send(owner_id, seller_id, 'no lo borres');

    await expect(service.remove(branch_id, seller_id, owner_id, sent.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.remove(main_id, owner_id, cashier_id, sent.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect((await lastFrom(seller_id, owner_id)).deleted).toBe(false);
  });

  itDb('el aviso de 90 días se acepta una vez por persona', async () => {
    expect(await service.noticeAccepted(owner_id)).toBe(false);
    await service.acceptNotice(owner_id);
    expect(await service.noticeAccepted(owner_id)).toBe(true);
    expect(await service.noticeAccepted(seller_id)).toBe(false);
  });

  itDb('a los 90 días desaparece del chat, de la base y del bucket', async () => {
    const old = await attach(owner_id, seller_id, 'file-key-0004');
    const recent = await send(seller_id, owner_id, 'sigo vigente');
    const [{ attachment_path }] = await ds!.query(
      'SELECT attachment_path FROM team_messages WHERE id = $1',
      [old.id],
    );
    await ds!.query(
      `UPDATE team_messages SET created_at = now() - interval '91 days' WHERE id = $1`,
      [old.id],
    );
    const page = await service.messages(main_id, owner_id, seller_id);
    expect(page.messages.map((m) => m.id)).not.toContain(old.id);

    const purge = new TeamChatPurge(ds!, storage as unknown as ProductImageStorageService);
    storage.remove.mockResolvedValueOnce(false);
    await purge.execute();
    // El bucket falló: la fila se conserva para reintentar.
    expect(await ds!.query('SELECT 1 FROM team_messages WHERE id = $1', [old.id])).toHaveLength(1);

    await purge.execute();
    expect(await ds!.query('SELECT 1 FROM team_messages WHERE id = $1', [old.id])).toHaveLength(0);
    expect(bucket.has(attachment_path)).toBe(false);
    expect((await lastFrom(owner_id, seller_id)).id).toBe(recent.id);
  });

  describe('notificación push al destinatario', () => {
    itDb('avisa solo a quien recibe, con el nombre de quien escribe', async () => {
      notifyTeamMessage.mockClear();
      await send(cashier_id, seller_id, 'llegó el café', 'push-uno-000001');
      expect(notifyTeamMessage.mock.calls).toEqual([
        [
          {
            recipient_user_id: seller_id,
            sender_user_id: cashier_id,
            sender_name: 'Cajera',
            preview: 'llegó el café',
            thread_root_id: null,
          },
        ],
      ]);
    });

    itDb('un reintento de lo mismo no vuelve a sonar', async () => {
      await send(cashier_id, seller_id, 'una vez', 'push-dos-000001');
      notifyTeamMessage.mockClear();
      await send(cashier_id, seller_id, 'una vez', 'push-dos-000001');
      expect(notifyTeamMessage).not.toHaveBeenCalled();
    });

    itDb('una respuesta lleva su hilo', async () => {
      const root = await send(cashier_id, seller_id, 'pregunta', 'push-raiz-00001');
      notifyTeamMessage.mockClear();
      await service.send(main_id, seller_id, cashier_id, {
        body: 'respuesta',
        client_message_id: 'push-resp-00001',
        thread_root_id: root.id,
      });
      expect(notifyTeamMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          recipient_user_id: cashier_id,
          preview: 'En hilo: respuesta',
          thread_root_id: root.id,
        }),
      );
    });

    itDb('un envío rechazado no avisa', async () => {
      notifyTeamMessage.mockClear();
      await expect(send(cashier_id, outsider_id, 'hola')).rejects.toThrow();
      await expect(send(cashier_id, seller_id, '')).rejects.toThrow(BadRequestException);
      expect(notifyTeamMessage).not.toHaveBeenCalled();
    });
  });

  itDb('quitar el acceso lo saca del chat al instante', async () => {
    await ds!.query(`UPDATE employees SET login_enabled = false WHERE id = $1`, [
      cashier_employee_id,
    ]);

    await expect(service.contacts(main_id, cashier_id)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(send(owner_id, cashier_id, 'x')).rejects.toBeInstanceOf(NotFoundException);
  });

  describe('archivos y búsqueda', () => {
    // La prueba anterior le quitó el acceso a la cajera: aquí es la tercera persona.
    beforeAll(async () => {
      await ds?.query(`UPDATE employees SET login_enabled = true WHERE id = $1`, [
        cashier_employee_id,
      ]);
    });

    const attach = (from: number, to: number, name: string, body = '') =>
      service.send(
        main_id,
        from,
        to,
        { body, client_message_id: `fs-${Math.random().toString(36).slice(2, 14)}` },
        { originalname: name, buffer: PDF },
      );
    const names = (page: { files: { attachment: { name: string } | null }[] }) =>
      page.files.map((file) => file.attachment?.name);

    itDb('lista solo adjuntos vigentes de ese chat, del más nuevo al más viejo', async () => {
      await ds!.query('DELETE FROM team_messages WHERE company_id = $1', [main_id]);
      await send(owner_id, seller_id, 'texto sin adjunto');
      await attach(owner_id, seller_id, 'primero.pdf');
      await attach(seller_id, owner_id, 'segundo.pdf');
      const gone = await attach(owner_id, seller_id, 'eliminado.pdf');
      await service.remove(main_id, owner_id, seller_id, gone.id);
      const old = await attach(owner_id, seller_id, 'vencido.pdf');
      await ds!.query(
        `UPDATE team_messages SET created_at = now() - interval '91 days' WHERE id = $1`,
        [old.id],
      );

      const page = await service.sharedFiles(main_id, owner_id, seller_id);
      expect(names(page)).toEqual(['segundo.pdf', 'primero.pdf']);
      expect(page.has_more).toBe(false);
      expect(page.files[0].attachment!.url).toMatch(/^\/team-chat\/files\//);

      const older = await service.sharedFiles(main_id, owner_id, seller_id, page.files[0].id);
      expect(names(older)).toEqual(['primero.pdf']);
    });

    itDb('busca sin tildes ni mayúsculas, en texto y nombre de archivo', async () => {
      await ds!.query('DELETE FROM team_messages WHERE company_id = $1', [main_id]);
      await send(owner_id, seller_id, '¿Queda CAFÉ molido?');
      await attach(seller_id, owner_id, 'inventario-café.pdf');
      await send(owner_id, seller_id, 'descuento del 50%');
      const gone = await send(owner_id, seller_id, 'cafe borrado');
      await service.remove(main_id, owner_id, seller_id, gone.id);

      const found = await service.search(main_id, owner_id, seller_id, 'cafe');
      expect(found.messages.map((m) => m.body || m.attachment?.name)).toEqual([
        'inventario-café.pdf',
        '¿Queda CAFÉ molido?',
      ]);
      // Los comodines de SQL son texto normal.
      expect((await service.search(main_id, owner_id, seller_id, '0%')).messages).toHaveLength(1);
      expect((await service.search(main_id, owner_id, seller_id, '%%')).messages).toEqual([]);
      expect((await service.search(main_id, owner_id, seller_id, 'c_fe')).messages).toEqual([]);
    });

    itDb('no expone los archivos ni textos de la conversación de otros dos', async () => {
      await ds!.query('DELETE FROM team_messages WHERE company_id = $1', [main_id]);
      await attach(owner_id, seller_id, 'privado.pdf', 'secreto');

      expect((await service.sharedFiles(main_id, cashier_id, seller_id)).files).toEqual([]);
      expect((await service.search(main_id, cashier_id, seller_id, 'secreto')).messages).toEqual(
        [],
      );
    });

    itDb('rechaza a quien no es del equipo', async () => {
      await expect(service.sharedFiles(main_id, outsider_id, seller_id)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(service.search(main_id, outsider_id, seller_id, 'ca')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(service.sharedFiles(main_id, owner_id, outsider_id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(service.search(main_id, owner_id, owner_id, 'ca')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('compartir facturas', () => {
    let sale_id = 0;
    let credit_sale_id = 0;
    let purchase_id = 0;
    const ALL = ['canViewAllSales', 'canAccessPurchase', 'canAccessCreditsReport'];

    const actor = (user_id: number, type: 'owner' | 'employee' = 'employee'): AuthUser => ({
      user_id,
      type,
      account: 'employee' as AuthUser['account'],
      name: 'x',
      lastname: 'x',
      scope: 'app' as AuthUser['scope'],
      company_id: main_id,
    });

    const insertSale = async (
      ticket_type: 'SALE' | 'ORDER',
      number: string,
      customer: string,
      total: number,
      created_by_id: number,
    ): Promise<number> => {
      const [row] = await ds!.query(
        `INSERT INTO sale_invoices (company_id, ticket_type, ticket_number, sale_number,
           customer_name, subtotal, total, cost, profit, margin, created_by_id)
         VALUES ($1, $2, $3, $4, $5, $6, $6, 400, 600, 60, $7) RETURNING id`,
        [
          main_id,
          ticket_type,
          number,
          ticket_type === 'SALE' ? number : null,
          customer,
          total,
          created_by_id,
        ],
      );
      return Number(row.id);
    };

    const share = (
      from: number,
      to: number,
      kind: 'SALE' | 'ORDER' | 'CREDIT' | 'PURCHASE',
      id: number,
      key = `share-${kind}-${id}-${from}-${to}`,
    ) =>
      service.send(
        main_id,
        from,
        to,
        { client_message_id: key, document: { kind, id } },
        undefined,
        actor(from, from === owner_id ? 'owner' : 'employee'),
      );

    beforeAll(async () => {
      if (!ds) {
        return;
      }
      await ds.query(`UPDATE employees SET login_enabled = true WHERE id = $1`, [
        cashier_employee_id,
      ]);
      sale_id = await insertSale('SALE', 'VTA-1', 'Peña Gómez', 1000, cashier_id);
      await insertSale('ORDER', 'PED-1', 'Ana', 500, owner_id);
      credit_sale_id = await insertSale('SALE', 'VTA-2', 'Carlos', 1000, owner_id);
      const [customer] = await ds.query(
        `INSERT INTO customers (company_id, name) VALUES ($1, 'Carlos') RETURNING id`,
        [main_id],
      );
      await ds.query(
        `INSERT INTO sale_credits (company_id, sale_invoice_id, customer_id, total_amount,
           paid_amount, balance, status)
         VALUES ($1, $2, $3, 1000, 250, 750, 'PARTIALLY_PAID')`,
        [main_id, credit_sale_id, customer.id],
      );
      const [supplier] = await ds.query(
        `INSERT INTO suppliers (company_id, legal_name) VALUES ($1, 'Distribuidora') RETURNING id`,
        [main_id],
      );
      const [purchase] = await ds.query(
        `INSERT INTO purchases (company_id, purchase_number, supplier_id, supplier_name, total)
         VALUES ($1, 'FAC-1', $2, 'Distribuidora', 9000) RETURNING id`,
        [main_id, supplier.id],
      );
      purchase_id = Number(purchase.id);
    });

    beforeEach(() => {
      permissions = ALL;
    });

    const numbers = async (
      user: number,
      kind: 'SALE' | 'ORDER' | 'CREDIT' | 'PURCHASE',
      search?: string,
    ): Promise<string[]> =>
      (await documents.list(actor(user), main_id, kind, { search })).documents.map((d) => d.number);

    itDb('lista cada tipo con lo suyo', async () => {
      expect(await numbers(cashier_id, 'SALE')).toEqual(['VTA-2', 'VTA-1']);
      expect(await numbers(cashier_id, 'ORDER')).toEqual(['PED-1']);
      expect(await numbers(cashier_id, 'PURCHASE')).toEqual(['FAC-1']);
      const credits = await documents.list(actor(cashier_id), main_id, 'CREDIT');
      expect(credits.documents).toEqual([
        expect.objectContaining({ number: 'VTA-2', total: 1000, balance: 750 }),
      ]);
      expect(credits.has_more).toBe(false);
    });

    itDb('busca por cliente o número sin importar tildes', async () => {
      expect(await numbers(cashier_id, 'SALE', 'pena')).toEqual(['VTA-1']);
      expect(await numbers(cashier_id, 'SALE', 'vta-2')).toEqual(['VTA-2']);
      expect(await numbers(cashier_id, 'SALE', "' OR 1=1 --")).toEqual([]);
    });

    itDb('sin permisos: solo mis ventas y ninguna compra', async () => {
      permissions = [];
      expect(await numbers(cashier_id, 'SALE')).toEqual(['VTA-1']);
      expect(await numbers(cashier_id, 'ORDER')).toEqual([]);
      expect(await numbers(cashier_id, 'CREDIT')).toEqual([]);
      await expect(documents.list(actor(cashier_id), main_id, 'PURCHASE')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(share(cashier_id, seller_id, 'SALE', credit_sale_id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    itDb('no comparte lo de otro negocio ni un tipo que no corresponde', async () => {
      await expect(share(owner_id, seller_id, 'ORDER', sale_id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(
        documents.list(actor(outsider_id, 'owner'), other_id, 'SALE'),
      ).resolves.toMatchObject({ documents: [] });
    });

    itDb('envía la tarjeta con datos del servidor, una sola vez, y se puede buscar', async () => {
      const first = await share(cashier_id, seller_id, 'SALE', sale_id);
      const again = await share(cashier_id, seller_id, 'SALE', sale_id);

      expect(again.id).toBe(first.id);
      expect(first.document).toMatchObject({
        kind: 'SALE',
        id: sale_id,
        number: 'VTA-1',
        party_name: 'Peña Gómez',
        total: 1000,
      });
      expect(first.document).not.toHaveProperty('company_id');
      const [top] = await service.contacts(branch_id, seller_id);
      expect(top.last_message!.preview).toBe('Venta VTA-1 · Peña Gómez');
      const found = await service.search(main_id, cashier_id, seller_id, 'pena gomez');
      expect(found.messages.map((m) => m.id)).toContain(first.id);
    });

    itDb('abre la factura quien está en el chat, sin costos si no tiene ese permiso', async () => {
      const message = await share(cashier_id, seller_id, 'SALE', sale_id, 'share-open-0001');

      const detail = await viewer.open(actor(seller_id), branch_id, message.id);
      expect(detail.sale).toMatchObject({ total: 1000, cost: 0, profit: 0, margin: 0 });
      const own = await viewer.open(
        actor(owner_id, 'owner'),
        main_id,
        (await share(cashier_id, owner_id, 'SALE', sale_id, 'share-open-0002')).id,
      );
      expect(own.sale).toMatchObject({ cost: 400, profit: 600 });

      const purchase = await share(cashier_id, seller_id, 'PURCHASE', purchase_id);
      const opened = await viewer.open(actor(seller_id), branch_id, purchase.id);
      expect(opened.purchase!.purchase_number).toBe('FAC-1');
    });

    itDb('un tercero, o un mensaje borrado, no abre nada', async () => {
      const message = await share(cashier_id, seller_id, 'SALE', sale_id, 'share-open-0003');

      await expect(
        viewer.open(actor(owner_id, 'owner'), main_id, message.id),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        viewer.open(actor(outsider_id, 'owner'), other_id, message.id),
      ).rejects.toBeInstanceOf(NotFoundException);

      await service.remove(main_id, cashier_id, seller_id, message.id);
      await expect(viewer.open(actor(seller_id), branch_id, message.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      const page = await service.messages(main_id, cashier_id, seller_id);
      expect(page.messages.find((m) => m.id === message.id)!.document).toBeNull();
    });

    itDb('no mezcla factura con archivo', async () => {
      await expect(
        service.send(
          main_id,
          owner_id,
          seller_id,
          { client_message_id: 'share-mixed-01', document: { kind: 'SALE', id: sale_id } },
          { originalname: 'a.pdf', buffer: PDF },
          actor(owner_id, 'owner'),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('hilos', () => {
    const reply = (
      from: number,
      to: number,
      root: number,
      body: string,
      key = `t-${Math.random()}`.replace('.', '-').slice(0, 40),
    ) => service.send(main_id, from, to, { body, client_message_id: key, thread_root_id: root });

    const thread = (me: number, peer: number, root: number) =>
      service.thread(main_id, me, peer, root);
    const summaryOf = async (me: number, peer: number, root: number) =>
      (await service.messages(main_id, me, peer)).messages.find((m) => m.id === root)!.thread;
    const unread = () => service.unreadCount(branch_id, seller_id);

    itDb('la respuesta queda en el hilo y no en la conversación', async () => {
      const root = await send(cashier_id, seller_id, 'raíz');
      const answer = await reply(seller_id, cashier_id, root.id, 'respuesta');

      expect(answer.thread_root_id).toBe(root.id);
      const page = await service.messages(main_id, cashier_id, seller_id);
      expect(page.messages.map((m) => m.id)).not.toContain(answer.id);
      expect(await summaryOf(cashier_id, seller_id, root.id)).toMatchObject({
        reply_count: 1,
        unread_count: 1,
      });
      const open = await thread(cashier_id, seller_id, root.id);
      expect(open.root.body).toBe('raíz');
      expect(open.replies.map((m) => m.body)).toEqual(['respuesta']);
    });

    itDb('la lista de chats muestra la respuesta como "En hilo"', async () => {
      const root = await send(cashier_id, seller_id, 'pregunta');
      await reply(cashier_id, seller_id, root.id, 'detalle');

      const contact = (await service.contacts(branch_id, seller_id)).find(
        (c) => c.user_id === cashier_id,
      )!;
      expect(contact.last_message?.preview).toBe('En hilo: detalle');
    });

    itDb('leer la conversación NO da por leído el hilo', async () => {
      const root = await send(cashier_id, seller_id, 'raíz');
      await service.markRead(branch_id, seller_id, cashier_id, root.id);
      const before = await unread();
      const answer = await reply(cashier_id, seller_id, root.id, 'sin abrir');
      const later = await send(cashier_id, seller_id, 'en la conversación');

      await service.markRead(branch_id, seller_id, cashier_id, later.id);
      expect(await unread()).toBe(before + 1);
      expect((await thread(cashier_id, seller_id, root.id)).peer_last_read_id).toBe(0);

      await service.markThreadRead(branch_id, seller_id, cashier_id, root.id, answer.id);
      expect(await unread()).toBe(before);
      expect(await summaryOf(seller_id, cashier_id, root.id)).toMatchObject({ unread_count: 0 });
      expect((await thread(cashier_id, seller_id, root.id)).peer_last_read_id).toBe(answer.id);
    });

    itDb('avisa qué hilos tienen respuestas sin leer, el más reciente primero', async () => {
      const older = await send(cashier_id, seller_id, 'hilo uno');
      const newer = await send(cashier_id, seller_id, 'hilo dos');
      await reply(cashier_id, seller_id, newer.id, 'b');
      const last = await reply(cashier_id, seller_id, older.id, 'a');
      const ids = async () =>
        (await service.messages(branch_id, seller_id, cashier_id)).unread_thread_ids;

      expect((await ids()).slice(0, 2)).toEqual([older.id, newer.id]);
      // Lo propio nunca cuenta como sin leer.
      expect(
        (await service.messages(main_id, cashier_id, seller_id)).unread_thread_ids,
      ).not.toContain(older.id);

      await service.markThreadRead(branch_id, seller_id, cashier_id, older.id, last.id);
      expect(await ids()).not.toContain(older.id);
      expect(await ids()).toContain(newer.id);
    });

    itDb('responder en un hilo no da por leída la conversación', async () => {
      const root = await send(cashier_id, seller_id, 'raíz');
      await send(cashier_id, seller_id, 'pendiente');
      const before = await unread();

      await reply(seller_id, cashier_id, root.id, 'contesto en el hilo');

      expect(await unread()).toBe(before);
    });

    itDb('marcar leído un hilo no pasa de sus propias respuestas', async () => {
      const root = await send(cashier_id, seller_id, 'raíz');
      const answer = await reply(cashier_id, seller_id, root.id, 'una');
      const outside = await send(cashier_id, seller_id, 'fuera');

      await service.markThreadRead(branch_id, seller_id, cashier_id, root.id, outside.id);

      expect((await thread(cashier_id, seller_id, root.id)).peer_last_read_id).toBe(answer.id);
    });

    itDb('reintentar una respuesta no la duplica', async () => {
      const root = await send(cashier_id, seller_id, 'raíz');
      const first = await reply(cashier_id, seller_id, root.id, 'una', 'retry-thread-0001');
      const again = await reply(cashier_id, seller_id, root.id, 'una', 'retry-thread-0001');

      expect(again.id).toBe(first.id);
      expect((await thread(cashier_id, seller_id, root.id)).replies).toHaveLength(1);
    });

    itDb('no hay hilos dentro de hilos, ni sobre mensajes de otro chat', async () => {
      const root = await send(cashier_id, seller_id, 'raíz');
      const answer = await reply(cashier_id, seller_id, root.id, 'una');
      const foreign = await send(owner_id, seller_id, 'privado');

      for (const target of [answer.id, foreign.id, 999999999]) {
        await expect(reply(cashier_id, seller_id, target, 'x')).rejects.toBeInstanceOf(
          NotFoundException,
        );
        await expect(thread(cashier_id, seller_id, target)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        await expect(
          service.markThreadRead(main_id, cashier_id, seller_id, target, answer.id),
        ).rejects.toBeInstanceOf(NotFoundException);
      }
    });

    itDb('un tercero no puede leer el hilo de otros', async () => {
      const root = await send(cashier_id, seller_id, 'raíz');

      await expect(thread(owner_id, seller_id, root.id)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.thread(main_id, outsider_id, seller_id, root.id)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    itDb('en un mensaje eliminado no se abre hilo, pero uno ya abierto sigue', async () => {
      const lonely = await send(cashier_id, seller_id, 'sin respuestas');
      await service.remove(main_id, cashier_id, seller_id, lonely.id);
      await expect(reply(seller_id, cashier_id, lonely.id, 'x')).rejects.toBeInstanceOf(
        BadRequestException,
      );

      const root = await send(cashier_id, seller_id, 'con respuestas');
      await reply(seller_id, cashier_id, root.id, 'antes');
      await service.remove(main_id, cashier_id, seller_id, root.id);
      await reply(seller_id, cashier_id, root.id, 'después');

      const open = await thread(cashier_id, seller_id, root.id);
      expect(open.root).toMatchObject({ deleted: true, body: '' });
      expect(open.replies.map((m) => m.body)).toEqual(['antes', 'después']);
    });

    itDb('una respuesta eliminada no cuenta', async () => {
      const root = await send(cashier_id, seller_id, 'raíz');
      const before = await unread();
      const answer = await reply(cashier_id, seller_id, root.id, 'me arrepiento');

      await service.remove(main_id, cashier_id, seller_id, answer.id);

      expect(await summaryOf(cashier_id, seller_id, root.id)).toBeNull();
      // `before` ya incluía la raíz: la respuesta borrada no suma.
      expect(await unread()).toBe(before);
    });

    itDb('la búsqueda encuentra respuestas y dice de qué hilo son', async () => {
      const root = await send(cashier_id, seller_id, 'raíz');
      await reply(cashier_id, seller_id, root.id, 'aguja-en-hilo');

      const found = await service.search(main_id, cashier_id, seller_id, 'aguja-en-hilo');
      expect(found.messages.map((m) => m.thread_root_id)).toEqual([root.id]);
    });

    itDb('el hilo vence con su mensaje original y la limpieza lo borra entero', async () => {
      const root = await send(cashier_id, seller_id, 'vieja');
      const answer = await reply(cashier_id, seller_id, root.id, 'reciente-vencida');
      await ds!.query(
        `UPDATE team_messages SET created_at = now() - interval '91 days' WHERE id = $1`,
        [root.id],
      );

      const found = await service.search(main_id, cashier_id, seller_id, 'reciente-vencida');
      expect(found.messages).toEqual([]);
      await expect(thread(cashier_id, seller_id, root.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );

      await new TeamChatPurge(ds!, storage as unknown as ProductImageStorageService).execute();

      const left = await ds!.query(`SELECT id FROM team_messages WHERE id = ANY($1::bigint[])`, [
        [root.id, answer.id],
      ]);
      expect(left).toEqual([]);
      const reads = await ds!.query(`SELECT 1 FROM team_thread_reads WHERE root_message_id = $1`, [
        root.id,
      ]);
      expect(reads).toEqual([]);
    });
  });

  describe('quién ve a quién', () => {
    let admin_id = 0;
    const owner = (): AuthUser =>
      ({ user_id: owner_id, type: 'owner', company_id: main_id }) as AuthUser;
    const seen = async (company: number, user: number): Promise<string[]> =>
      (await service.contacts(company, user)).map((c) => c.name).sort();

    beforeAll(async () => {
      if (!ds) {
        return;
      }
      await ds.query(`UPDATE employees SET login_enabled = true WHERE id = $1`, [
        cashier_employee_id,
      ]);
      const [role] = await ds.query(
        `INSERT INTO roles (company_id, name, permissions) VALUES ($1, 'Jefe E2E', $2::jsonb)
         RETURNING id`,
        [branch_id, JSON.stringify(PERMISSION_KEYS)],
      );
      const admin = await insertEmployee(branch_id, 'Jefa');
      await ds.query(`UPDATE employees SET role_id = $1 WHERE id = $2`, [role.id, admin.id]);
      admin_id = (await service.contacts(main_id, owner_id)).find(
        (c) => c.name === 'Jefa',
      )!.user_id;
      await service.updateSettings(owner(), main_id, false);
    });

    itDb('apagado: el vendedor ve su sucursal y a los administradores', async () => {
      expect(await seen(main_id, cashier_id)).toEqual(['E2E Owner', 'Jefa']);
      expect(await seen(branch_id, seller_id)).toEqual(['E2E Owner', 'Jefa']);
    });

    itDb('el dueño y el administrador ven a todos', async () => {
      const everyone = ['Cajera', 'Jefa', 'Vendedor'];
      expect(await seen(main_id, owner_id)).toEqual(everyone);
      expect(await seen(branch_id, admin_id)).toEqual(['Cajera', 'E2E Owner', 'Vendedor']);
    });

    itDb('a quien no se ve no se le escribe ni se le lee, y no cuenta', async () => {
      await expect(send(cashier_id, seller_id, 'hola')).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.messages(main_id, cashier_id, seller_id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      const hidden = await service.contacts(branch_id, seller_id);
      expect(await service.unreadCount(branch_id, seller_id)).toBe(
        hidden.reduce((total, c) => total + c.unread_count, 0),
      );
      expect(hidden.map((c) => c.user_id)).not.toContain(cashier_id);
    });

    itDb('encendido por el dueño: los empleados ven otras sucursales', async () => {
      await expect(service.updateSettings(owner(), main_id, true)).resolves.toEqual({
        cross_branch_enabled: true,
        can_edit: true,
      });
      expect(await seen(main_id, cashier_id)).toEqual(['E2E Owner', 'Jefa', 'Vendedor']);
      expect(emit).toHaveBeenCalledWith(
        expect.arrayContaining([cashier_id, seller_id]),
        'team-chat:changed',
        expect.objectContaining({ reason: 'settings' }),
      );
    });

    itDb('un empleado no puede cambiar la opción, ni siquiera el administrador', async () => {
      const employee = { user_id: admin_id, type: 'employee' } as AuthUser;
      await expect(service.updateSettings(employee, branch_id, false)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(service.settings(employee, branch_id)).resolves.toEqual({
        cross_branch_enabled: true,
        can_edit: false,
      });
    });
  });
});
