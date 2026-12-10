import * as Joi from 'joi';

/**
 * Placeholder del `.env.example`. Joi lo rechaza explícitamente en
 * `NODE_ENV=production` para que un deploy con el valor por defecto del
 * archivo de ejemplo falle al arrancar en vez de quedarse silenciosamente
 * con un secret conocido.
 */
const JWT_SECRET_PLACEHOLDER = 'REPLACE_ME_WITH_OPENSSL_RAND_BASE64_48';

/**
 * Esquema de validación de variables de entorno.
 * Si alguna variable falta o es inválida, la aplicación falla al arrancar.
 */
export const validationSchema = Joi.object({
  // Aplicación
  NODE_ENV: Joi.string()
    .valid('development', 'test', 'staging', 'production')
    .default('development'),
  PORT: Joi.number().integer().min(1).max(65535).default(3000),
  // Por defecto string vacío: el cliente PlacePos consume el API en raíz.
  // `allow('')` es necesario porque Joi por defecto rechaza strings vacíos.
  API_PREFIX: Joi.string().allow('').default(''),
  LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'info', 'debug', 'trace').default('info'),

  // Base de datos
  DB_HOST: Joi.string().hostname().required(),
  DB_PORT: Joi.number().integer().min(1).max(65535).default(5432),
  DB_USERNAME: Joi.string().required(),
  DB_PASSWORD: Joi.string().allow('').required(),
  DB_NAME: Joi.string().required(),
  DB_SYNCHRONIZE: Joi.boolean().default(false),
  DB_LOGGING: Joi.boolean().default(false),
  DB_SSL: Joi.boolean().default(false),

  // Throttling
  THROTTLE_TTL: Joi.number().integer().min(1).default(60000),
  THROTTLE_LIMIT: Joi.number().integer().min(1).default(100),

  // Trust proxy — # de hops a confiar tras un LB/reverse proxy. 0 = sin proxy.
  // También se aceptan booleanos y los keywords de Express
  // ('loopback' | 'linklocal' | 'uniquelocal').
  TRUST_PROXY: Joi.alternatives()
    .try(
      Joi.number().integer().min(0).max(10),
      Joi.boolean(),
      Joi.string().valid('loopback', 'linklocal', 'uniquelocal'),
    )
    .default(0),

  // Swagger
  SWAGGER_ENABLED: Joi.boolean().default(true),

  // Base pública de la página de activación de cuenta (`/activar`). Es lo que
  // se pone en el botón del correo de bienvenida. Vacío = la landing.
  ACTIVATION_BASE_URL: Joi.string().allow('').default(''),

  // CORS
  CORS_ORIGINS: Joi.string().default(''),

  // JWT / Auth
  // - `min(64)`: 64 chars resisten brute force razonablemente (mínimo
  //    recomendado: 256 bits ~ 43 base64url chars; subimos a 64 por margen).
  // - en `NODE_ENV=production` rechazamos el placeholder del `.env.example`
  //    para que un deploy descuidado falle al arrancar en vez de aceptar un
  //    secret de dominio público.
  JWT_SECRET: Joi.string()
    .min(64)
    .required()
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.string().disallow(JWT_SECRET_PLACEHOLDER),
    }),
  JWT_EXPIRES_OWNER: Joi.string().default('7d'),
  JWT_EXPIRES_EMPLOYEE: Joi.string().default('1d'),
  // Portal de facturación de la landing. Mucho más corto que el de la app: se
  // emite en un navegador (a veces prestado) y solo sirve para ver y cambiar el
  // plan, así que una sesión de una semana ahí no le hace un favor a nadie.
  JWT_EXPIRES_PORTAL: Joi.string().default('12h'),

  // Firma asimétrica para endpoints /admin/* (paneles externos, p.ej.
  // kdevs-admin). Clave pública Ed25519 en base64 (SPKI). Vacío = deshabilita
  // esos endpoints firmados. `ADMIN_SIGNATURE_MAX_SKEW_MS` = ventana anti-replay.
  ADMIN_SIGNING_PUBLIC_KEY: Joi.string().allow('').default(''),
  ADMIN_SIGNATURE_MAX_SKEW_MS: Joi.number().integer().min(1000).default(300000),

  // Firma asimétrica para endpoints /superadmin/* (panel kdevs-admin). PAR
  // DEDICADO, distinto del de /admin/*. Clave pública Ed25519 en base64 (SPKI);
  // la privada vive SOLO en el navegador del superadmin. Vacío = deshabilita
  // los endpoints /superadmin/*. `SUPERADMIN_SIGNATURE_MAX_SKEW_MS` = ventana
  // anti-replay dedicada (más corta: cubre el borrado total de tenant).
  SUPERADMIN_SIGNING_PUBLIC_KEY: Joi.string().allow('').default(''),
  SUPERADMIN_SIGNATURE_MAX_SKEW_MS: Joi.number().integer().min(1000).default(120000),

  // Respaldos de la BD hacia Google Cloud Storage (módulo /backups/*). Sin
  // bucket el módulo queda deshabilitado (503). Las credenciales admiten JSON
  // en línea o ruta a archivo; vacías = credenciales por defecto del entorno.
  GCS_BACKUP_BUCKET: Joi.string().allow('').default(''),
  GCS_BACKUP_PREFIX: Joi.string().allow('').default('backups'),
  GCS_CREDENTIALS_JSON: Joi.string().allow('').default(''),
  GCS_CREDENTIALS_FILE: Joi.string().allow('').default(''),
  GCS_PROJECT_ID: Joi.string().allow('').default(''),
  // auto = ADC en producción (identidad de la VM), archivo/JSON en local.
  GCS_CREDENTIALS_MODE: Joi.string().valid('auto', 'adc', 'file', 'json').default('auto'),
  // Respaldo automático diario (medianoche, hora Colombia). 'false' lo apaga.
  BACKUP_CRON_ENABLED: Joi.boolean().default(true),
  // Ruta del binario pg_dump; vacío = se busca en el PATH del proceso.
  PG_DUMP_BIN: Joi.string().allow('').default(''),
  BACKUP_TIMEOUT_MS: Joi.number().integer().min(10000).default(600000),
  // Retención: nunca puede haber más de este número de respaldos en el bucket.
  BACKUP_MAX_FILES: Joi.number().integer().min(1).max(365).default(7),

  // ---------- Imágenes de items del inventario ----------
  // Bucket y carpeta donde viven las fotos de productos. El bucket cae por
  // defecto al de respaldos (mismo proyecto, misma identidad).
  GCS_INVENTORY_BUCKET: Joi.string().allow('').default(''),
  GCS_INVENTORY_PREFIX: Joi.string().allow('').default('inventory_items'),
  // Tope de peso de la imagen (MB). El front valida el mismo número.
  PRODUCT_IMAGE_MAX_MB: Joi.number().positive().max(25).default(2),
  // Vigencia de la URL firmada. DEBE superar al TTL del caché para que una URL
  // cacheada nunca llegue vencida al navegador.
  PRODUCT_IMAGE_SIGNED_URL_TTL_S: Joi.number().integer().min(300).max(604800).default(86400),
  // Cuánto vive una URL firmada en memoria antes de volver a firmarse.
  PRODUCT_IMAGE_CACHE_TTL_S: Joi.number().integer().min(60).max(86400).default(21600),
  // Días que la imagen sobrevive en el bucket tras archivar el producto.
  PRODUCT_IMAGE_RETENTION_DAYS: Joi.number().integer().min(1).max(365).default(7),

  // PlacePOS IA (Google Gemini). Sin `GEMINI_API_KEY` el módulo /ai queda
  // deshabilitado (503) — la app cliente lo detecta y muestra el aviso.
  GEMINI_API_KEY: Joi.string().allow('').default(''),
  GEMINI_BASE_URL: Joi.string()
    .allow('')
    .default('https://generativelanguage.googleapis.com/v1beta'),
  GEMINI_DEFAULT_MODEL: Joi.string().allow('').default('gemini-flash-lite-latest'),
  // Lista separada por comas de los modelos que el cliente puede pedir.
  GEMINI_ALLOWED_MODELS: Joi.string().allow('').default(''),
  GEMINI_TEMPERATURE: Joi.number().min(0).max(2).default(0.7),
  GEMINI_MAX_OUTPUT_TOKENS: Joi.number().integer().min(256).max(32768).default(4096),
  GEMINI_REQUEST_TIMEOUT_MS: Joi.number().integer().min(5000).max(600000).default(120000),
  GEMINI_MAX_TOOL_ROUNDS: Joi.number().integer().min(0).max(10).default(4),

  // IA con la cuenta del negocio: secreto para cifrar (AES-256-GCM) las API
  // keys que conectan los negocios. Vacío = no se pueden conectar cuentas (el
  // resto sigue igual). Mín. 32 caracteres. NO cambiarlo: las llaves guardadas
  // dejarían de descifrarse y esos negocios volverían a la IA de PlacePOS.
  AI_KEYS_ENCRYPTION_SECRET: Joi.string().allow('').default(''),

  // Place como VENDEDOR en canales de chat (Telegram hoy). Módulo aislado del
  // asistente del dueño. Sin `SALES_BOT_ENABLED=true` + token, el poller no
  // arranca y el módulo queda inerte.
  SALES_BOT_ENABLED: Joi.string().valid('true', 'false').default('false'),
  SALES_BOT_COMPANY_ID: Joi.string().allow('').default(''),
  SALES_BOT_MODEL: Joi.string().allow('').default(''),
  SALES_BOT_TEMPERATURE: Joi.number().min(0).max(2).default(0.8),
  SALES_BOT_MAX_OUTPUT_TOKENS: Joi.number().integer().min(256).max(32768).default(2048),
  SALES_BOT_MAX_TOOL_ROUNDS: Joi.number().integer().min(0).max(10).default(6),
  // Razonamiento BAJO del vendedor. Con tools el modelo rechaza 0 → mínimo 1.
  SALES_BOT_THINKING_BUDGET: Joi.number().integer().min(0).max(24576).default(128),
  SALES_BOT_TELEGRAM_TOKEN: Joi.string().allow('').default(''),
  SALES_BOT_TELEGRAM_POLL_INTERVAL_MS: Joi.number().integer().min(300).max(60000).default(1500),
  SALES_BOT_TELEGRAM_LONG_POLL_TIMEOUT_SEC: Joi.number().integer().min(0).max(50).default(30),
  SALES_BOT_TELEGRAM_OWNER_CHAT_ID: Joi.string().allow('').default(''),

  // Notificaciones push de la PWA (Web Push). Sin las dos llaves, el envío
  // queda apagado y la PWA no ofrece activarlas.
  VAPID_PUBLIC_KEY: Joi.string().allow('').default(''),
  VAPID_PRIVATE_KEY: Joi.string().allow('').default(''),
  VAPID_SUBJECT: Joi.string().allow('').default('mailto:soporte@kikedevs.com'),

  // API de integraciones para terceros. Sin pepper la API queda apagada (503).
  // Si se define, mínimo 32 caracteres: `openssl rand -base64 48`.
  INTEGRATIONS_API_KEY_PEPPER: Joi.string().allow('').min(32).default(''),
  INTEGRATIONS_RATE_LIMIT_PER_MINUTE: Joi.number().integer().min(1).max(10000).default(60),
  INTEGRATIONS_MAX_FAILED_AUTH_PER_IP: Joi.number().integer().min(1).max(1000).default(10),
  INTEGRATIONS_FAILED_AUTH_WINDOW_MS: Joi.number()
    .integer()
    .min(1000)
    .max(86400000)
    .default(900000),
  INTEGRATIONS_USAGE_RETENTION_DAYS: Joi.number().integer().min(1).max(3650).default(90),

  // ---------------------------------------------------------------------------
  // Correo saliente (módulo `mail`)
  // ---------------------------------------------------------------------------
  // Proveedor activo. Vacío = se resuelve solo: `resend` si hay API key,
  // `smtp` si hay host, y `log` (escribe el correo en el log, no lo envía) si
  // no hay nada. Añadir un proveedor = añadir su valor aquí y su driver.
  MAIL_DRIVER: Joi.string().valid('resend', 'smtp', 'log', '').default(''),
  // Remitente por defecto: `Nombre <correo@dominio>`. En producción el dominio
  // DEBE estar verificado en el proveedor o ningún correo saldrá.
  MAIL_FROM: Joi.string().allow('').default(''),
  MAIL_REPLY_TO: Joi.string().allow('').default(''),
  MAIL_TIMEOUT_MS: Joi.number().integer().min(1000).max(120000).default(15000),
  // Base pública de los assets del correo (el logo). Vacío = la landing.
  MAIL_ASSETS_BASE_URL: Joi.string().allow('').default(''),
  // URL exacta del logo. Vacío = <assets>/logo-email.png.
  MAIL_LOGO_URL: Joi.string().allow('').default(''),

  // Resend (producción).
  RESEND_API_KEY: Joi.string().allow('').default(''),
  RESEND_BASE_URL: Joi.string().allow('').default('https://api.resend.com'),

  // SMTP genérico (Mailtrap en desarrollo, o cualquier servidor SMTP).
  SMTP_HOST: Joi.string().allow('').default(''),
  SMTP_PORT: Joi.number().integer().min(1).max(65535).default(2525),
  SMTP_USERNAME: Joi.string().allow('').default(''),
  SMTP_PASSWORD: Joi.string().allow('').default(''),
  // Vacío = se deduce del puerto (465 → TLS implícito, resto → STARTTLS).
  // `allow('')` es imprescindible: el `.env.example` documenta el valor vacío
  // como "dedúcelo", y sin esto copiar el ejemplo impide arrancar el servidor.
  SMTP_SECURE: Joi.boolean().allow('').optional(),

  // Facturación Electrónica (APIDIAN). Solo consumo de catálogos + delegación;
  // pos_api no firma ni envía a la DIAN. Vacío = localhost del docker-compose.
  FE_API_BASE_URL: Joi.string().allow('').default('http://127.0.0.1:8081/api'),
  FE_API_TIMEOUT_MS: Joi.number().integer().min(1000).max(120000).default(10000),
  FE_CATALOG_CACHE_TTL_S: Joi.number().integer().min(60).max(604800).default(86400),

  // Cobro de la suscripción con Wompi (módulo `billing`). Sin llaves el API
  // arranca igual y el portal responde "pagos no disponibles": no se bloquea
  // el resto del sistema por la pasarela.
  WOMPI_ENVIRONMENT: Joi.string().valid('sandbox', 'production').default('sandbox'),
  WOMPI_PRIVATE_KEY: Joi.string().allow('').default(''),
  WOMPI_EVENTS_SECRET: Joi.string().allow('').default(''),
  WOMPI_API_TIMEOUT_MS: Joi.number().integer().min(1000).max(60000).default(15000),
  BILLING_RETURN_URL: Joi.string().allow('').default(''),
  BILLING_ALERT_EMAILS: Joi.string().allow('').default(''),
  BILLING_RECONCILE_ENABLED: Joi.boolean().default(true),
});
