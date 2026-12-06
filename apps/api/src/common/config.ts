import { z } from 'zod';

const b64Key = (minBytes: number) =>
  z.string().refine((s) => Buffer.from(s, 'base64').length >= minBytes, `Tiene que tener al menos ${minBytes} bytes en base64`);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  APP_URL: z.string().url(),
  COOKIE_DOMAIN: z.string().optional(),
  MONGODB_URI: z.string().min(1),
  JWT_SECRET: b64Key(32),
  FIELD_ENCRYPTION_KEYS: z
    .string()
    .transform((s, ctx) => {
      try {
        const keys = z.record(z.string(), b64Key(32)).parse(JSON.parse(s));
        return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, Buffer.from(v, 'base64')]));
      } catch {
        ctx.addIssue({ code: 'custom', message: 'FIELD_ENCRYPTION_KEYS tiene que ser JSON {keyId: base64}' });
        return z.NEVER;
      }
    }),
  FIELD_ENCRYPTION_ACTIVE_KEY: z.string().min(1),
  FILE_URL_SIGNING_KEY: b64Key(32),
  SMTP_URL: z.string().min(1),
  MAIL_FROM: z.string().min(1),
  UPLOADS_DIR: z.string().default('./uploads'),
  // ARCA (9.1). Las URL se sobrescriben solo para el simulador de los tests; por defecto, las del entorno elegido.
  ARCA_WSAA_URL: z.string().url().optional(),
  ARCA_WSFE_URL: z.string().url().optional(),
  ARCA_TIMEOUT_MS: z.coerce.number().int().min(100).default(20_000),
  // Cola de tareas (Agenda): cada cuánto busca trabajos. `0` = no procesa (CLI).
  // IA (10.6): valores iniciales; después se administra desde Configuración. `fake` = proveedor simulado (tests).
  LLM_PROVIDER: z.enum(['anthropic', 'fake']).default('anthropic'),
  LLM_API_KEY: z.string().min(1).optional(),
  JOBS_PROCESS_EVERY_MS: z.coerce.number().int().min(0).default(3_000),
});

export type AppConfig = z.infer<typeof schema>;

let cached: AppConfig | undefined;

/** Lee y valida las variables de entorno una sola vez. Falla al arrancar si falta algo. */
export function config(): AppConfig {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const vars = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ');
    throw new Error(`Configuración inválida:\n  ${vars}`);
  }
  if (!parsed.data.FIELD_ENCRYPTION_KEYS[parsed.data.FIELD_ENCRYPTION_ACTIVE_KEY]) {
    throw new Error('FIELD_ENCRYPTION_ACTIVE_KEY no está en FIELD_ENCRYPTION_KEYS');
  }
  cached = parsed.data;
  return cached;
}

export const isProd = () => config().NODE_ENV === 'production';
