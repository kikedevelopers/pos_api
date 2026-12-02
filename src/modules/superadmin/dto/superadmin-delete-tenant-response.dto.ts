import { ApiProperty } from '@nestjs/swagger';

/**
 * Resultado de `DELETE /superadmin/tenants/:companyId`: el tenant (y sus
 * sucursales, si era el principal) se purgó por completo de la BD.
 */
export class SuperadminDeleteTenantResponseDto {
  @ApiProperty({ example: true })
  success!: boolean;

  /** Se mantiene por compatibilidad con clientes anteriores. */
  @ApiProperty({ example: 8 })
  deletedCompanyId!: number;

  @ApiProperty({ example: [8, 12], description: 'Principal + sucursales arrastradas.' })
  deleted_company_ids!: number[];

  @ApiProperty({ example: 1532, description: 'Filas borradas en total (todas las tablas).' })
  deleted_rows!: number;
}
