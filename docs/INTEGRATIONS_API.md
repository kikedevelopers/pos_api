# API de integraciones (terceros)

API de **solo lectura** para que un sistema externo (tienda en línea, marketplace,
ERP) consuma el inventario de **un** negocio de PlacePOS. Módulo:
`src/modules/integrations`.

## Modelo de seguridad

| Capa | Qué hace |
| --- | --- |
| **API key por negocio** | `ppk_<env>_<key_id>_<secret>`. Una key ve SOLO el negocio que la emitió; una sucursal emite las suyas. El negocio sale de la key, nunca de la petición. |
| **Secreto con hash** | En BD solo queda `HMAC-SHA256(pepper, key_id.secret)`. Sin `INTEGRATIONS_API_KEY_PEPPER` un volcado de `api_keys` no sirve. Comparación en tiempo constante; si el `key_id` no existe igual se compara contra un hash ficticio. |
| **Mostrada una vez** | La key completa solo viaja en la respuesta de crear/rotar. |
| **IPs obligatorias** | Cada key tiene una lista de IPs/CIDR (máx. 20; nada más amplio que /16 en IPv4 ni /32 en IPv6). La IP se toma de `req.ip` con `trust proxy` (1 salto = nginx), así que `X-Forwarded-For` no se puede falsificar. |
| **Vence siempre** | 30, 90, 180 o 365 días. Rotar = key nueva + la vieja vive 24 h. |
| **Scopes** | Hoy solo `products:read`. |
| **Solo el header** | `Authorization: Bearer <key>`. Una key en la query string se rechaza (acabaría en logs). |
| **Rechazo uniforme** | Todo fallo de credencial (key mala, revocada, vencida, IP no permitida) → `401` con el MISMO mensaje. El motivo real solo lo ve el dueño en la auditoría. |
| **Límites** | `INTEGRATIONS_RATE_LIMIT_PER_MINUTE` por key (60) → `429` + `Retry-After`. `INTEGRATIONS_MAX_FAILED_AUTH_PER_IP` fallos en `INTEGRATIONS_FAILED_AUTH_WINDOW_MS` bloquean la IP (10 en 15 min). En memoria: pos_api corre en una instancia. |
| **Negocio activo** | Sin suscripción vigente, o sucursal suspendida → `403`. |
| **Lista blanca de campos** | Nunca sale costo, ganancia, margen, `updated_at`, usuarios, rutas del bucket ni ids de company (hay un test que lo garantiza). |
| **Auditoría** | `api_key_usage_events`: IP, ruta (sin query), status, motivo y latencia de cada petición con una key conocida. Se purga a los `INTEGRATIONS_USAGE_RETENTION_DAYS` (90). |
| **Step-up + aviso** | Crear, rotar o cambiar IPs exige la contraseña del dueño; cada cambio envía un correo al dueño. Revocar no pide contraseña (cortar siempre es fácil). |
| **Botón de pánico** | Cambiar `INTEGRATIONS_API_KEY_PEPPER` invalida TODAS las keys de golpe. |

Gestión: placepos → Configuraciones → **API de integración** (solo el dueño, solo cloud).
Endpoints JWT (`@Roles('owner')`): `GET/POST /integrations/api-keys`,
`POST /integrations/api-keys/:id/rotate`, `PATCH /integrations/api-keys/:id/allowed-ips`,
`POST /integrations/api-keys/:id/revoke`, `GET /integrations/api-keys/:id/usage`.

## Para el tercero

### Autenticación

```bash
curl "https://<api>/integrations/v1/products?limit=100" \
  -H "Authorization: Bearer ppk_live_XXXXXXXXXXXXXXXX_YYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYY"
```

- Guarda la key como un secreto (variable de entorno o gestor de secretos), nunca
  en el código, en el front de un navegador ni en una URL.
- Llama solo desde las IPs que registraste con el negocio.

### `GET /integrations/v1/products`

Inventario activo del negocio: cada producto **base** con sus `presentations`
anidadas (las presentaciones nunca salen sueltas). Productos archivados no salen.

| Query | Tipo | Default | Descripción |
| --- | --- | --- | --- |
| `limit` | int 1–200 | 100 | Productos base por página. |
| `starting_after` | int | — | Cursor: el `next_starting_after` de la página anterior. |

Cualquier otro parámetro → `400`.

```json
{
  "data": [
    {
      "id": 10,
      "name": "Gaseosa caja x12",
      "description": null,
      "product_type": "SIMPLE",
      "sku_code": "SKU-1",
      "bar_code": "7701234567890",
      "category": { "id": 3, "name": "Bebidas" },
      "packaging": { "id": 5, "name": "Caja x 12", "value": 12 },
      "tax_rate": { "code": "01", "name": "IVA 19%", "rate": 19 },
      "stock": 10,
      "show_in_pos": true,
      "image_url": "https://…(URL firmada y temporal)",
      "prices": [
        { "id": 41, "name": "Detal", "sale_price": 54000, "iva_percentage": 19, "taxable_base": 45378.15, "tax_amount": 8621.85 }
      ],
      "created_at": "2026-11-10T12:00:00.000Z",
      "presentations": [
        { "id": 11, "name": "Gaseosa unidad", "packaging": { "id": 6, "name": "Unidad", "value": 1 }, "stock": 120, "prices": [ … ], "…": "mismos campos del base, sin presentations" }
      ]
    }
  ],
  "has_more": true,
  "next_starting_after": 10
}
```

- `stock` está en la unidad de ESE item (su empaque): la caja dice 10, la unidad dice 120.
- Un `COMBO` trae además `components: [{ product_id, name, quantity }]` y su `stock`
  es cuántos se pueden armar con el stock de sus componentes.
- `image_url` caduca: no la guardes, vuelve a leerla.
- Recorre las páginas hasta `has_more: false`.

### Respuestas

| Status | Cuándo |
| --- | --- |
| `200` | OK. Headers `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Cache-Control: no-store`. |
| `400` | Parámetros inválidos. |
| `401` | `API key inválida o no autorizada` (key mala, revocada, vencida o IP no permitida). |
| `403` | La key no tiene el scope, o el negocio no está activo. |
| `429` | Límite de peticiones o demasiados fallos desde tu IP. Respeta `Retry-After`. |
| `503` | API deshabilitada en el servidor. |

## Rendimiento

Una consulta por página (keyset sobre `idx_products_company_active_bases` +
presentaciones por `idx_products_parent_id` + precios en `json_agg` LATERAL),
sin OFFSET y sin volver a leer `products` de todos los tenants. Medido en local
(negocio de 1.750 bases / 657 presentaciones, página de 200): **~1,5 ms** de
ejecución (antes de reestructurarla: 31 ms con seq scan).

## Pruebas

- Unitarias: `src/modules/integrations/__tests__` (token, IPs, límites,
  autenticador, guard, lista blanca, gestión, cableado).
- BD real: `test/integration-products.e2e-spec.ts` (anidado, aislamiento,
  paginación, **equivalencia con `GET /inventory`** y ciclo de vida de la key).
- HTTP completo (opt-in): `RUN_INTEGRATIONS_E2E=1 pnpm test:e2e test/integrations-api.e2e-spec.ts`.

## Fase 2 (pendiente)

Firma HMAC por petición (`timestamp + método + ruta` firmados con el secreto) para
proteger contra *replay* y keys filtradas en logs del tercero.
