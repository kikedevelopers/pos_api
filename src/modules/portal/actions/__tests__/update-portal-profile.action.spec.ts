import { BadRequestException, NotFoundException } from '@nestjs/common';
import * as argon2 from 'argon2';

import { UpdatePortalProfileAction } from '../update-portal-profile.action';

jest.mock('argon2', () => ({ verify: jest.fn() }));

const verify = argon2.verify as jest.Mock;

function build(user: object | null = { email: 'ana@x.co', password: 'HASH' }) {
  const users = {
    findById: jest.fn().mockResolvedValue(user),
    updateMe: jest.fn().mockResolvedValue(undefined),
  };
  return { action: new UpdatePortalProfileAction(users as never), users };
}

beforeEach(() => {
  verify.mockReset();
});

describe('UpdatePortalProfileAction', () => {
  it('cambia el nombre sin pedir contraseña (mismo correo)', async () => {
    const { action, users } = build();

    await action.execute(7, { name: 'Ana', email: ' ANA@x.co ' });

    expect(users.updateMe).toHaveBeenCalledWith(7, { name: 'Ana', email: ' ANA@x.co ' });
    expect(verify).not.toHaveBeenCalled();
  });

  it('cambiar el correo sin contraseña → 400 y no guarda nada', async () => {
    const { action, users } = build();

    await expect(action.execute(7, { email: 'otro@x.co' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(users.updateMe).not.toHaveBeenCalled();
  });

  it('cambiar el correo con contraseña errada → 400', async () => {
    verify.mockResolvedValue(false);
    const { action, users } = build();

    await expect(
      action.execute(7, { email: 'otro@x.co', current_password: 'mala' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(users.updateMe).not.toHaveBeenCalled();
  });

  it('con la contraseña correcta guarda, sin mandar la contraseña a la base', async () => {
    verify.mockResolvedValue(true);
    const { action, users } = build();

    await action.execute(7, { email: 'otro@x.co', current_password: 'buena' });

    expect(verify).toHaveBeenCalledWith('HASH', 'buena');
    expect(users.updateMe).toHaveBeenCalledWith(7, { email: 'otro@x.co' });
  });

  it('usuario inexistente → 404', async () => {
    const { action } = build(null);

    await expect(action.execute(7, { name: 'Ana' })).rejects.toBeInstanceOf(NotFoundException);
  });
});
