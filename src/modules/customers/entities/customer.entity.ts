import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { NumericTransformer } from '@/common/utils/numeric-transformer';
import { Company } from '@/modules/companies/entities/company.entity';
import { CustomerCategory } from '@/modules/customer-categories/entities/customer-category.entity';
import type { TagRef } from '@/modules/tags/entities/tag.entity';

/**
 * Tipo de persona del cliente. Espejo de `placepos/src/main/database/enums/PersonType`.
 *
 *   - `INDIVIDUAL`: persona natural.
 *   - `COMPANY`: persona jurídica.
 *
 * El `enumName: 'person_type'` debe coincidir EXACTAMENTE con el `CREATE TYPE`
 * de la migración. Si difiere, TypeORM crearía un tipo paralelo.
 */
export enum PersonType {
  INDIVIDUAL = 'INDIVIDUAL',
  COMPANY = 'COMPANY',
}

/**
 * `customers` — Cliente final de la company.
 *
 * --------------------------------------------------------------------------
 * Paridad PlacePos
 * --------------------------------------------------------------------------
 *
 *   El shape coincide byte-por-byte con `placepos/src/main/database/entities/
 *   Customer.ts`, con dos extensiones cloud no-breaking:
 *
 *     - `company_id` (multi-tenancy).
 *     - `is_archived` (soft-delete capability — el frontend Electron lo
 *       ignora porque PlacePos local no archiva customers).
 *
 * --------------------------------------------------------------------------
 * Multi-tenancy
 * --------------------------------------------------------------------------
 *
 *   Toda query DEBE filtrar por `company_id`. El service asigna
 *   `customer.company_id := req.user.company_id`; nunca acepta override del
 *   payload.
 *
 * --------------------------------------------------------------------------
 * `balance` — invariante de mutación
 * --------------------------------------------------------------------------
 *
 *   Columna SIGNED:
 *     - `> 0`: la company le debe dinero al cliente (anticipo, devolución).
 *     - `< 0`: el cliente le debe a la company (venta a crédito impaga).
 *
 *   Mutación EXCLUSIVA en las fases siguientes (6 ventas/créditos, 8 notas,
 *   9 pagos). El create en Fase 4 lo inicializa a 0; el DTO de update NO lo
 *   acepta. Cualquier intento de poner balance arbitrario desde el cliente
 *   es strippeado por `whitelist: true` del ValidationPipe global.
 */
@Entity('customers')
@Check('chk_customers_name_not_empty', 'length(btrim(name)) > 0')
@Check('CK_customers_points_nonneg', 'points >= 0')
export class Customer {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  /**
   * Tenant al que pertenece el cliente. Asignado por el service desde
   * `req.user.company_id`; nunca aceptado del payload.
   */
  @Index('idx_customers_company_id')
  @Column({ type: 'bigint', nullable: false })
  company_id!: string;

  @ManyToOne(() => Company, {
    onDelete: 'RESTRICT',
    onUpdate: 'CASCADE',
    nullable: false,
  })
  @JoinColumn({ name: 'company_id' })
  company!: Company;

  @Column({
    type: 'enum',
    enum: PersonType,
    enumName: 'person_type',
    default: PersonType.INDIVIDUAL,
  })
  person_type!: PersonType;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  email!: string | null;

  @Column({ type: 'text', nullable: true })
  phone!: string | null;

  @Column({ type: 'text', nullable: true })
  doc_number!: string | null;

  @Column({ type: 'text', nullable: true })
  address!: string | null;

  /**
   * FK opcional a `customer_categories`. Categoría ESPECIAL del cliente
   * (p. ej. "Cliente Redes Sociales"). Capacidad cloud-only. La columna y la
   * FK las crea la migración `1747012640000-create-customer-categories-table`.
   *
   * ON DELETE SET NULL — borrar físicamente la categoría desliga al cliente
   * sin romperlo. El archive (soft-delete) deja la asociación intacta.
   */
  @Column({ type: 'bigint', nullable: true })
  category_id!: string | null;

  @ManyToOne(() => CustomerCategory, {
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
    nullable: true,
  })
  @JoinColumn({ name: 'category_id' })
  category!: CustomerCategory | null;

