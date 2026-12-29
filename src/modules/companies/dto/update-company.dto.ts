import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { BusinessHoursDto } from './business-hours.dto';

/**
 * Payload de `PUT /companies/:companyId`. Espeja `CompanyUpdateBody` de
 * PlacePos (`companies.routes.ts`).
 *
 * Todos los campos son opcionales para soportar updates parciales. Cuando
 * `name` se envía, no puede ser vacío (PlacePos lo trimea y rechaza con 400).
 *
 * NO permite tocar `balance` (lo mueve solo FinancialMovement) ni `id`,
 * `company_id` (no existe; este recurso es la company), `created_at`,
 * `updated_at` (gestionados por TypeORM).
 */
export class UpdateCompanyDto {
  @ApiPropertyOptional({ example: 'Mi Negocio C.A.' })
  @IsOptional()
  @IsString({ message: 'name debe ser un texto' })
  @IsNotEmpty({ message: 'El nombre del negocio es obligatorio' })
  name?: string;

  @ApiPropertyOptional({ example: 'J-12345678-9', nullable: true })
  @IsOptional()
  @IsString({ message: 'document_number debe ser un texto' })
  document_number?: string;

  @ApiPropertyOptional({ example: 'Av. Principal, Edif. Plaza, Piso 1', nullable: true })
  @IsOptional()
  @IsString({ message: 'address debe ser un texto' })
  address?: string;

  /**
   * Correo de contacto del negocio. OPCIONAL: se puede guardar el resto de la
   * ficha sin él, y enviarlo vacío lo BORRA (`UpdateCompanyAction` persiste
   * `dto.email || null`).
   *
   * `@ValidateIf` y no solo `@IsOptional()`: `IsOptional` únicamente salta
   * `null`/`undefined`, así que la cadena vacía SÍ llegaba a `@IsEmail` y el
   * update entero se caía con 400 — imposible guardar dirección o teléfono
   * dejando el correo en blanco. El formulario manda `''` cuando el campo está
   * vacío, que es el caso normal, no un caso raro.
   *
   * Y `@ValidateIf` en vez del `@Transform(emptyToUndefined)` que usan otros
   * DTOs (`create-customer`, `create-branch`): ahí sirve porque son CREACIONES,
   * pero aquí `''` → `undefined` haría que el action se saltara el campo
   * (`if (dto.email !== undefined)`) y el correo NUNCA se podría borrar. Con
   * `ValidateIf`, el `''` llega intacto y el action lo persiste como `null`.
   *
   * Con un valor no vacío sí se valida el formato.
   */
  @ApiPropertyOptional({ example: 'contacto@minegocio.com', nullable: true })
  @ValidateIf((o: UpdateCompanyDto) => o.email !== undefined && o.email !== null && o.email !== '')
  @IsEmail({}, { message: 'email debe ser una dirección de correo válida' })
  email?: string;

  @ApiPropertyOptional({ example: '+58 412-1234567', nullable: true })
  @IsOptional()
  @IsString({ message: 'phone_number debe ser un texto' })
  phone_number?: string;

  @ApiPropertyOptional({ example: 1000, minimum: 0 })
  @IsOptional()
  @IsNumber({}, { message: 'break_even_amount debe ser un número mayor o igual a 0' })
  @Min(0, { message: 'break_even_amount debe ser un número mayor o igual a 0' })
  break_even_amount?: number;

  @ApiPropertyOptional({ example: 30, minimum: 1, maximum: 30 })
  @IsOptional()
  @IsInt({ message: 'break_even_period_days debe ser un entero entre 1 y 30' })
  @Min(1, { message: 'break_even_period_days debe ser un entero entre 1 y 30' })
  @Max(30, { message: 'break_even_period_days debe ser un entero entre 1 y 30' })
  break_even_period_days?: number;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Horario de atención. `is_enabled: false` o null = atiende 24/7.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => BusinessHoursDto)
  business_hours?: BusinessHoursDto | null;
}
