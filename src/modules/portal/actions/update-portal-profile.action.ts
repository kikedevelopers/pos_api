import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as argon2 from 'argon2';

import { UsersService } from '@/modules/users/users.service';

import type { UpdatePortalProfileDto } from '../dto/portal-profile.dto';

/**
 * Perfil y contraseña desde la web: las mismas actions de la app.
 *
 * El token del portal vive en el navegador, así que cambiar el CORREO (la llave
 * para recuperar la cuenta) pide además la contraseña actual.
 */
@Injectable()
export class UpdatePortalProfileAction {
  constructor(private readonly usersService: UsersService) {}

  async execute(userId: number, dto: UpdatePortalProfileDto): Promise<void> {
    const { current_password, ...changes } = dto;
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }
    const newEmail = changes.email?.trim().toLowerCase();
    if (newEmail && newEmail !== user.email?.toLowerCase()) {
      const valid = !!current_password && (await argon2.verify(user.password, current_password));
      if (!valid) {
        throw new BadRequestException({
          message: 'Para cambiar el correo escribe tu contraseña actual.',
          payload: { code: 'CURRENT_PASSWORD_INVALID' },
        });
      }
    }
    await this.usersService.updateMe(userId, changes);
  }
}
