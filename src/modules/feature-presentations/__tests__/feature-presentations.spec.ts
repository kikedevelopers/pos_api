import { BadRequestException, type ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { DataSource } from 'typeorm';

import { RolesGuard } from '@/common/guards/roles.guard';
import type { AuthUser, UserType } from '@/common/types/jwt-payload.type';

import { FeaturePresentationsController } from '../feature-presentations.controller';
import { FeaturePresentationsService } from '../feature-presentations.service';

const build = (rows: unknown[] = []) => {
  const query = jest.fn<Promise<unknown[]>, [string, unknown[]]>();
  query.mockResolvedValue(rows);
  const service = new FeaturePresentationsService({ query } as unknown as DataSource);
  return { query, service, controller: new FeaturePresentationsController(service) };
};
const user = { user_id: 7, type: 'owner' } as AuthUser;

describe('FeaturePresentations', () => {
  it('lista las claves vistas por ese usuario', async () => {
    const { controller, query } = build([{ presentation_key: 'team-chat' }]);

    await expect(controller.listSeen(user)).resolves.toEqual({ keys: ['team-chat'] });
    expect(query.mock.calls[0][1]).toEqual([7]);
  });

  it('marca sin duplicar (ON CONFLICT DO NOTHING)', async () => {
    const { controller, query } = build();

    await expect(controller.markSeen('team-chat', user)).resolves.toEqual({ key: 'team-chat' });
    expect(query.mock.calls[0][0]).toContain('ON CONFLICT');
    expect(query.mock.calls[0][1]).toEqual([7, 'team-chat']);
  });

  it.each(['', 'Team-Chat', 'team chat', '-chat', 'a'.repeat(65), "x'; DROP TABLE users"])(
    'rechaza la clave %j sin tocar la BD',
    async (key) => {
      const { service, query } = build();

      await expect(service.markSeen(7, key)).rejects.toBeInstanceOf(BadRequestException);
      expect(query).not.toHaveBeenCalled();
    },
  );

  const canEnter = (type: UserType): boolean =>
    new RolesGuard(new Reflector()).canActivate({
      getHandler: () => (): void => undefined,
      getClass: () => FeaturePresentationsController,
      switchToHttp: () => ({ getRequest: () => ({ user: { type } }) }),
    } as unknown as ExecutionContext);

  it('deja pasar al dueño', () => {
    expect(canEnter('owner')).toBe(true);
  });

  it.each<UserType>(['employee', 'manager', 'superadmin'])('bloquea a %s', (type) => {
    expect(() => canEnter(type)).toThrow(ForbiddenException);
  });
});
