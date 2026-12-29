import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import type { SalesBotConfig } from '@/config/sales-bot.config';
import { GeminiClient } from '@/modules/ai/internal/gemini-client';
import { accessibleProductsPredicate } from '@/modules/products/internal/accessible-products.helper';
import { SalesAgentAccessService } from '@/modules/sales-agent-access/sales-agent-access.service';

import type { SalesBotStockPolicy } from './entities/sales-bot-settings.entity';
import { availableStock, isUnavailable, MARKED_OUT_SQL } from './internal/availability';
import {
  buildGroundingPrompt,
  MIN_CHECKED_REPLY_LEN,
  parseUnsupported,
  productsToCheck,
  type CatalogItem,
} from './internal/grounding';
import { SELLABLE_SQL } from './internal/sellable-sql';

/** Tope de la revisión: corre antes de enviar, el cliente está esperando. */
export const GROUNDING_TIMEOUT_MS = 15_000;
const POOL_LIMIT = 5000;

export interface GroundingRequest {
  companyId: number;
  reply: string;
  categories: readonly string[];
  stockPolicy: SalesBotStockPolicy | undefined;
  signal?: AbortSignal;
}

interface PoolRow {
  name: string;
  aliases: string | null;
  product_type: string;
  parent_id: string | null;
  stock: string | null;
  parent_stock: string | null;
  packaging_value: string | null;
  marked_out: boolean;
  category: string | null;
}

/**
 * Última barrera contra productos inventados: antes de enviar, un verificador
 * contrasta lo que la respuesta ofrece con el inventario real del negocio.
 */
@Injectable()
export class ReplyGroundingService {
  private readonly logger = new Logger(ReplyGroundingService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly gemini: GeminiClient,
    private readonly dataSource: DataSource,
    private readonly access: SalesAgentAccessService,
  ) {}

  /**
   * Productos que la respuesta ofrece y el negocio no tiene. `[]` = puede
   * salir; `null` = no se pudo comprobar (tratar como NO confiable).
   */
  async findUnsupported(request: GroundingRequest): Promise<string[] | null> {
    const { companyId, reply } = request;
    if (reply.trim().length < MIN_CHECKED_REPLY_LEN) {
      return [];
    }
    try {
      const inventory = productsToCheck(reply, await this.inventory(request));
      const config = this.configService.getOrThrow<SalesBotConfig>('salesBot');
      const model = this.gemini.resolveModel(config.model);
      const timeout = AbortSignal.timeout(GROUNDING_TIMEOUT_MS);
      const result = await this.gemini.streamRound(
        {
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: buildGroundingPrompt({
                    reply,
                    inventory,
                    categories: request.categories,
                  }),
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0,
            topP: 1,
            maxOutputTokens: config.thinkingBudget + 512,
            thinkingConfig: { thinkingBudget: config.thinkingBudget },
          },
        } as Parameters<GeminiClient['streamRound']>[0],
        {
          model,
          onText: () => undefined,
          signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
          company_id: companyId,
          own_account_only: true,
        },
      );
      await this.access.recordUsage({
        companyId,
        kind: 'sales_agent',
        model: result.provider_model ?? model,
        usage: result.usage,
        rounds: 1,
      });
      return result.error ? null : parseUnsupported(result.text);
    } catch (error) {
      this.logger.warn({ err: error, companyId }, 'No se pudo verificar la respuesta');
      return null;
    }
  }

  private async inventory(request: GroundingRequest): Promise<CatalogItem[]> {
    const access = accessibleProductsPredicate('p', request.companyId, 1);
    const rows = await this.dataSource.query<PoolRow[]>(
      `SELECT p.name, pap.aliases::text AS aliases, p.product_type, p.parent_id,
              p.stock, parent.stock AS parent_stock, pk.value AS packaging_value,
              ${MARKED_OUT_SQL} AS marked_out, cat.name AS category
         FROM products p
         LEFT JOIN products parent ON parent.id = p.parent_id
         LEFT JOIN categories cat ON cat.id = p.category_id
         LEFT JOIN packagings pk ON pk.id = p.packaging_id
         LEFT JOIN product_assistant_profiles pap
                ON pap.product_id = COALESCE(p.parent_id, p.id)
        WHERE ${access.sql}
          AND ${SELLABLE_SQL}
        ORDER BY p.name ASC
        LIMIT $${access.params.length + 1}`,
      [...access.params, POOL_LIMIT],
    );
    return rows.map((row) => ({
      name: row.name,
      aliases: row.aliases,
      category: row.category,
      out_of_stock: isUnavailable({ ...row, units: availableStock(row) }, request.stockPolicy),
    }));
  }
}
