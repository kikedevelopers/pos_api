import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/**
 * Payload de `DELETE /superadmin/tenants/:companyId`.
 *
 * Confirmación de intención DENTRO del cuerpo firmado: el nombre exacto del
 * negocio. El servidor lo compara con el de la company; si no coincide no se
 * borra nada (400). Así ni un id equivocado ni una firma de otra operación
 * pueden borrar un tenant.
 */
export class DeleteTenantDto {
  @ApiProperty({ example: 'Esencia & Grano', description: 'Nombre exacto del negocio a borrar.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  confirmation_name!: string;
}
