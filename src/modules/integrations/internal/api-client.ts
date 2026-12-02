import type { ApiKeyScope } from './api-key-scopes';

/**
 * Identidad de un tercero autenticado con API key. La cuelga `ApiKeyGuard` en
 * `request.api_client`. El `company_id` sale SIEMPRE de la key: ningún
 * parámetro de la petición puede elegir el negocio.
 */
export interface ApiClient {
  api_key_id: number;
  company_id: number;
  key_id: string;
  scopes: ApiKeyScope[];
}

export type RequestWithApiClient = { api_client?: ApiClient };
