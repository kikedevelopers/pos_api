import { ApiProperty } from '@nestjs/swagger';

/** Respuesta de `GET /portal/account/branches`. */
export class PortalBranchDto {
  @ApiProperty({ example: 42 })
  id!: number;

  @ApiProperty({ example: 'Bodegón Ares - Centro' })
  name!: string;

  @ApiProperty({ example: '2026-01-01T00:00:00.000Z' })
  created_at!: string;

  @ApiProperty({ example: true })
  is_main!: boolean;
}
