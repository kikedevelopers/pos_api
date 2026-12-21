import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { type DataSource, type EntityManager, MoreThan } from 'typeorm';

import { BillingAlertsService } from '@/modules/billing/billing-alerts.service';

import { PlatformSettingChange } from './entities/platform-setting-change.entity';
import { PlatformSetting } from './entities/platform-setting.entity';
import {
  PLATFORM_DEFAULTS,
  PLATFORM_VALUE_KEYS,
  type PlatformValues,
  platformValueErrors,
} from './platform-settings.constants';

export interface PlatformSettingsSnapshot extends PlatformValues {
  version: number;
  updated_at: Date;
}

const valuesOf = (row: PlatformValues): PlatformValues => ({
  trial_days: row.trial_days,
  monthly_price_cop: row.monthly_price_cop,
  annual_price_cop: row.annual_price_cop,
  agent_monthly_price_cop: row.agent_monthly_price_cop,
});

@Injectable()
export class PlatformSettingsService {
  private readonly logger = new Logger(PlatformSettingsService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly alerts: BillingAlertsService,
  ) {}

  /**
   * Valores vigentes. Falla CERRADO: si la fila no está o alguien la dejó fuera
   * de límites, no se cobra ni se publica ese dato (503).
   */
  async getCurrent(manager?: EntityManager): Promise<PlatformSettingsSnapshot> {
    const row = await (manager ?? this.dataSource.manager)
      .getRepository(PlatformSetting)
      .findOne({ where: { id: 1 } });
    const errors = row ? platformValueErrors(valuesOf(row)) : ['fila inexistente'];
    if (!row || errors.length > 0) {
      this.logger.error({ event: 'platform_settings.invalid', errors });
      throw new ServiceUnavailableException('Los precios no están disponibles en este momento.');
    }
    return { ...valuesOf(row), version: row.version, updated_at: row.updated_at };
  }

  /**
   * Días de prueba para un registro. Aquí NO se falla: el registro sigue con el
   * valor de fábrica (el menor riesgo) y queda el error en el log.
   */
  async getTrialDays(manager?: EntityManager): Promise<number> {
    try {
      return (await this.getCurrent(manager)).trial_days;
    } catch (e) {
      if (!(e instanceof ServiceUnavailableException)) {
        throw e;
      }
      return PLATFORM_DEFAULTS.trial_days;
    }
  }

  /** Los valores que regían en `date` (según el historial de cambios). */
  async getValuesAt(date: Date, manager?: EntityManager): Promise<PlatformValues> {
    const scope = manager ?? this.dataSource.manager;
    const nextChange = await scope
      .getRepository(PlatformSettingChange)
      .findOne({ where: { created_at: MoreThan(date) }, order: { version: 'ASC' } });
    return nextChange ? nextChange.previous_values : valuesOf(await this.getCurrent(manager));
  }

  async history(limit = 20): Promise<PlatformSettingChange[]> {
    return this.dataSource
      .getRepository(PlatformSettingChange)
      .find({ order: { created_at: 'DESC' }, take: limit });
  }

  async update(
    input: PlatformValues & { expected_version: number },
    meta: { ip_address: string | null },
  ): Promise<PlatformSettingsSnapshot> {
    const next = valuesOf(input);
    const errors = platformValueErrors(next);
    if (errors.length > 0) {
      throw new BadRequestException({
        message: errors.join('. '),
        payload: { code: 'PLATFORM_VALUES_OUT_OF_RANGE' },
      });
    }

    const { previous, saved } = await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(PlatformSetting);
      const row = await repo.findOne({ where: { id: 1 }, lock: { mode: 'pessimistic_write' } });
      if (!row) {
        throw new ServiceUnavailableException('Falta la configuración de la plataforma.');
      }
      // También frena la repetición de una petición firmada ya aplicada.
      if (row.version !== input.expected_version) {
        throw new ConflictException({
          message: 'La configuración cambió desde que la abriste. Recarga y vuelve a intentar.',
          payload: { code: 'PLATFORM_SETTINGS_STALE' },
        });
      }
      const previous = valuesOf(row);
      if (PLATFORM_VALUE_KEYS.every((key) => previous[key] === next[key])) {
        return { previous, saved: row };
      }
      const saved = await repo.save({ ...row, ...next, version: row.version + 1 });
      await manager.getRepository(PlatformSettingChange).save({
        version: saved.version,
        previous_values: previous,
        new_values: next,
        ip_address: meta.ip_address,
      });
      return { previous, saved };
    });

    if (saved.version !== input.expected_version) {
      // Aviso al dueño: si no fue él, se entera al instante. No bloquea.
      void this.alerts.notify({
        title: 'Cambiaron los precios o los días de prueba',
        details: {
          ...Object.fromEntries(
            PLATFORM_VALUE_KEYS.filter((key) => previous[key] !== next[key]).map((key) => [
              key,
              `${previous[key]} -> ${next[key]}`,
            ]),
          ),
          ip: meta.ip_address,
        },
      });
    }
    return { ...next, version: saved.version, updated_at: saved.updated_at };
  }
}
