import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * La ventana de 24 h se anota por cliente. Los que usan nombre de usuario se
 * identifican con un BSUID (hasta ~135 caracteres), que no cabía en 20.
 */
export class WidenWhatsappWindowPhone1747015500000 implements MigrationInterface {
  name = 'WidenWhatsappWindowPhone1747015500000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "whatsapp_contact_windows" ALTER COLUMN "phone" TYPE varchar(160)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Las ventanas duran 24 h: las de BSUID se descartan antes de volver a 20.
    await queryRunner.query(`
      DELETE FROM "whatsapp_contact_windows" WHERE length("phone") > 20
    `);
    await queryRunner.query(`
      ALTER TABLE "whatsapp_contact_windows" ALTER COLUMN "phone" TYPE varchar(20)
    `);
  }
}
