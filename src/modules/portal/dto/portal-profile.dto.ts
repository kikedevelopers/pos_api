import { ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

import { UpdateCompanyDto } from '@/modules/companies/dto/update-company.dto';
import { UpdateMeDto } from '@/modules/users/dto/update-me.dto';

export class UpdatePortalProfileDto extends UpdateMeDto {
  @ApiPropertyOptional({ description: 'Obligatoria solo si cambia el correo.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  current_password?: string;
}

/** Ficha del negocio editable desde la web (sin punto de equilibrio ni saldo). */
export class UpdatePortalBusinessDto extends PickType(UpdateCompanyDto, [
  'name',
  'document_number',
  'email',
  'phone_number',
  'address',
] as const) {}
