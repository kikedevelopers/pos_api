import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class ConnectSessionDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(600)
  session!: string;
}

export class CompleteConnectionDto extends ConnectSessionDto {
  @ApiProperty({ description: 'Código de un solo uso del registro insertado.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  code!: string;

  @ApiProperty()
  @Matches(/^\d{5,30}$/, { message: 'La cuenta de WhatsApp Business no es válida.' })
  waba_id!: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @Matches(/^\d{5,30}$/, { message: 'El número de WhatsApp no es válido.' })
  phone_number_id?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  coexistence?: boolean;
}

export class SendTicketDto {
  @ApiProperty({ description: 'Teléfono del cliente.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  phone!: string;

  @ApiProperty({ description: 'PNG del comprobante en base64.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(7_000_000)
  image_base64!: string;
}
