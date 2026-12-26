import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import type { AiUsageKind } from '@/modules/ai/actions/ai-credits.action';
import { INSERT_USAGE_EVENT_SQL } from '@/modules/ai/internal/ai-credits-sql';
import { GeminiClient } from '@/modules/ai/internal/gemini-client';
import type { GeminiUsage } from '@/modules/ai/internal/gemini.types';

import type { SuggestProductDescriptionDto } from '../dto/suggest-product-description.dto';
import { buildDescriptionPrompt, cleanDescription } from '../internal/product-description';

const USAGE_KIND: AiUsageKind = 'product_description';

/**
 * "Generar descripción con IA". Herramienta de PlacePOS: usa SIEMPRE la llave de
 * la plataforma (no se le pasa `company_id` al cliente de IA), no gasta créditos
 * del negocio ni depende de que tenga Place habilitado. No guarda nada.
 */
@Injectable()
export class SuggestProductDescriptionAction {
  private readonly logger = new Logger(SuggestProductDescriptionAction.name);

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly gemini: GeminiClient,
  ) {}

  async execute(
    companyId: number,
    dto: SuggestProductDescriptionDto,
  ): Promise<{ description: string }> {
    if (!this.gemini.isEnabled()) {
      throw new ServiceUnavailableException('La IA no está disponible en este momento.');
    }
    const model = this.gemini.resolveModel();
    const result = await this.gemini.streamRound(
      {
        contents: [{ role: 'user', parts: [{ text: buildDescriptionPrompt(dto) }] }],
        generationConfig: { temperature: 0.7, topP: 0.95, maxOutputTokens: 1024 },
      },
      { model, onText: () => undefined },
    );
    await this.recordUsage(companyId, model, result.usage);

    if (result.error) {
      this.logger.warn({ companyId, error: result.error }, 'La IA no generó la descripción');
      throw new ServiceUnavailableException(
        'No se pudo generar la descripción. Inténtalo de nuevo.',
      );
    }
    const description = cleanDescription(result.text);
    if (!description) {
      throw new UnprocessableEntityException(
        'No reconocí el producto por su nombre. Escríbelo más completo e inténtalo de nuevo.',
      );
    }
    return { description };
  }

  /** Deja el gasto de la llave de PlacePOS por negocio; nunca tumba la respuesta. */
  private async recordUsage(
    companyId: number,
    model: string,
    usage: GeminiUsage | undefined,
  ): Promise<void> {
    if (!usage) {
      return;
    }
    try {
      await this.dataSource.query(INSERT_USAGE_EVENT_SQL, [
        String(companyId),
        null,
        USAGE_KIND,
        model,
        usage.prompt_tokens,
        usage.output_tokens,
        usage.thoughts_tokens,
        usage.cached_tokens,
        usage.total_tokens,
        1,
      ]);
    } catch (error) {
      this.logger.warn({ err: error, companyId }, 'No se pudo registrar el consumo de IA');
    }
  }
}
