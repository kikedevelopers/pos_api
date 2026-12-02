import { Section, Text } from '@react-email/components';
import type { JSX } from 'react';

import { EmailLayout } from './components/EmailLayout';
import { theme, text } from './components/theme';

export type ApiKeyActivityKind = 'created' | 'rotated' | 'revoked' | 'ips_updated';

export interface ApiKeyActivityEmailProps {
  kind: ApiKeyActivityKind;
  company_name: string;
  key_name: string;
  /** `ppk_live_<key_id>_••••<hint>`: identifica la key sin revelarla. */
  masked_key: string;
  /** Momento del cambio, ya formateado en hora de Colombia. */
  occurred_at_label: string;
}

const TITLES: Record<ApiKeyActivityKind, string> = {
  created: 'Se creó una API key',
  rotated: 'Se rotó una API key',
  revoked: 'Se revocó una API key',
  ips_updated: 'Cambiaron las IPs de una API key',
};

export const apiKeyActivitySubject = (kind: ApiKeyActivityKind, company_name: string): string =>
  `${TITLES[kind]} de ${company_name} en PlacePOS`;

/**
 * Aviso de seguridad: alguien con acceso de dueño emitió, rotó, revocó o cambió
 * las IPs de una credencial que da acceso al inventario del negocio a un
 * tercero. Igual que el aviso de contraseña, es la alarma de quien NO lo hizo.
 */
export const ApiKeyActivityEmail = ({
  kind,
  company_name,
  key_name,
  masked_key,
  occurred_at_label,
}: ApiKeyActivityEmailProps): JSX.Element => (
  <EmailLayout
    preview={`${TITLES[kind]} · ${company_name}`}
    footerNote="Recibes este mensaje porque eres el dueño de este negocio en PlacePOS y cambió una de sus API keys de integración."
  >
    <Text style={{ ...text.eyebrow, color: theme.color.brand3, marginBottom: '14px' }}>
      Integraciones
    </Text>

    <Text style={{ ...text.title, color: theme.color.fg }}>{TITLES[kind]}.</Text>

    <Text style={{ ...text.body, color: theme.color.fgMuted, marginTop: '18px' }}>
      En <strong style={{ color: theme.color.fg }}>{company_name}</strong>, la key{' '}
      <strong style={{ color: theme.color.fg }}>«{key_name}»</strong> ({masked_key}) el{' '}
      <strong style={{ color: theme.color.fg }}>{occurred_at_label}</strong>.
    </Text>

    <Section
      style={{
        backgroundColor: theme.color.surface2,
        border: `1px solid ${theme.color.line}`,
        borderRadius: theme.radius.box,
        padding: '16px 18px',
        marginTop: '26px',
      }}
    >
      <Text style={{ ...text.small, color: theme.color.fg, fontWeight: 600 }}>¿No fuiste tú?</Text>
      <Text style={{ ...text.small, color: theme.color.fgMuted, marginTop: '6px' }}>
        Entra a PlacePOS → Configuraciones → Integraciones y revoca la key de inmediato. Luego
        cambia tu contraseña y escríbenos por WhatsApp al +57 311 732 3107.
      </Text>
    </Section>
  </EmailLayout>
);

ApiKeyActivityEmail.PreviewProps = {
  kind: 'created',
  company_name: 'Esencia & Grano',
  key_name: 'Tienda en línea',
  masked_key: 'ppk_live_8fQ2kLmN0pR4sT6v_••••a1B2',
  occurred_at_label: '11/11/2026 a las 03:41 PM',
} satisfies ApiKeyActivityEmailProps;

export default ApiKeyActivityEmail;
