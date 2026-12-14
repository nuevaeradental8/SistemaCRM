import { z } from 'zod';
import { objectIdSchema } from './inventory';
import { WEEKDAYS } from './sales';

// WhatsApp, agente de IA, webhooks salientes y conservación (5.19, 10, 16.7). Etapa 8.

const text = (max: number) => z.string().trim().max(max);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora inválida (HH:MM)');

// --- 10.6.1 Modelos de IA (varios proveedores) ---
export const AI_PROVIDERS = [
  ['anthropic', 'Anthropic (Claude)'],
  ['openai', 'OpenAI (ChatGPT)'],
  ['gemini', 'Google (Gemini)'],
] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number][0];
const providerKeys = AI_PROVIDERS.map(([k]) => k) as [AiProvider, ...AiProvider[]];
/** Sugerencias para el campo de modelo (se puede escribir cualquiera que ofrezca el proveedor). */
export const MODEL_EXAMPLES: Record<AiProvider, string[]> = {
  anthropic: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  openai: ['gpt-5', 'gpt-5-mini'],
  gemini: ['gemini-2.5-pro', 'gemini-2.5-flash'],
};
export const AI_USES = [
  ['chat', 'Conversación de WhatsApp'],
  ['vision', 'Lectura de comprobantes'],
  ['fast', 'Modelo rápido'],
] as const;
export type AiUse = (typeof AI_USES)[number][0];

export const aiModelSchema = z
  .object({
    provider: z.enum(providerKeys),
    model: z.string().trim().min(2).max(80).regex(/^[\w.:/-]+$/, 'Nombre de modelo inválido'),
    /** Claude: esfuerzo (no acepta temperatura). OpenAI/Gemini: temperatura donde el modelo la acepte. */
    effort: z.enum(['low', 'medium', 'high']).nullable(),
    temperature: z.number().min(0).max(2).nullable(),
    maxTokens: z.number().int().min(256).max(64_000),
    timeoutMs: z.number().int().min(5_000).max(300_000),
  })
  .strict();
export type AiModelConfig = z.infer<typeof aiModelSchema>;

export const aiSettingsSchema = z
  .object({
    models: z.object({ chat: aiModelSchema, vision: aiModelSchema, fast: aiModelSchema }).strict(),
    /** Tope mensual en dólares (estimado con los precios de abajo). null = sin tope. */
    monthlyBudgetUsd: z.number().min(0).max(100_000).nullable(),
    alertAtPct: z.number().int().min(50).max(99),
    /** Precio por millón de tokens, por modelo, para estimar el costo (10.6.6). */
    prices: z
      .array(z.object({ model: z.string().trim().min(2).max(80), inputUsdPerMTok: z.number().min(0).max(1_000), outputUsdPerMTok: z.number().min(0).max(1_000) }).strict())
      .max(30),
  })
  .strict();
export const aiKeySchema = z.object({ provider: z.enum(providerKeys), apiKey: z.string().trim().min(20, 'La clave parece incompleta').max(400) }).strict();
export const aiTestSchema = z.object({ use: z.enum(['chat', 'vision', 'fast']) }).strict();

// --- 10.6.3 Comportamiento del agente ---
export const AGENT_TOOLS = [
  ['buscar_productos', 'Buscar productos, precios y stock'],
  ['consultar_cliente', 'Consultar saldo y tope del cliente'],
  ['consultar_pedido', 'Consultar el estado de un pedido'],
  ['proximas_tandas', 'Consultar las próximas tandas'],
  ['crear_pedido', 'Crear pedidos (quedan en "nuevo")'],
  ['crear_presupuesto', 'Armar y mandar presupuestos (también a números sin cliente)'],
  ['registrar_comprobante_transferencia', 'Registrar comprobantes de transferencia'],
  ['avisar_cuando_ingrese', 'Anotar avisos de reposición'],
  ['derivar_a_humano', 'Derivar a una persona'],
] as const;
export type AgentTool = (typeof AGENT_TOOLS)[number][0];
type Day = (typeof WEEKDAYS)[number][0];
const span = z.object({ from: hhmm, to: hhmm }).strict().nullable();

export const agentSettingsSchema = z
  .object({
    enabled: z.boolean(),
    hours: z.object(Object.fromEntries(WEEKDAYS.map(([d]) => [d, span])) as Record<Day, typeof span>).strict(),
    outOfHoursMessage: text(500).min(1),
    toolsEnabled: z.object(Object.fromEntries(AGENT_TOOLS.map(([t]) => [t, z.boolean().default(true)])) as Record<AgentTool, z.ZodDefault<z.ZodBoolean>>).strict(),
    handoffKeywords: z.array(text(60).min(2)).max(30),
  })
  .strict();
export type AgentSettings = z.infer<typeof agentSettingsSchema>;

export const instructionsSchema = z.object({ text: text(8_000).min(10, 'Escribí las instrucciones') }).strict();
export const playgroundSchema = z
  .object({
    messages: z
      .array(z.object({ role: z.enum(['user', 'assistant']), text: text(2_000).min(1) }).strict())
      .min(1)
      .max(20),
    customerId: objectIdSchema.nullable(),
    /** Probar instrucciones todavía no publicadas. */
    instructions: text(8_000).optional(),
  })
  .strict();

