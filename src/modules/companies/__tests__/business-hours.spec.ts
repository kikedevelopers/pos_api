import { plainToInstance } from 'class-transformer';
import { validate, type ValidationError } from 'class-validator';
import type { DataSource } from 'typeorm';

import { UpdateCompanyAction } from '../actions/update-company.action';
import { toCompanyResponseDto } from '../dto/company-response.dto';
import { UpdateCompanyDto } from '../dto/update-company.dto';
import type { Company } from '../entities/company.entity';

const week = (override: Record<string, unknown> = {}) =>
  [1, 2, 3, 4, 5, 6, 7].map((day) => ({
    day,
    is_open: true,
    open_time: '08:00',
    close_time: '18:00',
    ...override,
  }));

const messagesOf = async (business_hours: unknown): Promise<string> => {
  const errors = await validate(plainToInstance(UpdateCompanyDto, { business_hours }), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  const flatten = (list: ValidationError[]): string[] =>
    list.flatMap((e) => [...Object.values(e.constraints ?? {}), ...flatten(e.children ?? [])]);
  return flatten(errors).join(' | ');
};

describe('UpdateCompanyDto · business_hours', () => {
  it('acepta un horario completo, con días cerrados y cierre de madrugada', async () => {
    const days = week();
    days[5] = { day: 6, is_open: false, open_time: '08:00', close_time: '08:00' };
    days[4] = { day: 5, is_open: true, open_time: '18:00', close_time: '02:00' };
    await expect(messagesOf({ is_enabled: true, days })).resolves.toBe('');
  });

  it('acepta null (24/7) y el switch apagado sin días abiertos', async () => {
    await expect(messagesOf(null)).resolves.toBe('');
    await expect(messagesOf({ is_enabled: false, days: week({ is_open: false }) })).resolves.toBe(
      '',
    );
  });

  it.each([
    [
      'sin ningún día abierto',
      { is_enabled: true, days: week({ is_open: false }) },
      'al menos un día',
    ],
    ['con 6 días', { is_enabled: true, days: week().slice(1) }, 'los 7 días'],
    ['con un día repetido', { is_enabled: true, days: week({ day: 1 }) }, 'repetirse'],
    ['con un día fuera de rango', { is_enabled: true, days: week({ day: 8 }) }, 'entre 1 y 7'],
    ['con hora inválida', { is_enabled: true, days: week({ open_time: '25:00' }) }, 'HH:mm'],
    [
      'abriendo y cerrando igual',
      { is_enabled: true, days: week({ close_time: '08:00' }) },
      'iguales',
    ],
    ['con is_enabled que no es booleano', { is_enabled: 'si', days: week() }, 'verdadero o falso'],
    ['con un campo extraño', { is_enabled: true, days: week({ extra: 1 }) }, 'should not exist'],
  ])('rechaza un horario %s', async (_label, hours, message) => {
    await expect(messagesOf(hours)).resolves.toContain(message);
  });
});

describe('UpdateCompanyAction · business_hours', () => {
  const run = async (dto: UpdateCompanyDto) => {
    const manager = { findOne: jest.fn().mockResolvedValue({ id: '7' }), update: jest.fn() };
    const dataSource = {
      transaction: (work: (m: unknown) => unknown) => work(manager),
    } as unknown as DataSource;
    await new UpdateCompanyAction(dataSource).execute(7, dto);
    return manager.update;
  };

  it('guarda los días en orden de semana', async () => {
    const update = await run({ business_hours: { is_enabled: true, days: week().reverse() } });
    const saved = update.mock.calls[0][2] as { business_hours: { days: Array<{ day: number }> } };
    expect(saved.business_hours.days.map((d) => d.day)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('guarda null para volver a 24/7', async () => {
    const update = await run({ business_hours: null });
    expect(update.mock.calls[0][2]).toEqual({ business_hours: null });
  });

  it('si no viene en el payload no lo toca', async () => {
    const update = await run({ name: 'X' });
    expect(update.mock.calls[0][2]).toEqual({ name: 'X' });
  });
});

describe('toCompanyResponseDto · business_hours', () => {
  const company = (business_hours: unknown) =>
    ({
      id: '1',
      business_hours,
      created_at: new Date(),
      updated_at: new Date(),
    }) as unknown as Company;

  it('devuelve el horario guardado o null', () => {
    const hours = { is_enabled: true, days: week() };
    expect(toCompanyResponseDto(company(hours)).business_hours).toEqual(hours);
    expect(toCompanyResponseDto(company(undefined)).business_hours).toBeNull();
  });
});

describe('business_hours · festivos', () => {
  const holidays = { is_open: true, open_time: '07:00', close_time: '12:00' };

  it('es opcional y valida su forma', async () => {
    await expect(messagesOf({ is_enabled: true, days: week(), holidays })).resolves.toBe('');
    await expect(
      messagesOf({
        is_enabled: true,
        days: week(),
        holidays: { ...holidays, close_time: '07:00' },
      }),
    ).resolves.toContain('iguales');
    await expect(
      messagesOf({ is_enabled: true, days: week(), holidays: { ...holidays, open_time: 'x' } }),
    ).resolves.toContain('HH:mm');
  });
});