  /** No es columna: la llena `AttachCustomerTagsAction` desde `customer_tags`. */
  tags?: TagRef[];

  // --------------------------------------------------------------------------
  // Identidad fiscal (Facturación Electrónica) — CLOUD-ONLY.
  // --------------------------------------------------------------------------
  //   Campos que APIDIAN exige en el objeto `customer` del payload de factura.
  //   Los ids referencian catálogos que viven en el API externo (APIDIAN), NO
  //   en pos_api: aquí solo se guarda la elección del usuario. Todos NULL: la FE
  //   es opt-in por negocio. `type_organization_id` no se persiste — se deriva
  //   de `person_type` al armar el payload. Ausentes en el shape de PlacePos
  //   local (paridad suspendida; el offline no factura).

  /** Ref a `type_document_identifications` de APIDIAN (CC, NIT, CE…). */
  @Column({ type: 'integer', nullable: true })
  type_document_identification_id!: number | null;

  /** Dígito de verificación DIAN (solo NIT). Calculado desde el documento. */
  @Column({ type: 'varchar', length: 1, nullable: true })
  dv!: string | null;

  /** Ref a `type_regimes` de APIDIAN (Responsable / No responsable de IVA). */
  @Column({ type: 'integer', nullable: true })
  type_regime_id!: number | null;

  /** Ref a `type_liabilities` de APIDIAN (responsabilidad tributaria). */
  @Column({ type: 'integer', nullable: true })
  type_liability_id!: number | null;

  /** Ref a `municipalities` de APIDIAN (municipio del adquirente). */
  @Column({ type: 'integer', nullable: true })
  municipality_id!: number | null;

  /** Matrícula mercantil del adquirente (texto libre, opcional). */
  @Column({ type: 'text', nullable: true })
  merchant_registration!: string | null;

  /**
   * SIGNED. Ver JSDoc del header. Mutación solo en fases 6/8/9.
   */
  @Column({
    type: 'numeric',
    precision: 15,
    scale: 2,
    default: 0,
    transformer: NumericTransformer,
  })
  balance!: number;

  /**
   * Soft-delete capability cloud. PlacePos local no archiva customers; el
   * frontend ignora este campo.
   */
  @Column({ type: 'boolean', default: false })
  is_archived!: boolean;

  /**
   * Saldo de anticipos del cliente (dinero recibido por adelantado, NO ligado
   * todavía a una venta). Campo DEDICADO — distinto de `balance` por decisión
   * del contrato `CONTRACT_customer_advance_archive.md`.
   *
   * Invariante: `>= 0`. Solo se MUTA (suma) dentro de la creación de un
   * anticipo (`POST /customers/:id/advances`), con Big.js, dentro de la
   * transacción atómica que también registra el ingreso de dinero. Nunca
   * negativo. No se acepta desde ningún DTO público.
   */
  @Column({
    type: 'numeric',
    precision: 15,
    scale: 2,
    default: 0,
    transformer: NumericTransformer,
  })
  advance_balance!: number;

  /**
   * Saldo de PUNTOS acumulados del cliente — espejo de
   * `placepos/src/main/database/entities/Customer.ts → points`.
   *
   * Invariante: nunca negativo (`CK_customers_points_nonneg`). Solo se MUTA
   * dentro del modelo RECOMPUTE idempotente (`recomputeSalePoints`) que ajusta
   * el saldo por el DELTA de puntos que la venta DEBERÍA otorgar según su
   * estado actual (total + notas − crédito). El canje queda FUERA de alcance
   * en esta fase. No se acepta desde ningún DTO público.
   */
  @Column({ type: 'integer', default: 0 })
  points!: number;

  /**
   * Snapshot del `full_name` del actor (User u Employee) que creó al cliente.
   * Texto congelado al momento de creación.
   */
  @Column({ type: 'text', nullable: true })
  created_by!: string | null;

  /**
   * ID del actor creador. Sin FK formal — campo informacional. Mapeado como
   * `string | null` porque pg devuelve bigint como string.
   */
  @Column({ type: 'bigint', nullable: true })
  created_by_id!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
