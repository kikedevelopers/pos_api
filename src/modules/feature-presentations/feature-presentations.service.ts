import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/**
 * La clave la define cada cliente al publicar una función; aquí solo se valida
 * la forma, para no desplegar el API por cada presentación nueva.
 */
const PRESENTATION_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;

@Injectable()
export class FeaturePresentationsService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async listSeen(userId: number): Promise<{ keys: string[] }> {
    const rows: Array<{ presentation_key: string }> = await this.dataSource.query(
      `SELECT presentation_key FROM feature_presentation_views
        WHERE user_id = $1 ORDER BY id`,
      [userId],
    );
    return { keys: rows.map((row) => row.presentation_key) };
  }

  /** Idempotente: cerrarla en dos equipos deja una sola marca. */
  async markSeen(userId: number, key: string): Promise<{ key: string }> {
    if (!PRESENTATION_KEY.test(key)) {
      throw new BadRequestException('Presentación no válida');
    }
    await this.dataSource.query(
      `INSERT INTO feature_presentation_views (user_id, presentation_key)
       VALUES ($1, $2)
       ON CONFLICT (user_id, presentation_key) DO NOTHING`,
      [userId, key],
    );
    return { key };
  }
}
