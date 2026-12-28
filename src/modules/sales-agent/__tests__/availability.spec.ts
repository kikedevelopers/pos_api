import { availableStock, isUnavailable } from '../internal/availability';

describe('isUnavailable', () => {
  const stocked = { product_type: 'SIMPLE', units: 10 };

  it.each(['inform', 'offer_always'] as const)(
    'la marca «fuera de stock» manda aunque haya existencias (%s)',
    (policy) => {
      expect(isUnavailable({ ...stocked, marked_out: true }, policy)).toBe(true);
    },
  );

  it('la marca también vale en combos', () => {
    expect(isUnavailable({ product_type: 'COMBO', units: 0, marked_out: true }, 'inform')).toBe(
      true,
    );
  });

  it.each([0, -3])('con «avisar», stock %s no está disponible', (units) => {
    expect(isUnavailable({ product_type: 'SIMPLE', units }, 'inform')).toBe(true);
    expect(isUnavailable({ product_type: 'SIMPLE', units }, undefined)).toBe(true);
  });

  it('con «ofrecer siempre» el stock no cuenta', () => {
    expect(isUnavailable({ product_type: 'SIMPLE', units: 0 }, 'offer_always')).toBe(false);
  });

  it('un combo no se descarta por su stock propio', () => {
    expect(isUnavailable({ product_type: 'COMBO', units: 0 }, 'inform')).toBe(false);
  });

  it('con existencias y sin marca, se vende', () => {
    expect(isUnavailable(stocked, 'inform')).toBe(false);
  });

  it('las presentaciones miran el stock del base', () => {
    const row = { parent_id: 1, stock: '0', parent_stock: '12', packaging_value: '6' };
    expect(availableStock(row)).toBe(2);
    expect(availableStock({ ...row, parent_stock: '0' })).toBe(0);
  });
});
