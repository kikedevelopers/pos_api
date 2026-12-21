import { PATH_METADATA } from '@nestjs/common/constants';

import { SalesAgentModule } from '../sales-agent.module';

const paths = (Reflect.getMetadata('controllers', SalesAgentModule) as object[]).map(
  (controller) => Reflect.getMetadata(PATH_METADATA, controller) as string,
);

describe('rutas del agente de ventas', () => {
  it('el relay del WhatsApp por QR no está publicado', () => {
    expect(paths).not.toContain('sales-bot/whatsapp-web');
  });

  it('WhatsApp entra solo por el webhook firmado de Meta', () => {
    expect(paths).toContain('sales-bot/whatsapp/webhook');
  });
});
