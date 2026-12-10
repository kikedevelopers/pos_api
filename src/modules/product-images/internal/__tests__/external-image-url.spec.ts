import {
  isExternalImageUrl,
  MAX_EXTERNAL_IMAGE_URL_LENGTH,
  normalizeExternalImageUrl,
} from '../external-image-url';

describe('isExternalImageUrl', () => {
  it.each(['http://a.com/x.jpg', 'https://a.com/x.jpg', 'HTTPS://A.COM/x'])('%s → true', (v) => {
    expect(isExternalImageUrl(v)).toBe(true);
  });

  it.each([
    'inventory_items/8/42-9f3c.jpg',
    '',
    null,
    undefined,
    'ftp://a.com/x.jpg',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
  ])('%s → false', (v) => {
    expect(isExternalImageUrl(v as string | null | undefined)).toBe(false);
  });
});

describe('normalizeExternalImageUrl', () => {
  it('acepta una URL http(s) y la devuelve normalizada', () => {
    expect(normalizeExternalImageUrl('  https://example.com/a b.jpg ')).toBe(
      'https://example.com/a%20b.jpg',
    );
    expect(normalizeExternalImageUrl('http://example.com/x.png?w=1')).toBe(
      'http://example.com/x.png?w=1',
    );
  });

  it.each([
    '',
    '   ',
    null,
    undefined,
    'example.com/x.jpg',
    'ftp://example.com/x.jpg',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'https://user:pass@example.com/x.jpg',
    'https://localhost/x.jpg',
    'https://',
    'https:// espacio.com',
  ])('rechaza %p', (v) => {
    expect(normalizeExternalImageUrl(v as string | null | undefined)).toBeNull();
  });

  it('rechaza una URL demasiado larga', () => {
    const long = `https://example.com/${'a'.repeat(MAX_EXTERNAL_IMAGE_URL_LENGTH)}`;
    expect(normalizeExternalImageUrl(long)).toBeNull();
  });

  it('reescribe los enlaces de compartir de Google Drive a su forma directa', () => {
    const direct = 'https://lh3.googleusercontent.com/d/1AbC_dEf-123';
    expect(
      normalizeExternalImageUrl('https://drive.google.com/file/d/1AbC_dEf-123/view?usp=sharing'),
    ).toBe(direct);
    expect(normalizeExternalImageUrl('https://drive.google.com/open?id=1AbC_dEf-123')).toBe(direct);
    expect(
      normalizeExternalImageUrl('https://drive.google.com/uc?id=1AbC_dEf-123&export=download'),
    ).toBe(direct);
    expect(
      normalizeExternalImageUrl('https://drive.google.com/uc?export=view&id=1AbC_dEf-123'),
    ).toBe(direct);
    expect(
      normalizeExternalImageUrl(
        'https://drive.usercontent.google.com/download?id=1AbC_dEf-123&export=view',
      ),
    ).toBe(direct);
  });

  it('un enlace de Drive sin id queda tal cual', () => {
    expect(normalizeExternalImageUrl('https://drive.google.com/drive/folders/xyz')).toBe(
      'https://drive.google.com/drive/folders/xyz',
    );
  });

  it('otros servicios (iCloud, OneDrive) se guardan tal cual', () => {
    expect(normalizeExternalImageUrl('https://www.icloud.com/sharedalbum/#B0abc')).toBe(
      'https://www.icloud.com/sharedalbum/#B0abc',
    );
    expect(normalizeExternalImageUrl('https://1drv.ms/i/s!Abc')).toBe('https://1drv.ms/i/s!Abc');
  });
});
