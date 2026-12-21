import type { DataSource } from 'typeorm';

import { BulkProcessProductsAction } from '@/modules/products/actions/bulk-process-products.action';
import type { BulkItemDto } from '@/modules/products/dto/bulk-products.dto';
import type { ProductImagesService } from '@/modules/product-images/product-images.service';

import {
  cleanupCompany,
  createDisposableCompany,
  E2E_ACTOR,
  tryInitDataSource,
} from './helpers/e2e-db';

/**
 * Columna "URL imagen" del import masivo, contra BD real (se omite sin BD).
 * El bucket se sustituye por un doble: solo se verifica QUÉ se manda a borrar.
 */
const COMPANY_NAME = '__E2E_BULK_IMG__';
const URL_A = 'https://example.com/a.jpg';
const URL_B = 'https://example.com/b.jpg';

describe('BulkProcessProductsAction — imagen (e2e, pos_db)', () => {
  let ds: DataSource | null = null;
  let companyId = 0;
  let action: BulkProcessProductsAction;
  const removeImages = jest.fn(async () => 1);

  beforeAll(async () => {
    ds = await tryInitDataSource();
    if (!ds) {
      // eslint-disable-next-line no-console
      console.warn('[e2e] pos_db no disponible — imagen en bulk SKIPPED.');
      return;
    }
    companyId = await createDisposableCompany(ds, COMPANY_NAME);
    action = new BulkProcessProductsAction(ds, {
      removeImages,
    } as unknown as ProductImagesService);
  });

  beforeEach(() => {
    removeImages.mockClear();
  });

  afterAll(async () => {
    if (!ds) return;
    await cleanupCompany(ds, companyId);
    await ds.destroy();
  });

  const item = (sku: string, extra: Partial<BulkItemDto> = {}): BulkItemDto => ({
    name: `Img ${sku}`,
    sku_code: sku,
    cost: 1,
    prices: [{ sale_price: 3 }],
    ...extra,
  });
  const run = (...items: BulkItemDto[]) => action.execute(items, companyId, E2E_ACTOR);
  const rowOf = async (sku: string) => {
    const rows = await ds!.query(
      `SELECT id, image, use_parent_image, image_purge_at FROM products
       WHERE company_id = $1 AND sku_code = $2`,
      [String(companyId), sku],
    );
    return rows[0];
  };
  const setImage = (sku: string, image: string, useParent = false) =>
    ds!.query(
      `UPDATE products SET image = $3, use_parent_image = $4 WHERE company_id = $1 AND sku_code = $2`,
      [String(companyId), sku, image, useParent],
    );
  const stored = (sku: string) => `inventory_items/${companyId}/${sku}-abc.jpg`;

  it('CREATE con URL la guarda; sin columna o con celda vacía queda sin imagen', async () => {
    if (!ds) return;
    const res = await run(
      item('C1', { image_url: `  ${URL_A}  ` }),
      item('C2'),
      item('C3', { image_url: '' }),
    );
    expect(res.created).toBe(3);
    expect((await rowOf('C1')).image).toBe(URL_A);
    expect((await rowOf('C2')).image).toBeNull();
    expect((await rowOf('C3')).image).toBeNull();
    expect(removeImages).not.toHaveBeenCalled();
  });

  it('CREATE de un enlace de Google Drive lo guarda en forma directa', async () => {
    if (!ds) return;
    await run(item('D1', { image_url: 'https://drive.google.com/file/d/AbC_1/view?usp=sharing' }));
    expect((await rowOf('D1')).image).toBe('https://lh3.googleusercontent.com/d/AbC_1');
  });

  it('URL inválida → conflicto, no crea ni toca la imagen existente', async () => {
    if (!ds) return;
    await run(item('X1', { image_url: URL_A }));
    const res = await run(item('X1', { image_url: 'foto.jpg' }), item('X2', { image_url: 'ftp://a.co/x' }));
    expect(res.conflicts.map((c) => c.reason)).toEqual([
      'El enlace de la imagen no es válido.',
      'El enlace de la imagen no es válido.',
    ]);
    expect((await rowOf('X1')).image).toBe(URL_A);
    expect(await rowOf('X2')).toBeUndefined();
    expect(removeImages).not.toHaveBeenCalled();
  });

  it('columna ausente preserva la imagen', async () => {
    if (!ds) return;
    await run(item('P1'));
    await setImage('P1', stored('P1'));
    const res = await run(item('P1'));
    expect(res.skipped).toBe(1);
    expect((await rowOf('P1')).image).toBe(stored('P1'));
    expect(removeImages).not.toHaveBeenCalled();
  });

  it('celda vacía quita la imagen SUBIDA y la manda a borrar del bucket', async () => {
    if (!ds) return;
    await run(item('R1'));
    await setImage('R1', stored('R1'));
    const res = await run(item('R1', { image_url: '' }));
    expect(res.updated).toBe(1);
    expect((await rowOf('R1')).image).toBeNull();
    expect(removeImages).toHaveBeenCalledWith([stored('R1')], companyId);
  });

  it('celda vacía quita la URL guardada', async () => {
    if (!ds) return;
    await run(item('R2', { image_url: URL_A }));
    const res = await run(item('R2', { image_url: '' }));
    expect(res.updated).toBe(1);
    expect((await rowOf('R2')).image).toBeNull();
  });

  it('celda vacía sobre un producto sin imagen → skipped', async () => {
    if (!ds) return;
    await run(item('R3'));
    const res = await run(item('R3', { image_url: '' }));
    expect(res.skipped).toBe(1);
    expect(removeImages).not.toHaveBeenCalled();
  });

  it('URL reemplaza a la imagen subida (se borra) y a otra URL', async () => {
    if (!ds) return;
    await run(item('U1'));
    await setImage('U1', stored('U1'));
    expect((await run(item('U1', { image_url: URL_A }))).updated).toBe(1);
    expect(removeImages).toHaveBeenCalledWith([stored('U1')], companyId);
    expect((await run(item('U1', { image_url: URL_B }))).updated).toBe(1);
    expect((await rowOf('U1')).image).toBe(URL_B);
    expect((await run(item('U1', { image_url: URL_B }))).skipped).toBe(1);
  });

  it('presentación vinculada: celda vacía conserva el vínculo; una URL lo rompe', async () => {
    if (!ds) return;
    await run(item('L1'));
    await ds.query(
      `UPDATE products SET use_parent_image = true WHERE company_id = $1 AND sku_code = 'L1'`,
      [String(companyId)],
    );
    expect((await run(item('L1', { image_url: '' }))).skipped).toBe(1);
    expect((await rowOf('L1')).use_parent_image).toBe(true);
    expect((await run(item('L1', { image_url: URL_A }))).updated).toBe(1);
    expect(await rowOf('L1')).toMatchObject({ image: URL_A, use_parent_image: false });
  });
});
