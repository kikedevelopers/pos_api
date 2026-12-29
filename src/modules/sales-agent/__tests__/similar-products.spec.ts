import type { DataSource } from 'typeorm';

import type { CatalogSemanticService } from '@/modules/catalog-knowledge/catalog-semantic.service';

import type { ConversationGuardService } from '../conversation-guard.service';
import { SellerToolRunner, type SellerToolContext } from '../internal/seller-tool-runner';
import { rankSimilarFamilies, soundKey } from '../internal/similar-products';
import type { SellerCartService } from '../seller-cart.service';

const candidate = (family_id: string, name: string, aliases: string | null = null) => ({
  family_id,
  name,
  aliases,
});

const pool = [
  candidate('1', 'RIKESA CHEDDAR 200G PC *18'),
  candidate('1', 'RIKESA CHEDDAR 200G'),
  candidate('2', 'RIKESA CHEDDAR 300G'),
  candidate('3', 'HARINA PAN BLANCA 1KG'),
  candidate('4', 'MALTA POLAR', '["maltica"]'),
];

describe('soundKey', () => {
  it.each([
    ['riqueza', 'rikesa'],
    ['cerveza', 'servesa'],
    ['vaca', 'baka'],
    ['harina', 'arina'],
    ['llave', 'yabe'],
    ['gelatina', 'jelatina'],
    ['cheddar', 'chedar'],
  ])('%s suena igual que %s', (a, b) => {
    expect(soundKey(a)).toBe(soundKey(b));
  });

  it('no confunde sonidos distintos', () => {
    expect(soundKey('chocolate')).not.toBe(soundKey('cocolate'));
    expect(soundKey('guitarra')).not.toBe(soundKey('jitarra'));
  });
});

describe('rankSimilarFamilies', () => {
  it('"riqueza" sugiere las dos Rikesa, sin repetir familia', () => {
    expect(rankSimilarFamilies('riqueza', pool)).toEqual(['1', '2']);
  });

  it('ignora tamaños y conectores de lo pedido', () => {
    expect(rankSimilarFamilies('la riqueza cheddar de 300g', pool)).toEqual(['1', '2']);
  });

  it('tolera un error de tipeo y encuentra por alias', () => {
    expect(rankSimilarFamilies('harnia', pool)).toEqual([]);
    expect(rankSimilarFamilies('harinna', pool)).toEqual(['3']);
    expect(rankSimilarFamilies('maltika', pool)).toEqual(['4']);
  });

  it('encuentra palabras cortas que suenan igual y la confusión r/l', () => {
    const grains = [candidate('5', 'UVA PASA X LIBRA'), candidate('6', 'ALVERJA AMARILLA X LIBRA')];
    expect(rankSimilarFamilies('uba pasa', grains)).toEqual(['5']);
    expect(rankSimilarFamilies('arbeja amariya', grains)).toEqual(['6']);
    expect(rankSimilarFamilies('uña', grains)).toEqual([]);
  });

  it('a igual parecido va primero el producto sin palabras de sobra', () => {
    const grains = [
      candidate('7', 'COMBINADO UVA PASA + MANI X LIBRA'),
      candidate('5', 'UVA PASA X LIBRA'),
    ];
    expect(rankSimilarFamilies('uba pasa', grains)).toEqual(['5', '7']);
  });

  it('exige que TODAS las palabras coincidan', () => {
    expect(rankSimilarFamilies('riqueza de tocineta', pool)).toEqual([]);
  });

  it.each(['', 'de la', 'shampoo', 'pam'])('no sugiere nada con "%s"', (query) => {
    expect(rankSimilarFamilies(query, pool)).toEqual([]);
  });

  it('respeta el límite', () => {
    expect(rankSimilarFamilies('riqueza', pool, 1)).toEqual(['1']);
  });
});

describe('SellerToolRunner · search_products con nombre mal escrito', () => {
  const context: SellerToolContext = { companyId: 7, channel: 'telegram', chatId: '999' };

  const row = {
    family_id: '1',
    family_name: 'RIKESA CHEDDAR 200G',
    id: '1',
    name: 'RIKESA CHEDDAR 200G',
    sku_code: null,
    bar_code: null,
    parent_id: null,
    stock: '-22',
    parent_stock: null,
    category: null,
    packaging: null,
    packaging_value: null,
    prices: [{ name: '', sale_price: '15000' }],
  };

  const search = async (query: jest.Mock, text: string, extra: Partial<SellerToolContext> = {}) => {
    const runner = new SellerToolRunner(
      { query } as unknown as DataSource,
      {} as SellerCartService,
      {} as CatalogSemanticService,
      {} as ConversationGuardService,
    );
    const result = await runner.execute(
      { name: 'search_products', args: { query: text } },
      { ...context, ...extra },
    );
    return result.response;
  };

  it('sin coincidencias exactas devuelve los parecidos y pide confirmar', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(pool)
      .mockResolvedValueOnce([row]);
    const response = await search(query, 'riqueza', { stockPolicy: 'offer_always' });
    expect(response).toMatchObject({ similar: true, count: 1 });
    expect(response.note).toMatch(/Te refieres a/);
    expect(query.mock.calls[2][1]).toEqual(expect.arrayContaining([['1', '2']]));
  });

  it('el pool y el detalle quedan acotados a lo vendible del negocio', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(pool)
      .mockResolvedValueOnce([row]);
    await search(query, 'riqueza');
    for (const call of [query.mock.calls[1], query.mock.calls[2]]) {
      expect(call[0]).toMatch(/is_archived = false/);
      expect(call[1]).toContain('7');
    }
  });

  it('con coincidencias exactas no busca parecidos', async () => {
    const query = jest.fn().mockResolvedValue([row]);
    const response = await search(query, 'rikesa');
    expect(query).toHaveBeenCalledTimes(1);
    expect(response).not.toHaveProperty('similar');
  });

  it('sin nada parecido responde vacío y no marca "similar"', async () => {
    const query = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(pool);
    const response = await search(query, 'shampoo');
    expect(query).toHaveBeenCalledTimes(2);
    expect(response).toMatchObject({ count: 0 });
    expect(response).not.toHaveProperty('similar');
  });
});