// --- 10.6.4 WhatsApp (Meta) ---
export const TEMPLATE_KINDS = [
  ['orderConfirmed', 'Pedido confirmado'],
  ['orderDispatched', 'Pedido en camino'],
  ['documentSent', 'Envío de remito o factura'],
  ['quoteSent', 'Envío de presupuesto'],
  ['restockAvailable', 'Aviso de reposición'],
] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number][0];
const template = z.object({ name: z.string().trim().min(1).max(120).regex(/^[a-z0-9_]+$/, 'Solo minúsculas, números y guion bajo'), language: z.string().trim().min(2).max(10) }).strict().nullable();
export const whatsappSettingsSchema = z
  .object({
    phoneNumberId: z.string().trim().regex(/^\d*$/, 'Solo dígitos').max(30),
    wabaId: z.string().trim().regex(/^\d*$/, 'Solo dígitos').max(30),
    templates: z.object(Object.fromEntries(TEMPLATE_KINDS.map(([k]) => [k, template])) as Record<TemplateKind, typeof template>).strict(),
  })
  .strict();
export const whatsappSecretsSchema = z
  .object({ accessToken: z.string().trim().min(20).max(1_000).optional(), appSecret: z.string().trim().min(16).max(200).optional() })
  .strict()
  .refine((s) => s.accessToken || s.appSecret, 'Cargá el token o el App Secret');
export const testMessageSchema = z.object({ to: z.string().trim().min(8).max(20) }).strict();

// --- Conversaciones (10.5) ---
export const conversationFilterSchema = z.object({ status: z.enum(['bot', 'humano', 'cerrada', 'sin_leer']).optional(), q: text(60).optional(), customerId: objectIdSchema.optional() }).strict();
export const humanMessageSchema = z
  .object({
    text: text(4_000).optional(),
    /** Fuera de la ventana de 24 h solo se pueden mandar plantillas aprobadas. */
    template: z.enum(TEMPLATE_KINDS.map(([k]) => k) as [TemplateKind, ...TemplateKind[]]).optional(),
  })
  .strict()
  .refine((m) => !!m.text !== !!m.template, 'Escribí un mensaje o elegí una plantilla');
export const keepUntilSchema = z.object({ until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() }).strict();

// --- 10.6.5 Webhooks salientes ---
export const WEBHOOK_EVENTS = [
  'order.created',
  'order.confirmed',
  'order.dispatched',
  'order.delivered',
  'remito.issued',
  'invoice.authorized',
  'payment.registered',
  'quote.sent',
  'stock.below_min',
  'customer.over_credit_limit',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
export const webhookSchema = z
  .object({
    url: z
      .string()
      .trim()
      .max(500)
      .url('URL inválida')
      .refine((u) => u.startsWith('https://'), 'La URL tiene que ser https'),
    events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, 'Elegí al menos un evento').max(WEBHOOK_EVENTS.length),
    active: z.boolean(),
    description: text(120).optional(),
  })
  .strict();

// --- 10.6.7 Conservación ---
export const RETENTION_OPTIONS = [1, 3, 6, 12, 24, 36] as const;
const months = z.union([...RETENTION_OPTIONS.map((m) => z.literal(m)), z.null()] as unknown as [z.ZodLiteral<1>, z.ZodLiteral<3>, ...z.ZodTypeAny[]]);
export const retentionSchema = z
  .object({ textMonths: months, mediaMonths: months, agentRunMonths: months, action: z.enum(['anonimizar', 'borrar']) })
  .strict()
  .refine((r) => r.textMonths === null || (r.mediaMonths !== null && (r.mediaMonths as number) <= (r.textMonths as number)), { message: 'Los archivos no pueden guardarse más tiempo que el texto', path: ['mediaMonths'] });
export type RetentionSettings = { textMonths: number | null; mediaMonths: number | null; agentRunMonths: number | null; action: 'anonimizar' | 'borrar' };

/** Ventana de 24 h de Meta: se puede escribir texto libre si el cliente escribió hace menos de 24 h. */
export const inServiceWindow = (lastCustomerMessageAt: Date | string | null, now = Date.now()) => !!lastCustomerMessageAt && now - +new Date(lastCustomerMessageAt) < 24 * 3_600_000;

/** Horario del bot (hora Argentina). */
export function withinHours(hours: AgentSettings['hours'], d = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Argentina/Buenos_Aires', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const wd = parts.find((p) => p.type === 'weekday')!.value.toLowerCase().slice(0, 3) as Day;
  const hm = `${parts.find((p) => p.type === 'hour')!.value}:${parts.find((p) => p.type === 'minute')!.value}`;
  const s = hours[wd];
  return !!s && hm >= s.from && hm < s.to;
}

/** Cobranzas: confirmar (con el cobro ya registrado) o descartar un comprobante de transferencia recibido por WhatsApp. */
export const proofResolveSchema = z
  .object({ status: z.enum(['confirmado', 'descartado']), paymentId: objectIdSchema.nullable().optional(), note: text(200).optional() })
  .strict()
  .refine((x) => x.status !== 'confirmado' || x.paymentId, { message: 'Registrá el cobro antes de confirmar el comprobante', path: ['paymentId'] });
