import { BadRequestException } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';

import { TagScope, type TagRef } from '../entities/tag.entity';

interface CustomerTagRow {
  customer_id: string;
  id: string;
  name: string;
}

/**
 * Reemplaza las etiquetas de un cliente. Debe correr DENTRO de la transacción
 * que crea o edita al cliente, ya validado como de la company.
 *
 * Solo toca las etiquetas activas: las archivadas no se ven en el formulario,
 * así que guardar no debe borrarlas.
 */
export async function replaceCustomerTags(
  manager: EntityManager,
  customerId: number,
  tagIds: number[],
  companyId: number,
): Promise<void> {
  const ids = [...new Set(tagIds)];

  if (ids.length > 0) {
    const valid = await manager.query<{ id: string }[]>(
      `SELECT id FROM tags
        WHERE company_id = $1 AND scope = $2 AND is_archived = false
          AND id = ANY($3::bigint[])`,
      [String(companyId), TagScope.CUSTOMER, ids],
    );
    if (valid.length !== ids.length) {
      throw new BadRequestException('Una de las etiquetas no existe o fue eliminada');
    }
  }

  // Serializa dos ediciones simultáneas del mismo cliente.
  await manager.query('SELECT id FROM customers WHERE id = $1 FOR NO KEY UPDATE', [
    String(customerId),
  ]);

  await manager.query(
    `DELETE FROM customer_tags ct USING tags t
      WHERE ct.tag_id = t.id AND ct.customer_id = $1 AND t.is_archived = false`,
    [String(customerId)],
  );

  if (ids.length > 0) {
    await manager.query(
      `INSERT INTO customer_tags (customer_id, tag_id)
       SELECT $1, unnest($2::bigint[])`,
      [String(customerId), ids],
    );
  }
}

/** Etiquetas activas por id de cliente, en UNA consulta (sin N+1). */
export async function fetchCustomerTags(
  source: DataSource | EntityManager,
  customerIds: string[],
  companyId: number,
): Promise<Map<string, TagRef[]>> {
  const byCustomer = new Map<string, TagRef[]>();
  if (customerIds.length === 0) {
    return byCustomer;
  }

  const rows = await source.query<CustomerTagRow[]>(
    `SELECT ct.customer_id, t.id, t.name
       FROM customer_tags ct
       JOIN tags t ON t.id = ct.tag_id
      WHERE ct.customer_id = ANY($1::bigint[])
        AND t.company_id = $2 AND t.is_archived = false
      ORDER BY lower(t.name)`,
    [customerIds, String(companyId)],
  );

  for (const row of rows) {
    const tags = byCustomer.get(String(row.customer_id)) ?? [];
    tags.push({ id: Number(row.id), name: row.name });
    byCustomer.set(String(row.customer_id), tags);
  }
  return byCustomer;
}
