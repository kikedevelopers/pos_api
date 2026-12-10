import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';

import { Product } from '@/modules/products/entities/product.entity';

import { isExternalImageUrl, normalizeExternalImageUrl } from '../internal/external-image-url';
import { isObjectOwnedByCompany } from '../internal/image-object-name';
import { ProductImageStorageService } from '../product-image-storage.service';
import { ProductImageUrlCache } from '../product-image-url.cache';

export interface SetProductImageUrlResult {
  product_id: number;
  image: string;
  image_url: string;
}

/**
 * `PUT /inventory/:id/image/url` — Usa una URL externa como imagen del item.
 *
 * No sube nada al bucket: guarda la URL en `products.image` y se sirve tal cual.
 * Si el producto tenía una imagen SUBIDA, se despunta la fila y recién después
 * se borra el objeto anterior (mismo orden seguro que al subir). Si ya tenía
 * otra URL externa, simplemente se reemplaza.
 */
@Injectable()
export class SetProductImageUrlAction {
  private readonly logger = new Logger(SetProductImageUrlAction.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly storage: ProductImageStorageService,
    private readonly cache: ProductImageUrlCache,
  ) {}

  async execute(params: {
    productId: number;
    companyId: number;
    url: string | undefined;
    actor: { id: number; fullName: string };
  }): Promise<SetProductImageUrlResult> {
    const { productId, companyId, actor } = params;

    const url = normalizeExternalImageUrl(params.url);
    if (!url) {
      throw new BadRequestException({
        message: 'El enlace de la imagen no es válido. Debe empezar por http:// o https://.',
        payload: { code: 'INVALID_IMAGE_URL' },
      });
    }

    const product = await this.dataSource.getRepository(Product).findOne({
      where: { id: String(productId), company_id: String(companyId) },
      select: { id: true, image: true, is_archived: true },
    });
    if (!product) {
      throw new NotFoundException('Producto no encontrado.');
    }
    if (product.is_archived) {
      throw new UnprocessableEntityException({
        message: 'No se puede cambiar la imagen de un producto archivado.',
        payload: { code: 'PRODUCT_ARCHIVED' },
      });
    }

    const previous = product.image;

    await this.dataSource.transaction(async (manager) => {
      await manager.update(
        Product,
        { id: String(productId), company_id: String(companyId) },
        {
          image: url,
          image_purge_at: null,
          updated_by: actor.fullName,
          updated_by_id: String(actor.id),
        },
      );
    });

    // La imagen anterior subida a GCS ya no la usa nadie: se libera el bucket.
    if (previous && previous !== url && !isExternalImageUrl(previous)) {
      this.cache.invalidate(previous);
      if (
        this.storage.isConfigured &&
        isObjectOwnedByCompany(previous, this.storage.prefix, companyId)
      ) {
        await this.storage.remove(previous);
      }
    }

    this.logger.log({ event: 'product_image.url_set', companyId, productId });
    return { product_id: productId, image: url, image_url: url };
  }
}
