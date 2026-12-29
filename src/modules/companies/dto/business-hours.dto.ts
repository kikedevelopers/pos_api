import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  Matches,
  Max,
  Min,
  ValidateBy,
  ValidateNested,
  type ValidationArguments,
} from 'class-validator';

import type { BusinessDay, BusinessShift } from '../entities/business-hours.type';

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export class BusinessShiftDto {
  @IsBoolean({ message: 'is_open debe ser verdadero o falso' })
  is_open!: boolean;

  @Matches(TIME_PATTERN, { message: 'open_time debe tener el formato HH:mm' })
  open_time!: string;

  /** Menor que `open_time` = cierra al día siguiente. */
  @Matches(TIME_PATTERN, { message: 'close_time debe tener el formato HH:mm' })
  close_time!: string;
}

export class BusinessDayDto extends BusinessShiftDto {
  /** 1 = lunes … 7 = domingo. */
  @IsInt({ message: 'day debe ser un entero entre 1 y 7' })
  @Min(1, { message: 'day debe ser un entero entre 1 y 7' })
  @Max(7, { message: 'day debe ser un entero entre 1 y 7' })
  day!: number;
}

/** Un día abierto no puede abrir y cerrar a la misma hora. */
const HasDistinctTimes = (): PropertyDecorator =>
  ValidateBy({
    name: 'hasDistinctTimes',
    validator: {
      validate: (days: unknown) =>
        Array.isArray(days) &&
        days.every((day: BusinessDay) => !day?.is_open || day.open_time !== day.close_time),
      defaultMessage: () => 'La hora de apertura y la de cierre no pueden ser iguales',
    },
  });

/** Con el horario activo debe quedar al menos un día abierto. */
const HasOpenDayWhenEnabled = (): PropertyDecorator =>
  ValidateBy({
    name: 'hasOpenDayWhenEnabled',
    validator: {
      validate: (days: unknown, args?: ValidationArguments) =>
        !(args?.object as { is_enabled?: boolean }).is_enabled ||
        (Array.isArray(days) && days.some((day: BusinessDay) => day?.is_open === true)),
      defaultMessage: () => 'Debes dejar al menos un día abierto',
    },
  });

const HasDistinctShiftTimes = (): PropertyDecorator =>
  ValidateBy({
    name: 'hasDistinctShiftTimes',
    validator: {
      validate: (shift: unknown) => {
        const value = shift as BusinessShift | undefined;
        return !value?.is_open || value.open_time !== value.close_time;
      },
      defaultMessage: () => 'La hora de apertura y la de cierre no pueden ser iguales',
    },
  });

export class BusinessHoursDto {
  @IsBoolean({ message: 'is_enabled debe ser verdadero o falso' })
  is_enabled!: boolean;

  @IsArray({ message: 'days debe ser una lista' })
  @ArrayMinSize(7, { message: 'days debe traer los 7 días de la semana' })
  @ArrayMaxSize(7, { message: 'days debe traer los 7 días de la semana' })
  @ArrayUnique((day: BusinessDayDto) => day?.day, { message: 'No puede repetirse un día' })
  @ValidateNested({ each: true })
  @Type(() => BusinessDayDto)
  @HasDistinctTimes()
  @HasOpenDayWhenEnabled()
  days!: BusinessDayDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => BusinessShiftDto)
  @HasDistinctShiftTimes()
  holidays?: BusinessShiftDto;
}
