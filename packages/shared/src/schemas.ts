import { arcaSettingsSchema, circuloSettingsSchema } from './invoices';
import { backupSettingsSchema } from './system';
import { agentSettingsSchema, aiSettingsSchema, retentionSchema, whatsappSettingsSchema } from './whatsapp';
import { z } from 'zod';
import { creditSettingsSchema, IVA_CONDITIONS, limitsSettingsSchema, salesSettingsSchema } from './customers';
import { inventorySettingsSchema } from './inventory';
import { deliverySettingsSchema } from './sales';
import { HUMAN_ROLES } from './permissions';

// Todos los objetos son .strict(): rechazan campos no declarados (equivale a whitelist + forbidNonWhitelisted).

const text = (max = 200) => z.string().trim().max(max);
const optText = (max = 200) => text(max).optional();

export const UI_ACCENTS = ['petroleo', 'azul', 'violeta', 'verde', 'bordo'] as const;
export const UI_THEMES = ['system', 'light', 'dark'] as const;
export type UiAccent = (typeof UI_ACCENTS)[number];
export type UiTheme = (typeof UI_THEMES)[number];
/** Tamaño de la letra (escala toda la interfaz). */
export const UI_FONT_SIZES = ['chica', 'normal', 'grande', 'muy_grande'] as const;
export type UiFontSize = (typeof UI_FONT_SIZES)[number];

export const emailSchema = z.string().trim().toLowerCase().email('Email inválido').max(254);
/** Política 16.1: mínimo 10 caracteres, sin reglas de composición. La lista de filtradas se chequea en el backend. */
export const passwordSchema = z
  .string()
  .min(10, 'La contraseña tiene que tener al menos 10 caracteres')
  .max(256, 'La contraseña es demasiado larga');
export const pinSchema = z.string().regex(/^\d{4,6}$/, 'El PIN tiene que tener de 4 a 6 dígitos');

// --- Auth ---
export const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(256) }).strict();
export const reauthSchema = z.object({ password: z.string().min(1).max(256) }).strict();
export const forgotSchema = z.object({ email: emailSchema }).strict();
export const resetSchema = z.object({ token: z.string().min(20).max(200), password: passwordSchema }).strict();
export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1).max(256), newPassword: passwordSchema })
  .strict();
export const acceptInvitationSchema = z
  .object({ token: z.string().min(20).max(200), name: text(100).min(1).optional(), password: passwordSchema })
  .strict();
export const pinSwitchSchema = z.object({ email: emailSchema, pin: pinSchema }).strict();
export const setPinSchema = z.object({ pin: pinSchema }).strict();

// --- Cuenta propia ---
export const preferencesSchema = z
  .object({ uiAccent: z.enum(UI_ACCENTS).optional(), uiTheme: z.enum(UI_THEMES).optional(), uiFontSize: z.enum(UI_FONT_SIZES).optional() })
  .strict();

// --- Usuarios ---
export const inviteSchema = z
  .object({ name: text(100).min(1), email: emailSchema, role: z.enum(HUMAN_ROLES) })
  .strict();
export const userPatchSchema = z
  .object({
    name: text(100).min(1).optional(),
    role: z.enum(HUMAN_ROLES).optional(),
    permissions: z.array(z.string().regex(/^-?[a-zA-Z]+\.[a-zA-Z]+$/)).max(60).optional(),
    active: z.boolean().optional(),
  })
  .strict();

// --- Configuración (5.2 y 7.11). Etapa 1: secciones de Negocio y comprobantes, Usuarios y puestos, y Avisos. ---
export { IVA_CONDITIONS };

const cuit = z.string().regex(/^\d{11}$/, 'El CUIT tiene 11 dígitos, sin guiones');

export const businessSchema = z
  .object({
    name: text(100).min(1),
    legalName: optText(150),
    cuit: cuit.or(z.literal('')).optional(),
    ivaCondition: z.enum(IVA_CONDITIONS),
    iibb: optText(30),
    activityStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal('')).optional(),
    address: optText(200),
    phone: optText(40),
    email: emailSchema.or(z.literal('')).optional(),
  })
  .strict();

