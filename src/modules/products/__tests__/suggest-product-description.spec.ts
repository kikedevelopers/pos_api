import { ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { DataSource } from 'typeorm';

import type { GeminiClient } from '@/modules/ai/internal/gemini-client';

import { SuggestProductDescriptionAction } from '../actions/suggest-product-description.action';
import { SuggestProductDescriptionDto } from '../dto/suggest-product-description.dto';
import {
  buildDescriptionPrompt,
  cleanDescription,
  DESCRIPTION_MAX_LENGTH,
} from '../internal/product-description';

const usage = {
  prompt_tokens: 100,
  output_tokens: 30,
  thoughts_tokens: 0,
  cached_tokens: 0,
  total_tokens: 130,
};

describe('SuggestProductDescriptionAction', () => {
  let enabled: boolean;
  let round: Record<string, unknown>;
  let streamRound: jest.Mock;
  let query: jest.Mock;
  let action: SuggestProductDescriptionAction;

  beforeEach(() => {
    enabled = true;
    round = { text: 'Chocolate crocante para antojarse.', usage };
    streamRound = jest.fn(() => Promise.resolve(round));
    query = jest.fn(() => Promise.resolve([]));
    action = new SuggestProductDescriptionAction(
      { query } as unknown as DataSource,
      {
        isEnabled: () => enabled,
        resolveModel: () => 'gemini-flash-lite-latest',
        streamRound,
      } as unknown as GeminiClient,
    );
  });

  it('devuelve la descripción generada', async () => {
    await expect(action.execute(13, { name: 'CRI-CRI' })).resolves.toEqual({
      description: 'Chocolate crocante para antojarse.',
    });
  });

  it('usa la IA de PlacePOS: nunca pasa la cuenta del negocio', async () => {
    await action.execute(13, { name: 'CRI-CRI' });
    const options = (streamRound.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(options).not.toHaveProperty('company_id');
    expect(options).not.toHaveProperty('own_account_only');
  });

  it('registra el consumo del negocio', async () => {
    await action.execute(13, { name: 'CRI-CRI' });
    expect((query.mock.calls[0] as unknown[])[1]).toEqual([
      '13',
      null,
      'product_description',
      'gemini-flash-lite-latest',
      100,
      30,
      0,
      0,
      130,
      1,
    ]);
  });

  it('entrega la descripción aunque falle el registro del consumo', async () => {
    query.mockImplementation(() => Promise.reject(new Error('bd')));
    await expect(action.execute(13, { name: 'CRI-CRI' })).resolves.toHaveProperty('description');
  });

  it('503 sin llave de plataforma, sin llamar al modelo', async () => {
    enabled = false;
    await expect(action.execute(13, { name: 'CRI-CRI' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(streamRound).not.toHaveBeenCalled();
  });

  it('503 si el modelo falla', async () => {
    round = { text: '', error: 'saturado' };
    await expect(action.execute(13, { name: 'CRI-CRI' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('422 si no reconoce el producto', async () => {
    round = { text: 'NO_RECONOCIDO', usage };
    await expect(action.execute(13, { name: 'xxqz' })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
  });
});

describe('prompt y limpieza de la descripción', () => {
  it('lleva los datos del producto como JSON', () => {
    const prompt = buildDescriptionPrompt({ name: 'Café "Sello"', category_name: 'Café' });
    expect(prompt).toContain('"nombre":"Café \\"Sello\\""');
    expect(prompt).toContain('"categoria":"Café"');
    expect(prompt).not.toContain('"empaque"');
  });

  it.each([
    ['"Rico café."', 'Rico café.'],
    ['**Descripción:** Rico café.', 'Rico café.'],
    ['Rico\n\ncafé.', 'Rico café.'],
  ])('limpia %j', (raw, expected) => {
    expect(cleanDescription(raw)).toBe(expected);
  });

  it.each(['', '   ', 'NO_RECONOCIDO', 'No_Reconocido.'])('%j no es utilizable', (raw) => {
    expect(cleanDescription(raw)).toBeNull();
  });

  it('recorta en el final de una frase', () => {
    const first = `${'a'.repeat(150)}.`;
    expect(cleanDescription(`${first} ${'b'.repeat(150)}.`)).toBe(first);
  });

  it('sin frases, recorta en una palabra y no pasa del máximo', () => {
    const result = cleanDescription('palabra '.repeat(80)) as string;
    expect(result.length).toBeLessThanOrEqual(DESCRIPTION_MAX_LENGTH);
    expect(result.endsWith('palabra…')).toBe(true);
  });
});

describe('SuggestProductDescriptionDto', () => {
  const errors = (payload: object): number =>
    validateSync(plainToInstance(SuggestProductDescriptionDto, payload)).length;

  it('acepta un nombre, con o sin contexto', () => {
    expect(errors({ name: 'CRI-CRI' })).toBe(0);
    expect(errors({ name: 'CRI-CRI', category_name: 'Dulces', packaging_name: 'x12' })).toBe(0);
  });

  it.each([{}, { name: '' }, { name: '   ' }, { name: 'ab' }, { name: 'a'.repeat(201) }])(
    'rechaza %j',
    (payload) => {
      expect(errors(payload)).toBeGreaterThan(0);
    },
  );
});
