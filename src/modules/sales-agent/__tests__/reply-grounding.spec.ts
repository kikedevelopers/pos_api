import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import type { GeminiClient } from '@/modules/ai/internal/gemini-client';
import type { SalesAgentAccessService } from '@/modules/sales-agent-access/sales-agent-access.service';

import {
  deniesSomething,
  parseUnsupported,
  productsToCheck,
  relatedProducts,
} from '../internal/grounding';
import { ReplyGroundingService } from '../reply-grounding.service';

const item = (name: string, aliases: string | null = null) => ({
  name,
  aliases,
  out_of_stock: false,
});

describe('relatedProducts', () => {
  const inventory = [item('CASABE'), item('HARINA PROMASA 500G'), item('CLAVO MOLIDO')];

  it('solo manda al verificador lo que comparte palabras con la respuesta', () => {
    const related = relatedProducts('Tengo arina Pan y kasabe', inventory);
    expect(related.map((i) => i.name)).toEqual(['CASABE', 'HARINA PROMASA 500G']);
  });

  it('respeta el tope y devuelve vacío si nada se parece', () => {
    expect(relatedProducts('harina y casabe', inventory, 1)).toHaveLength(1);
    expect(relatedProducts('café San Domingo', inventory)).toEqual([]);
  });
});

describe('negaciones ("no hay")', () => {
  const catalog = [
    item('ANIS CARTUJO 1L'),
    item('VODKA BAJO 0'),
    { ...item('RON CACIQUE'), out_of_stock: true },
    item('CASABE'),
  ];

  it.each([
    'Por el momento no tenemos licores disponibles',
    'No manejamos shampoo',
    'De momento no contamos con eso',
    'El ron se nos agotó',
    'Ya no nos quedan',
    'Eso está agotado',
  ])('detecta "%s"', (reply) => {
    expect(deniesSomething(reply)).toBe(true);
  });

  it('no confunde una oferta normal', () => {
    expect(deniesSomething('¡Claro! Tenemos casabe, ¿no te provoca?')).toBe(false);
    expect(productsToCheck('Tenemos casabe', catalog).map((i) => i.name)).toEqual(['CASABE']);
  });

  it('al negar, el verificador ve todo lo disponible además de lo nombrado', () => {
    const names = productsToCheck('No tenemos licores: se nos agotó el ron Cacique', catalog).map(
      (i) => i.name,
    );
    expect(names).toEqual(['RON CACIQUE', 'ANIS CARTUJO 1L', 'VODKA BAJO 0', 'CASABE']);
  });
});

describe('parseUnsupported', () => {
  it.each([
    ['[]', []],
    ['```json\n["Harina PAN"]\n```', ['Harina PAN']],
    ['["a", 2, ""]', ['a']],
  ])('lee %s', (text, expected) => {
    expect(parseUnsupported(text)).toEqual(expected);
  });

  it.each(['', 'todo bien', '[roto', '{"a":1}'])('no confía en "%s"', (text) => {
    expect(parseUnsupported(text)).toBeNull();
  });
});

describe('ReplyGroundingService', () => {
  const rows = [
    {
      name: 'CASABE',
      aliases: null,
      product_type: 'SIMPLE',
      parent_id: null,
      stock: '0',
      parent_stock: null,
      packaging_value: null,
      marked_out: false,
      category: 'panes',
    },
  ];

  const make = (verdict: Record<string, unknown>) => {
    const streamRound = jest.fn().mockResolvedValue({
      text: '[]',
      parts: [],
      functionCalls: [],
      ...verdict,
    });
    const query = jest.fn().mockResolvedValue(rows);
    const recordUsage = jest.fn();
    const service = new ReplyGroundingService(
      { getOrThrow: () => ({ model: 'm', thinkingBudget: 128 }) } as unknown as ConfigService,
      { streamRound, resolveModel: (m: string) => m } as unknown as GeminiClient,
      { query } as unknown as DataSource,
      { recordUsage } as unknown as SalesAgentAccessService,
    );
    return { service, streamRound, query, recordUsage };
  };

  const request = {
    companyId: 7,
    reply: 'Tenemos casabe y café San Domingo disponibles',
    categories: ['productos venezolanos'],
    stockPolicy: 'inform' as const,
  };
  const promptOf = (streamRound: jest.Mock): string =>
    (streamRound.mock.calls[0][0] as { contents: Array<{ parts: Array<{ text: string }> }> })
      .contents[0].parts[0].text;

  it('contrasta con el inventario del negocio, marca agotados y cobra el consumo', async () => {
    const { service, streamRound, query, recordUsage } = make({ text: '["café San Domingo"]' });
    await expect(service.findUnsupported(request)).resolves.toEqual(['café San Domingo']);
    expect(query.mock.calls[0][1]).toContain('7');
    expect(promptOf(streamRound)).toContain('- CASABE [panes] (AGOTADO)');
    expect(streamRound.mock.calls[0][1]).toMatchObject({ own_account_only: true });
    expect(recordUsage).toHaveBeenCalled();
  });

  it('con "ofrecer siempre" el stock en cero no cuenta como agotado', async () => {
    const { service, streamRound } = make({});
    await service.findUnsupported({ ...request, stockPolicy: 'offer_always' });
    expect(promptOf(streamRound)).not.toContain('[panes] (AGOTADO)');
  });

  it('un mensaje muy corto no gasta una revisión', async () => {
    const { service, streamRound } = make({});
    await expect(service.findUnsupported({ ...request, reply: '¡Con gusto!' })).resolves.toEqual(
      [],
    );
    expect(streamRound).not.toHaveBeenCalled();
  });

  it('si la IA o la base fallan, no da el visto bueno', async () => {
    await expect(make({ error: 'x' }).service.findUnsupported(request)).resolves.toBeNull();
    const { service, query } = make({});
    query.mockRejectedValue(new Error('sin base'));
    await expect(service.findUnsupported(request)).resolves.toBeNull();
  });
});
