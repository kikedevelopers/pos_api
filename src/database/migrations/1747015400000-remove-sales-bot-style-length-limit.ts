import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * La forma de vender del agente (saludo, asesoría y cierre) deja de tener tope
 * de 500 caracteres: el dueño la describe con el detalle que quiera.
 */
export class RemoveSalesBotStyleLengthLimit1747015400000 implements MigrationInterface {
  name = 'RemoveSalesBotStyleLengthLimit1747015400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "sales_bot_settings"
        DROP CONSTRAINT IF EXISTS "chk_sales_bot_settings_style_len"
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // NOT VALID: repone el tope para lo que se escriba después, sin recortar ni
    // fallar por los textos largos que ya estén guardados.
    await queryRunner.query(`
      ALTER TABLE "sales_bot_settings"
        ADD CONSTRAINT "chk_sales_bot_settings_style_len" CHECK (
          length("greeting_style") <= 500
          AND length("selling_style") <= 500
          AND length("closing_style") <= 500
        ) NOT VALID
    `);
  }
}
