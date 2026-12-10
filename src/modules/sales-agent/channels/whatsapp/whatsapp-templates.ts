/**
 * Plantillas que PlacePOS crea en la cuenta de cada negocio. Meta solo permite
 * escribir texto libre dentro de las 24 h siguientes a un mensaje del contacto;
 * fuera de esa ventana el ticket y el aviso al dueño salen con estas.
 */
export const TEMPLATE_LANGUAGE = 'es';
export const TICKET_TEMPLATE = 'placepos_comprobante';
export const OWNER_NOTICE_TEMPLATE = 'placepos_aviso_negocio';

/** Texto que acompaña el comprobante (el mismo que se enviaba por QR). */
export const TICKET_CAPTION = 'Gracias por su compra';

/** PNG mínimo válido: Meta exige un archivo de ejemplo para la cabecera de imagen. */
export const TICKET_SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

export const ticketTemplate = (headerHandle: string): Record<string, unknown> => ({
  name: TICKET_TEMPLATE,
  language: TEMPLATE_LANGUAGE,
  category: 'UTILITY',
  components: [
    { type: 'HEADER', format: 'IMAGE', example: { header_handle: [headerHandle] } },
    { type: 'BODY', text: 'Gracias por su compra. Adjuntamos el comprobante de su pedido.' },
  ],
});

export const ownerNoticeTemplate = (): Record<string, unknown> => ({
  name: OWNER_NOTICE_TEMPLATE,
  language: TEMPLATE_LANGUAGE,
  category: 'UTILITY',
  components: [
    {
      type: 'BODY',
      text: 'Hay una novedad en tu negocio: {{1}}. Revisa los detalles en PlacePOS.',
      example: { body_text: [['Nuevo pedido de María por $45.000']] },
    },
  ],
});

/** Meta no admite saltos de línea, tabs ni espacios seguidos en una variable. */
export const toTemplateParameter = (text: string, max = 600): string => {
  const flat = text.replace(/[*_~`]/g, '').replace(/\s*\n+\s*/g, ' · ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
