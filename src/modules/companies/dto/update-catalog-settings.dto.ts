import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';

/**
 * Payload de `PATCH /companies/catalog` — configuración del catálogo público
 * desde Configuraciones → Catálogo (placepos).
 *
 * Update parcial: solo se tocan los campos presentes.
 *   - `slug`: texto libre que el service NORMALIZA ("Esencia y Grano" →
 *     "esenciaygrano"). `null`/'' borra el slug (solo si el catálogo queda
 *     deshabilitado). El formato lo valida el service con `validateSlug`, no
 *     class-validator, para poder normalizar y devolver el slug limpio.
 *   - `catalog_enabled`: interruptor de publicación. Habilitar exige un slug.
 */
export class UpdateCatalogSettingsDto {
  @ApiPropertyOptional({ example: 'esenciaygrano', nullable: true })
  @IsOptional()
  @ValidateIf((o: UpdateCatalogSettingsDto) => o.slug !== null)
  @IsString({ message: 'slug debe ser un texto' })
  slug?: string | null;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean({ message: 'catalog_enabled debe ser verdadero o falso' })
  catalog_enabled?: boolean;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean({ message: 'catalog_group_by_category debe ser verdadero o falso' })
  catalog_group_by_category?: boolean;

  /** Mostrar el botón flotante de WhatsApp. Habilitarlo exige un número. */
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean({ message: 'catalog_whatsapp_enabled debe ser verdadero o falso' })
  catalog_whatsapp_enabled?: boolean;

  /**
   * Número de WhatsApp escrito a mano ("300 123 4567", "+57 300..."). El
   * service lo NORMALIZA a solo dígitos con indicativo. `null`/'' lo borra
   * (solo si el botón queda apagado).
   */
  @ApiPropertyOptional({ example: '3001234567', nullable: true })
  @IsOptional()
  @ValidateIf((o: UpdateCatalogSettingsDto) => o.catalog_whatsapp_number !== null)
  @IsString({ message: 'catalog_whatsapp_number debe ser un texto' })
  @MaxLength(40, { message: 'catalog_whatsapp_number es demasiado largo' })
  catalog_whatsapp_number?: string | null;
}
