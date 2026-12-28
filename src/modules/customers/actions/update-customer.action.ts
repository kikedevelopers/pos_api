import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { assertElectronicBillingEnabled } from '@/common/electronic-billing/electronic-billing.util';
import { resolveCustomerCategoryId } from '@/modules/customer-categories/internal/customer-category-lookups';

import { replaceCustomerTags } from '@/modules/tags/internal/customer-tags';

import type { UpdateCustomerDto } from '../dto/update-customer.dto';
import { Customer } from '../entities/customer.entity';
import { buildFiscalPatch, hasAnyFiscalField } from '../internal/customer-fiscal.helper';
import { findCustomerInCompany } from '../internal/customer-lookups';

/**
 * Actualiza campos de PERFIL del customer (person_type, name, email, phone,
 * doc_number, address).
 *
 * NO toca:
 *   - `balance`: mutación reservada a fases 6/8/9 (DTO ya lo excluye).
 *   - `is_archived`: endpoint dedicado `PUT /:id/archive`.
 *   - `company_id`, `created_by*`: inmutables después del create.
 *
 * Defensa en profundidad: el WHERE del UPDATE filtra por `(id, company_id)`,
 * de modo que aunque un bug pasara un id de otra company, la query
 * actualizaría 0 filas y el re-fetch tiraría 404. La pre-validación con
 * `findCustomerInCompany` da el 404 antes y evita el UPDATE vacío.
 *
 * Transacción: la pre-verificación + UPDATE + re-fetch comparten manager
 * (snapshot isolation). Sin transacción, una eliminación concurrente entre
 * pasos generaría 200 con re-fetch fallando o UX confusa.
 */
@Injectable()
export class UpdateCustomerAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute(id: number, dto: UpdateCustomerDto, companyId: number): Promise<Customer> {
    return this.dataSource.transaction<Customer>(async (manager) => {
      const existing = await findCustomerInCompany(manager, id, companyId);

      // Asignar identidad fiscal es operación de FE: se revalida contra la BD.
      // 403 si el negocio no tiene FE activa AHORA (front SPA rancio).
      if (hasAnyFiscalField(dto)) {
        await assertElectronicBillingEnabled(manager, companyId);
      }

      // Construimos el patch solo con campos DEFINIDOS para no nullificar
      // accidentalmente columnas no enviadas. `null` explícito en email/phone/
      // doc_number/address sí se respeta — el cliente puede limpiar campos.
      const patch: Partial<Customer> = { ...buildFiscalPatch(dto) };
      if (dto.person_type !== undefined) {
        patch.person_type = dto.person_type;
      }
      if (dto.name !== undefined) {
        patch.name = dto.name.trim();
      }
      if (dto.email !== undefined) {
        patch.email = dto.email?.trim() || null;
      }
      if (dto.phone !== undefined) {
        patch.phone = dto.phone?.trim() || null;
      }
      if (dto.doc_number !== undefined) {
        patch.doc_number = dto.doc_number?.trim() || null;
      }
      if (dto.address !== undefined) {
        patch.address = dto.address?.trim() || null;
      }
      // `category_id` presente en el DTO ⇒ cambiar la categoría. `null` la
      // limpia; un id se valida contra la company (activa) dentro de la TX.
      // Ausente ⇒ no se toca.
      // La que ya tiene no se revalida: si la archivaron, el formulario la
      // reenvía y editar otro dato no debe fallar.
      const keepsCategory =
        dto.category_id != null && String(dto.category_id) === String(existing.category_id);
      if (dto.category_id !== undefined && !keepsCategory) {
        patch.category_id = await resolveCustomerCategoryId(manager, dto.category_id, companyId);
      }

      // Presente ⇒ reemplaza (`[]` las quita). Ausente ⇒ no se toca.
      if (dto.tag_ids !== undefined) {
        await replaceCustomerTags(manager, id, dto.tag_ids, companyId);
      }

      if (Object.keys(patch).length === 0) {
        // PUT con body vacío: idempotente, devolvemos el row tal cual.
        // Mismo comportamiento que el módulo employees y que PlacePos.
        return existing;
      }

      await manager.update(Customer, { id: String(id), company_id: String(companyId) }, patch);
      return findCustomerInCompany(manager, id, companyId);
    });
  }
}
