import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { APP_TIMEZONE, dayjs } from '@/common/utils/dayjs';
import type { ApiKeyActivityKind } from '@/modules/mail/emails/api-key-activity';
import { MailService } from '@/modules/mail/mail.service';
import { renderApiKeyActivityEmail } from '@/modules/mail/templates/template-catalog';

export interface ApiKeyActivityInput {
  kind: ApiKeyActivityKind;
  company_id: number;
  actor_user_id: number;
  key_name: string;
  masked_key: string;
}

/**
 * Avisa por correo al dueño de cada cambio en sus API keys. NUNCA LANZA: la
 * operación ya se hizo cuando esto corre; un proveedor de correo caído no
 * puede convertirla en error. El fallo se registra como ERROR porque este
 * correo es la alarma de quien no hizo el cambio.
 */
@Injectable()
export class ApiKeyActivityNotifierService {
  private readonly logger = new Logger(ApiKeyActivityNotifierService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly mailService: MailService,
  ) {}

  async notify(input: ApiKeyActivityInput): Promise<boolean> {
    if (!this.mailService.isEnabled()) {
      this.logger.warn('Sin proveedor de correo: no se avisó de la actividad de la API key.');
      return false;
    }
    try {
      const rows = await this.dataSource.query<Array<{ email: string; company_name: string }>>(
        `SELECT u.email AS email, c.name AS company_name
           FROM users u, companies c
          WHERE u.id = $1 AND c.id = $2
          LIMIT 1`,
        [String(input.actor_user_id), String(input.company_id)],
      );
      const row = rows[0];
      if (!row?.email) {
        return false;
      }
      const email = await renderApiKeyActivityEmail({
        kind: input.kind,
        company_name: row.company_name,
        key_name: input.key_name,
        masked_key: input.masked_key,
        occurred_at_label: dayjs().tz(APP_TIMEZONE).format('DD/MM/YYYY [a las] hh:mm A'),
      });
      await this.mailService.send({
        to: row.email,
        subject: email.subject,
        html: email.html,
        text: email.text,
      });
      return true;
    } catch (error) {
      this.logger.error(
        `No se pudo avisar de la actividad de la API key (${input.kind}) al usuario ${
          input.actor_user_id
        }: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
}
