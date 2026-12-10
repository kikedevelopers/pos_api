import {
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import type { Product } from '@/modules/products/entities/product.entity';

import { SetProductImageUrlAction } from '../set-product-image-url.action';
import { ProductImageStorageService } from '../../product-image-storage.service';
import { ProductImageUrlCache } from '../../product-image-url.cache';

const COMPANY_ID = 42;
const ACTOR = { id: 7, fullName: 'Kike Pacheco' };
const URL_OK = 'https://example.com/foto.jpg';

async function buildHarness(product: Partial<Product> | null, isConfigured = true) {
  const updates: Array<Record<string, unknown>> = [];
  const managerMock = {
    update: jest.fn((_e: unknown, _c: unknown, patch: Record<string, unknown>) => {
      updates.push(patch);
      return Promise.resolve({ affected: 1 });
    }),
  };
  const dataSourceMock = {
    getRepository: jest.fn(() => ({ findOne: jest.fn(() => Promise.resolve(product)) })),
    transaction: jest.fn(async <T>(cb: (m: typeof managerMock) => Promise<T>) => cb(managerMock)),
  };
  const remove = jest.fn(() => Promise.resolve(true));
  const cache = { invalidate: jest.fn() };

  const module: TestingModule = await Test.createTestingModule({
    providers: [
      SetProductImageUrlAction,
      { provide: DataSource, useValue: dataSourceMock },
      {
        provide: ProductImageStorageService,
        useValue: { prefix: 'inventory_items', isConfigured, remove },
      },
      { provide: ProductImageUrlCache, useValue: cache },
    ],
  }).compile();

  return { action: module.get(SetProductImageUrlAction), remove, cache, updates: () => updates };
}

const run = (h: Awaited<ReturnType<typeof buildHarness>>, url: string | undefined = URL_OK) =>
  h.action.execute({ productId: 10, companyId: COMPANY_ID, url, actor: ACTOR });

describe('SetProductImageUrlAction', () => {
  it('guarda la URL en la fila sin tocar el bucket (producto sin imagen)', async () => {
    const h = await buildHarness({ id: '10', image: null, is_archived: false });

    const result = await run(h);

    expect(result).toEqual({ product_id: 10, image: URL_OK, image_url: URL_OK });
    expect(h.updates()[0]).toMatchObject({ image: URL_OK, image_purge_at: null });
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('si tenía una imagen SUBIDA, la despunta y borra el objeto anterior', async () => {
    const h = await buildHarness({
      id: '10',
      image: 'inventory_items/42/10-a.jpg',
      is_archived: false,
    });

    await run(h);

    expect(h.remove).toHaveBeenCalledWith('inventory_items/42/10-a.jpg');
    expect(h.cache.invalidate).toHaveBeenCalledWith('inventory_items/42/10-a.jpg');
  });

  it('no borra una ruta de otra company', async () => {
    const h = await buildHarness({
      id: '10',
      image: 'inventory_items/99/10-a.jpg',
      is_archived: false,
    });

    await run(h);

    expect(h.remove).not.toHaveBeenCalled();
    expect(h.updates()[0]).toMatchObject({ image: URL_OK });
  });

  it('reemplazar una URL por otra no toca el bucket', async () => {
    const h = await buildHarness({ id: '10', image: 'https://old.com/a.jpg', is_archived: false });

    await run(h);

    expect(h.remove).not.toHaveBeenCalled();
    expect(h.cache.invalidate).not.toHaveBeenCalled();
    expect(h.updates()[0]).toMatchObject({ image: URL_OK });
  });

  it('funciona aunque el bucket no esté configurado', async () => {
    const h = await buildHarness(
      { id: '10', image: 'inventory_items/42/10-a.jpg', is_archived: false },
      false,
    );

    await expect(run(h)).resolves.toMatchObject({ image: URL_OK });
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('normaliza un enlace de compartir de Drive', async () => {
    const h = await buildHarness({ id: '10', image: null, is_archived: false });

    const result = await run(h, 'https://drive.google.com/file/d/ABC123/view?usp=sharing');

    expect(result.image).toBe('https://lh3.googleusercontent.com/d/ABC123');
  });

  it.each(['', 'no-es-url', 'javascript:alert(1)', 'ftp://a.com/x.jpg'])(
    'rechaza %p con 400 y no toca nada',
    async (bad) => {
      const h = await buildHarness({ id: '10', image: null, is_archived: false });

      await expect(run(h, bad)).rejects.toBeInstanceOf(BadRequestException);
      expect(h.updates()).toHaveLength(0);
    },
  );

  it('rechaza un cuerpo sin url con 400', async () => {
    const h = await buildHarness({ id: '10', image: null, is_archived: false });

    await expect(
      h.action.execute({ productId: 10, companyId: COMPANY_ID, url: undefined, actor: ACTOR }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('404 si el producto no existe (o es de otra company)', async () => {
    const h = await buildHarness(null);
    await expect(run(h)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('422 si el producto está archivado', async () => {
    const h = await buildHarness({ id: '10', image: null, is_archived: true });
    await expect(run(h)).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(h.updates()).toHaveLength(0);
  });
});
