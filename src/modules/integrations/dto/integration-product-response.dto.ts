import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Contrato PÚBLICO de la API de integraciones (v1). Es una LISTA BLANCA: solo
 * sale lo que está declarado aquí y lo arma `toIntegrationProduct` campo por
 * campo, nunca esparciendo la fila. Por diseño NO incluye costo, ganancia,
 * margen, usuarios que crearon/editaron, rutas internas del bucket ni ids de
 * company. Cambiar este contrato rompe al tercero: los campos se AÑADEN, no se
 * renombran ni se quitan (para eso existe `/v2`).
 */
export class IntegrationCategoryDto {
  @ApiProperty({ example: 3 }) id!: number;
  @ApiProperty({ example: 'Bebidas' }) name!: string;
}

export class IntegrationPackagingDto {
  @ApiProperty({ example: 5 }) id!: number;
  @ApiProperty({ example: 'Caja x 12' }) name!: string;
  @ApiProperty({ example: 12, description: 'Unidades mínimas que contiene el empaque.' })
  value!: number;
}

export class IntegrationTaxRateDto {
  @ApiProperty({ example: '01' }) code!: string;
  @ApiProperty({ example: 'IVA 19%' }) name!: string;
  @ApiProperty({ example: 19 }) rate!: number;
}

export class IntegrationPriceDto {
  @ApiProperty({ example: 41 }) id!: number;
  @ApiProperty({ example: 'Detal' }) name!: string;
  @ApiProperty({ example: 4500, description: 'Precio de venta final (IVA incluido).' })
  sale_price!: number;
  @ApiProperty({ example: 19 }) iva_percentage!: number;
  @ApiProperty({ example: 3781.51 }) taxable_base!: number;
  @ApiProperty({ example: 718.49 }) tax_amount!: number;
}

export class IntegrationComboComponentDto {
  @ApiProperty({ example: 10 }) product_id!: number;
  @ApiProperty({ example: 'Pan' }) name!: string;
  @ApiProperty({ example: 2, description: 'Cantidad en la unidad mínima del componente.' })
  quantity!: number;
}

export class IntegrationPresentationDto {
  @ApiProperty({ example: 12 }) id!: number;
  @ApiProperty({ example: 'Coca-Cola 400ml unidad' }) name!: string;
  @ApiProperty({ nullable: true, type: String }) description!: string | null;
  @ApiProperty({ nullable: true, type: String }) sku_code!: string | null;
  @ApiProperty({ nullable: true, type: String }) bar_code!: string | null;
  @ApiProperty({ nullable: true, type: IntegrationCategoryDto })
  category!: IntegrationCategoryDto | null;
  @ApiProperty({ nullable: true, type: IntegrationPackagingDto })
  packaging!: IntegrationPackagingDto | null;
  @ApiProperty({ nullable: true, type: IntegrationTaxRateDto })
  tax_rate!: IntegrationTaxRateDto | null;
  @ApiProperty({
    example: 24,
    description: 'Disponible en la unidad de ESTE item (su empaque).',
  })
  stock!: number;
  @ApiProperty() show_in_pos!: boolean;
  @ApiProperty({ nullable: true, type: String, description: 'URL firmada y temporal.' })
  image_url!: string | null;
  @ApiProperty({ type: [IntegrationPriceDto] }) prices!: IntegrationPriceDto[];
  @ApiProperty({ example: '2026-11-11T15:04:05.000Z' }) created_at!: string;
}

export class IntegrationProductDto extends IntegrationPresentationDto {
  @ApiProperty({ enum: ['SIMPLE', 'COMBO'] }) product_type!: 'SIMPLE' | 'COMBO';
  @ApiPropertyOptional({
    type: [IntegrationComboComponentDto],
    description: 'Receta, solo en productos COMBO.',
  })
  components?: IntegrationComboComponentDto[];
  @ApiProperty({ type: [IntegrationPresentationDto] })
  presentations!: IntegrationPresentationDto[];
}

export class IntegrationProductsPageDto {
  @ApiProperty({ type: [IntegrationProductDto] }) data!: IntegrationProductDto[];
  @ApiProperty() has_more!: boolean;
  @ApiProperty({ nullable: true, type: Number, description: 'Cursor de la siguiente página.' })
  next_starting_after!: number | null;
}