export const bankSchema = z
  .object({
    alias: optText(40),
    cbu: z.string().regex(/^\d{22}$/, 'El CBU tiene 22 dígitos').or(z.literal('')).optional(),
    bankName: optText(80),
    holder: optText(120),
  })
  .strict();

export const documentsSchema = z
  .object({
    remitoFooter: optText(500),
    invoiceFooter: optText(500),
    quoteFooter: optText(500),
    remitoCopies: z.array(text(40).min(1)).min(1).max(3),
    showCcBox: z.boolean(),
  })
  .strict();

export const quotesSchema = z
  // El pie del presupuesto es documents.quoteFooter (decisión 24, resuelta en la Etapa 4).
  .object({ defaultValidityDays: z.number().int().min(1).max(365) })
  .strict();

export const remitoSchema = z
  .object({
    pointOfSale: z.number().int().min(1).max(99999),
    mode: z.enum(['interno', 'cai']),
    cai: z.string().regex(/^\d{14}$/).or(z.literal('')).optional(),
    caiExpiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal('')).optional(),
  })
  .strict();

export const NOTIFICATION_EVENTS = [
  ['order.whatsapp_new', 'Pedido nuevo por WhatsApp'],
  ['order.over_limit', 'Pedido sobre el tope de cuenta corriente'],
  ['payment.transfer_to_confirm', 'Transferencia por confirmar'],
  ['stock.below_min', 'Stock bajo mínimo'],
  ['arca.cae_error', 'Error de CAE'],
  ['arca.cert_expiring', 'Certificado de ARCA por vencer'],
  ['backup.failed', 'Respaldo fallido'],
  ['system.disk_full', 'Disco del servidor por encima del 80 %'],
  ['ai.key_error', 'Clave de IA con error'],
  ['ai.budget', 'Consumo de IA cerca del tope'],
  ['security.account_locked', 'Cuenta bloqueada por intentos fallidos'],
] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number][0];
const eventKeys = NOTIFICATION_EVENTS.map(([k]) => k) as [NotificationEvent, ...NotificationEvent[]];

export const notificationsSchema = z
  .object({
    rules: z
      .array(
        z
          .object({
            event: z.enum(eventKeys),
            inApp: z.array(z.enum(HUMAN_ROLES)),
            email: z.array(z.enum(HUMAN_ROLES)),
          })
          .strict(),
      )
      .max(eventKeys.length),
  })
  .strict();

export const securitySchema = z
  .object({
    idleLogoutHours: z.number().int().min(1).max(72),
    screenLockMinutes: z.number().int().min(1).max(240),
  })
  .strict();

export const SETTINGS_SECTIONS = {
  inventory: inventorySettingsSchema,
  sales: salesSettingsSchema,
  credit: creditSettingsSchema,
  limits: limitsSettingsSchema,
  delivery: deliverySettingsSchema,
  business: businessSchema,
  bank: bankSchema,
  documents: documentsSchema,
  quotes: quotesSchema,
  remito: remitoSchema,
  arca: arcaSettingsSchema,
  circulo: circuloSettingsSchema,
  ai: aiSettingsSchema,
  agent: agentSettingsSchema,
  whatsapp: whatsappSettingsSchema,
  retention: retentionSchema,
  notifications: notificationsSchema,
  security: securitySchema,
  backup: backupSettingsSchema,
} as const;
export type SettingsSection = keyof typeof SETTINGS_SECTIONS;
/** Secciones que piden reconfirmar la contraseña (🔒 en 7.11). */
export const SENSITIVE_SECTIONS: readonly SettingsSection[] = ['business', 'remito', 'arca', 'ai', 'agent', 'whatsapp', 'retention'];

/** Contadores editables desde Configuración (solo avanzan). */
export const ADVANCEABLE_COUNTERS = ['quote', 'return', 'po', 'remito'] as const;
export const advanceCounterSchema = z.object({ next: z.number().int().min(1).max(99_999_999) }).strict();

export const deviceSchema = z.object({ name: text(40).min(1) }).strict();
