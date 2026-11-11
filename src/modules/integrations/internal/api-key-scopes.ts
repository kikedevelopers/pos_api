/**
 * Alcances (scopes) que puede tener una API key. Una key solo puede hacer lo
 * que su scope declara; hoy la API es de SOLO LECTURA del inventario.
 *
 * Añadir un scope = sumarlo aquí y decorar el endpoint con `@ApiKeyAuth(scope)`.
 */
export const API_KEY_SCOPES = ['products:read'] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export const isApiKeyScope = (value: unknown): value is ApiKeyScope =>
  typeof value === 'string' && (API_KEY_SCOPES as readonly string[]).includes(value);
