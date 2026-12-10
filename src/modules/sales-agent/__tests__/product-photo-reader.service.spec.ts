import { Readable } from 'stream';

import type { ProductImageStorageService } from '@/modules/product-images/product-image-storage.service';
import type { ProductImagesService } from '@/modules/product-images/product-images.service';

import {
  MAX_CHAT_PHOTO_BYTES,
  ProductPhotoReader,
  photoMimeType,
} from '../product-photo-reader.service';

const makeReader = (stream: () => NodeJS.ReadableStream, resolveOne = jest.fn()) =>
  new ProductPhotoReader(
    { createReadStream: jest.fn(stream) } as unknown as ProductImageStorageService,
    { resolveOne } as unknown as ProductImagesService,
  );

describe('ProductPhotoReader', () => {
  it('lee los bytes con su tipo y nombre', async () => {
    const reader = makeReader(() => Readable.from([Buffer.from('ab'), Buffer.from('c')]));
    const file = await reader.read('inventory_items/7/jamaica.webp');
    expect(file).toEqual({
      data: Buffer.from('abc'),
      mimeType: 'image/webp',
      filename: 'jamaica.webp',
    });
  });

  it('una foto demasiado grande no se envía', async () => {
    const big = Buffer.alloc(MAX_CHAT_PHOTO_BYTES + 1);
    const reader = makeReader(() => Readable.from([big]));
    await expect(reader.read('a.jpg')).resolves.toBeNull();
  });

  it('si el archivo no existe o la lectura falla → null (nunca lanza)', async () => {
    const failing = makeReader(() => {
      throw new Error('no storage');
    });
    await expect(failing.read('a.jpg')).resolves.toBeNull();
    const empty = makeReader(() => Readable.from([]));
    await expect(empty.read('a.jpg')).resolves.toBeNull();
  });

  it('signedUrl firma con el negocio y nunca lanza', async () => {
    const resolveOne = jest.fn().mockResolvedValue('/product-images/serve?o=1');
    const reader = makeReader(() => Readable.from([]), resolveOne);
    await expect(reader.signedUrl('p/1.webp', 7)).resolves.toBe('/product-images/serve?o=1');
    expect(resolveOne).toHaveBeenCalledWith('p/1.webp', 7);
    resolveOne.mockRejectedValueOnce(new Error('x'));
    await expect(reader.signedUrl('p/1.webp', 7)).resolves.toBeNull();
  });

  it('photoMimeType por extensión (JPEG por defecto)', () => {
    expect(photoMimeType('a.PNG')).toBe('image/png');
    expect(photoMimeType('a.jpeg')).toBe('image/jpeg');
    expect(photoMimeType('sin-extension')).toBe('image/jpeg');
  });
});
