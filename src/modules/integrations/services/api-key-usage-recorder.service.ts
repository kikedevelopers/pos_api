import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type { ApiKeyOutcome } from '../internal/api-key-outcome';

export interface ApiKeyUsageInput {
  api_key_id: number;
  company_id: number;
  ip: string;
  method: string;
  /** Ruta SIN query string (nunca se audita lo que venga en la URL). */
  path: string;
  status_code: number;
  outcome: ApiKeyOutcome;
  duration_ms: number | null;
}

/**
 * Auditoría de uso de las API keys. NUNCA lanza: la auditoría no puede tumbar
 * una respuesta que ya se envió. Corre al terminar la respuesta (`finish`).
 */
@Injectable()
export class ApiKeyUsageRecorderService {
  private readonly logger = new Logger(ApiKeyUsageRecorderService.name);

  constructor(private readonly dataSource: DataSource) {}

  async record(input: ApiKeyUsageInput): Promise<void> {
    try {
      await this.dataSource.query(
        `INSERT INTO api_key_usage_events
           (api_key_id, company_id, ip, method, path, status_code, outcome, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          String(input.api_key_id),
          String(input.company_id),
          input.ip.slice(0, 64),
          input.method.slice(0, 10),
          input.path.slice(0, 200),
          input.status_code,
          input.outcome,
          input.duration_ms,
        ],
      );
      if (input.outcome === 'ok') {
        // Como mucho una escritura por minuto y key: no convertir cada lectura
        // en un UPDATE de la misma fila.
        await this.dataSource.query(
          `UPDATE api_keys
              SET last_used_at = now(), last_used_ip = $2
            WHERE id = $1
              AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute'
                   OR last_used_ip IS DISTINCT FROM $2)`,
          [String(input.api_key_id), input.ip.slice(0, 64)],
        );
      }
    } catch (error) {
      this.logger.warn(
        `No se pudo auditar el uso de la API key ${input.api_key_id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
