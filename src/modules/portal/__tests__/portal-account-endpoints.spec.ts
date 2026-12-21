import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { UpdatePortalBusinessDto } from '../dto/portal-profile.dto';
import { PortalController } from '../portal.controller';

function build() {
  const updateProfile = { execute: jest.fn() };
  const updateCompany = { execute: jest.fn() };
  const users = { changePassword: jest.fn() };
  const controller = new PortalController(
    {} as never,
    {} as never,
    {} as never,
    updateProfile as never,
    updateCompany as never,
    users as never,
    {} as never,
  );
  return { controller, updateProfile, updateCompany, users };
}

const user = { user_id: 7 } as never;
const passwords = { current_password: 'a', new_password: 'b', confirm_password: 'b' };
const invalid = async (body: object) =>
  (
    await validate(plainToInstance(UpdatePortalBusinessDto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    })
  ).map((error) => error.property);

describe('endpoints de cuenta del portal', () => {
  it('el perfil se edita sobre el usuario del token', async () => {
    const { controller, updateProfile } = build();
    await controller.updateProfile(user, { name: 'Ana' });
    expect(updateProfile.execute).toHaveBeenCalledWith(7, { name: 'Ana' });
  });

  it('el negocio se edita sobre la company del token', async () => {
    const { controller, updateCompany } = build();
    await controller.updateBusiness(42, { name: 'Tienda' });
    expect(updateCompany.execute).toHaveBeenCalledWith(42, { name: 'Tienda' });
  });

  it('cambia la contraseña con la misma action de la app', async () => {
    const { controller, users } = build();
    await expect(controller.changePassword(user, passwords)).resolves.toEqual({ updated: true });
    expect(users.changePassword).toHaveBeenCalledWith(7, passwords);
  });

  it('contraseña actual errada responde 400, no 401 (no cierra la sesión)', async () => {
    const { controller, users } = build();
    users.changePassword.mockRejectedValue(
      new UnauthorizedException('La contraseña actual es incorrecta'),
    );
    await expect(controller.changePassword(user, passwords)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('otros errores pasan tal cual', async () => {
    const { controller, users } = build();
    users.changePassword.mockRejectedValue(new Error('boom'));
    await expect(controller.changePassword(user, passwords)).rejects.toThrow('boom');
  });

  it('la web no puede tocar campos de operación ni el saldo', async () => {
    await expect(invalid({ break_even_amount: 1 })).resolves.toEqual(['break_even_amount']);
    await expect(invalid({ balance: 1 })).resolves.toEqual(['balance']);
  });

  it('valida correo y nombre del negocio', async () => {
    await expect(invalid({ email: 'x', name: '' })).resolves.toEqual(['name', 'email']);
    await expect(invalid({ name: 'Tienda', email: '' })).resolves.toEqual([]);
  });
});
