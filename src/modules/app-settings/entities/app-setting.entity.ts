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

import { Company } from '@/modules/companies/entities/company.entity';

/**
 * Claves de settings que PlacePos local conoce. Las mantenemos como constantes
 * tipadas para que el cliente y el servicio acuerden el namespace sin enums
 * rígidos (PlacePos los maneja como strings sueltos en `app-settings.routes.ts`).
 *
 * Si en el futuro se añade una clave nueva (`tax_rate`, etc.), se agrega aquí.
 * No usamos enum Postgres porque las claves crecen sin migración.
 */
export const APP_SETTING_KEYS = {
  APP_COLOR_MODE: 'app_color_mode',
  POS_MARGINS_ENABLED: 'pos_margins_enabled',
  POS_MARGINS: 'pos_margins',
  STRICT_INVENTORY_CONTROL: 'strict_inventory_control',
  // Incluir los pedidos (ticket_type = 'ORDER') en los INGRESOS del informe de
  // ventas y como sub-línea de facturación en Finanzas. NO afecta caja/recaudo
  // ni la ganancia cobrada canónica. Default false (comportamiento actual).
  INCLUDE_ORDERS_IN_REPORTS: 'include_orders_in_reports',
  // Mostrar TODOS los productos base (parent_id IS NULL) en el buscador de
  // compras, saltándose la validación de `is_purchasable`. Aditivo: nunca
  // esconde lo que ya aparecía. Default false (comportamiento actual).
  SHOW_ALL_BASE_PRODUCTS_IN_PURCHASES: 'show_all_base_products_in_purchases',
  // Mostrar la barra de progreso de la CUOTA DIARIA en el POS. Solo la ven los
  // admins (owner o empleado con rol admin, vía canAccessSettings). Default
  // false: la barra viene oculta hasta que un admin la active.
  SHOW_DAILY_QUOTA_BAR: 'show_daily_quota_bar',
  // VARIANTES DE PRODUCTO (colores, tallas...). Con el flag apagado (default:
  // fila ausente ⇒ false) las variantes quedan SUSPENDIDAS por completo: el
  // formulario no las muestra, el POS no las pide y el motor de inventario no
  // las mueve (el producto se sigue vendiendo con su stock total).
  ENABLE_PRODUCT_VARIANTS: 'enable_product_variants',
  // Ventana de Cobro de Pedido — visibilidad de medios de pago del POS.
  //   - `enable_credit_payment`: muestra la tarjeta "Crédito". Default TRUE
  //     (fila ausente ⇒ crédito visible, comportamiento histórico).
  //   - `enable_third_party_loan`: habilita "Préstamo a Tercero" (ORDER→LOAN).
  //     Default FALSE. El backend lo revalida contra la BD (fail-closed) en
  //     `POST /sales/:id/loan` — no se confía en el front (SPA rancio).
  ENABLE_CREDIT_PAYMENT: 'enable_credit_payment',
  ENABLE_THIRD_PARTY_LOAN: 'enable_third_party_loan',
  // Sistema de PUNTOS de cliente (paridad PlacePos `customerPointsSettings`).
  // 3 keys: flag + base de pesos + puntos por base.
  CUSTOMER_POINTS_ENABLED: 'customer_points_enabled',
  CUSTOMER_POINTS_PESO_BASE: 'customer_points_peso_base',
  CUSTOMER_POINTS_PER_BASE: 'customer_points_per_base',
  // TURNOS de pedido (solo modo restaurante). Contador cíclico estilo
  // consecutivo que se asigna al crear un ORDER y se imprime en un 2º ticket.
  //   - `turnos_enabled`  (`'true'` | `'false'`). Default false.
  //   - `turnos_max`      tope del ciclo (1..99). Al superarlo reinicia en 1.
  //   - `turnos_counter`  último turno asignado (0 = aún ninguno). Se incrementa
  //     ATÓMICAMENTE dentro de la transacción de creación del pedido.
  TURNOS_ENABLED: 'turnos_enabled',
  TURNOS_MAX: 'turnos_max',
  TURNOS_COUNTER: 'turnos_counter',
  // Espacios para diligenciar A MANO en el ticket térmico impreso (entre el
  // TOTAL y el "Gracias por su compra"). Independientes entre sí:
  //   - `*_enabled`       (`'true'` | `'false'`). Default false (fila ausente
  //     ⇒ el ticket sale como siempre).
  //   - `*_ticket_types`  JSON array con los tipos de ticket donde aparece
  //     (`SALE` | `ORDER` | `CREDIT`). Default: todos.
  TICKET_OBSERVATIONS_SPACE_ENABLED: 'ticket_observations_space_enabled',
  TICKET_OBSERVATIONS_SPACE_TICKET_TYPES: 'ticket_observations_space_ticket_types',
  TICKET_SIGNATURE_SPACE_ENABLED: 'ticket_signature_space_enabled',
  TICKET_SIGNATURE_SPACE_TICKET_TYPES: 'ticket_signature_space_ticket_types',
} as const;

export type AppSettingKey = (typeof APP_SETTING_KEYS)[keyof typeof APP_SETTING_KEYS];

/**
 * `app_settings` — Settings clave-valor per-company.
 *
 * Invariantes:
 *   - `UNIQUE(company_id, key)` (migración) — una sola row por (tenant, key).
 *   - `key` no puede ser cadena en blanco (CHECK).
 *
 * Multi-tenancy: toda query filtra por `company_id`. El service asigna
 * `app_setting.company_id := req.user.company_id`; nunca acepta override.
 */
@Entity('app_settings')
@Check('chk_app_settings_key_not_empty', 'length(btrim(key)) > 0')
export class AppSetting {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Index('idx_app_settings_company_id')
  @Column({ type: 'bigint', nullable: false })
  company_id!: string;

  @ManyToOne(() => Company, {
    onDelete: 'RESTRICT',
    onUpdate: 'CASCADE',
    nullable: false,
  })
  @JoinColumn({ name: 'company_id' })
  company!: Company;

  @Column({ type: 'text' })
  key!: string;

  @Column({ type: 'text' })
  value!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
