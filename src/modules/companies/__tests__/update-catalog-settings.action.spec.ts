import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import { UpdateCatalogSettingsAction } from '../actions/update-catalog-settings.action';
import type { UpdateCatalogSettingsDto } from '../dto/update-catalog-settings.dto';
import type { Company } from '../entities/company.entity';

/**
 * `UpdateCatalogSettingsAction`: normaliza el slug, respeta la unicidad global,
 * exige slug para habilitar y permite borrarlo solo con el catálogo apagado.
 */
describe('UpdateCatalogSettingsAction', () => {
  let action: UpdateCatalogSettingsAction;
  let company: Company;
  /** Slug ya tomado por OTRA company, para la prueba de unicidad. */
  let takenSlug: string | null;
  let lastPatch: Partial<Company> | null;
  let updateThrows: unknown;
  /** Categorías activas del negocio 42. */
  let activeCategoryIds: number[];
  let querySpy: jest.Mock;

  const build = (): void => {
    lastPatch = null;
    querySpy = jest.fn((_sql: string, params: [number, number[]]) =>
      Promise.resolve(
        activeCategoryIds.filter((id) => params[1].includes(id)).map((id) => ({ id: String(id) })),
      ),
    );
    const manager = {
      query: querySpy,
      findOne: jest.fn((_entity: unknown, opts: { where: Record<string, unknown> }) => {
        // Chequeo de unicidad: where incluye catalog_slug + id (Not).
        if ('catalog_slug' in opts.where) {
          const wanted = opts.where.catalog_slug as string;
          return Promise.resolve(takenSlug === wanted ? ({ id: '999' } as Company) : null);
        }
        // Carga por id.
        return Promise.resolve(company);
      }),
      update: jest.fn((_entity: unknown, _where: unknown, patch: Partial<Company>) => {
        if (updateThrows) {
          return Promise.reject(updateThrows);
        }
        lastPatch = patch;
        Object.assign(company, patch);
        return Promise.resolve({ affected: 1 });
      }),
    };
    const dataSource = {
      transaction: <T>(cb: (m: typeof manager) => Promise<T>): Promise<T> => cb(manager),
    } as unknown as DataSource;
    action = new UpdateCatalogSettingsAction(dataSource);
  };

  beforeEach(() => {
    company = {
      id: '42',
      name: 'Esencia & Grano',
      catalog_slug: null,
      catalog_enabled: false,
      catalog_group_by_category: false,
      catalog_whatsapp_enabled: false,
      catalog_whatsapp_number: null,
    } as Company;
    takenSlug = null;
    updateThrows = null;
    activeCategoryIds = [3, 7, 9];
    build();
  });

  const run = (dto: UpdateCatalogSettingsDto): Promise<Company> => action.execute(42, dto);

  describe('categorías del catálogo', () => {
    it('guarda las elegidas, sin repetidas', async () => {
      await run({ catalog_category_ids: [7, 3, 7] });
      expect(lastPatch).toEqual({ catalog_category_ids: [3, 7] });
    });

    it('descarta las ajenas o archivadas y filtra por company', async () => {
      await run({ catalog_category_ids: [3, 555] });
      expect(lastPatch).toEqual({ catalog_category_ids: [3] });
      expect(querySpy.mock.calls[0][1]).toEqual([42, [3, 555]]);
      expect(String(querySpy.mock.calls[0][0])).toContain('is_archived = false');
    });

    it('400 si ninguna de las elegidas es válida, sin guardar', async () => {
      await expect(run({ catalog_category_ids: [555] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(lastPatch).toBeNull();
    });

    it.each([[null], [[]]])('%j significa "Todas"', async (value) => {
      await run({ catalog_category_ids: value });
      expect(lastPatch).toEqual({ catalog_category_ids: null });
      expect(querySpy).not.toHaveBeenCalled();
    });

    it('si no viene en el payload no se toca', async () => {
      await run({ catalog_group_by_category: true });
      expect(lastPatch).toEqual({ catalog_group_by_category: true });
    });
  });

  it('normaliza el slug antes de guardar', async () => {
    await run({ slug: 'Esencia y Grano' });
    expect(lastPatch).toEqual({ catalog_slug: 'esenciaygrano' });
  });

  it('habilita con slug nuevo en una sola llamada', async () => {
    const result = await run({ slug: 'esenciaygrano', catalog_enabled: true });
    expect(result.catalog_slug).toBe('esenciaygrano');
    expect(result.catalog_enabled).toBe(true);
  });

  it('rechaza habilitar sin slug (ni nuevo ni guardado)', async () => {
    await expect(run({ catalog_enabled: true })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('permite habilitar usando el slug ya guardado', async () => {
    company.catalog_slug = 'laveintiuna';
    await expect(run({ catalog_enabled: true })).resolves.toMatchObject({
      catalog_enabled: true,
    });
  });

  it('rechaza un slug inválido (vacío tras normalizar)', async () => {
    await expect(run({ slug: '---' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rechaza un slug ya usado por otra company (409)', async () => {
    takenSlug = 'esenciaygrano';
    await expect(run({ slug: 'esenciaygrano' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('traduce la violación de unicidad de la BD (23505) a 409', async () => {
    updateThrows = { code: '23505' };
    await expect(run({ slug: 'otroslug' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('borra el slug cuando llega vacío y el catálogo queda apagado', async () => {
    company.catalog_slug = 'viejo';
    const result = await run({ slug: '', catalog_enabled: false });
    expect(result.catalog_slug).toBeNull();
  });

  it('NO deja borrar el slug si el catálogo sigue habilitado', async () => {
    company.catalog_slug = 'viejo';
    company.catalog_enabled = true;
    await expect(run({ slug: '' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('activa la agrupación por categoría sin tocar el slug', async () => {
    company.catalog_slug = 'esenciaygrano';
    const result = await run({ catalog_group_by_category: true });
    expect(lastPatch).toEqual({ catalog_group_by_category: true });
    expect(result.catalog_group_by_category).toBe(true);
  });

  it('no incluye la preferencia de agrupación cuando el DTO no la trae', async () => {
    await run({ slug: 'esenciaygrano' });
    expect(lastPatch).toEqual({ catalog_slug: 'esenciaygrano' });
    expect(lastPatch).not.toHaveProperty('catalog_group_by_category');
  });

  it('desactivar la agrupación por categoría no exige slug', async () => {
    company.catalog_group_by_category = true;
    const result = await run({ catalog_group_by_category: false });
    expect(result.catalog_group_by_category).toBe(false);
  });

  describe('botón de WhatsApp', () => {
    it('habilita el botón con un número nuevo y lo normaliza a formato internacional', async () => {
      const result = await run({
        catalog_whatsapp_enabled: true,
        catalog_whatsapp_number: '300 123 4567',
      });
      expect(lastPatch).toEqual({
        catalog_whatsapp_enabled: true,
        catalog_whatsapp_number: '573001234567',
      });
      expect(result.catalog_whatsapp_enabled).toBe(true);
      expect(result.catalog_whatsapp_number).toBe('573001234567');
    });

    it('respeta un número internacional que ya trae indicativo', async () => {
      await run({ catalog_whatsapp_number: '+58 412 1234567' });
      expect(lastPatch).toEqual({ catalog_whatsapp_number: '584121234567' });
    });

    it('permite habilitar usando el número ya guardado', async () => {
      company.catalog_whatsapp_number = '573001234567';
      await expect(run({ catalog_whatsapp_enabled: true })).resolves.toMatchObject({
        catalog_whatsapp_enabled: true,
      });
    });

    it('rechaza habilitar el botón sin número (ni nuevo ni guardado)', async () => {
      await expect(run({ catalog_whatsapp_enabled: true })).rejects.toThrow(
        /número de WhatsApp antes de habilitar/,
      );
      expect(lastPatch).toBeNull();
    });

    it('rechaza habilitar con el número vacío en el mismo envío', async () => {
      await expect(
        run({ catalog_whatsapp_enabled: true, catalog_whatsapp_number: '  ' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rechaza un número inválido aunque el botón quede apagado', async () => {
      await expect(run({ catalog_whatsapp_number: '12345' })).rejects.toThrow(/no es válido/);
      expect(lastPatch).toBeNull();
    });

    it('NO deja borrar el número si el botón sigue habilitado', async () => {
      company.catalog_whatsapp_enabled = true;
      company.catalog_whatsapp_number = '573001234567';
      await expect(run({ catalog_whatsapp_number: '' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('borra el número (null) cuando el botón queda apagado', async () => {
      company.catalog_whatsapp_enabled = true;
      company.catalog_whatsapp_number = '573001234567';
      const result = await run({ catalog_whatsapp_enabled: false, catalog_whatsapp_number: null });
      expect(lastPatch).toEqual({ catalog_whatsapp_enabled: false, catalog_whatsapp_number: null });
      expect(result.catalog_whatsapp_number).toBeNull();
    });

    it('apagar el botón conserva el número guardado', async () => {
      company.catalog_whatsapp_enabled = true;
      company.catalog_whatsapp_number = '573001234567';
      const result = await run({ catalog_whatsapp_enabled: false });
      expect(lastPatch).toEqual({ catalog_whatsapp_enabled: false });
      expect(result.catalog_whatsapp_number).toBe('573001234567');
    });

    it('no toca los campos de WhatsApp cuando el DTO no los trae', async () => {
      await run({ catalog_group_by_category: true });
      expect(lastPatch).not.toHaveProperty('catalog_whatsapp_enabled');
      expect(lastPatch).not.toHaveProperty('catalog_whatsapp_number');
    });

    it('el botón no depende del slug del catálogo', async () => {
      const result = await run({
        catalog_whatsapp_enabled: true,
        catalog_whatsapp_number: '3001234567',
      });
      expect(result.catalog_slug).toBeNull();
      expect(result.catalog_whatsapp_enabled).toBe(true);
    });
  });

  it('una company inexistente ⇒ NotFound', async () => {
    company = null as unknown as Company;
    build();
    await expect(run({ slug: 'algo' })).rejects.toBeInstanceOf(NotFoundException);
  });
});
