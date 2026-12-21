import type { AiProvider, NotificationEvent, SettingsSection } from '@ned/shared';

type Effort = 'low' | 'medium' | 'high' | null;
import { Schema } from 'mongoose';

// 5.2 — documento único. Cada etapa suma sus secciones (Inventario en la 2, Ventas en la 3, etc.).
// Las secciones se validan con los esquemas zod de @ned/shared al escribir; acá se guardan como objetos.

export interface Device {
  id: string;
  name: string;
  tokenHash: string;
  registeredAt: Date;
  registeredBy: string;
}

const rule = (event: NotificationEvent, inApp: string[], email: string[]) => ({ event, inApp, email });

export const DEFAULT_SETTINGS = {
  inventory: {
    defaultMinPerVariant: 0,
    replenishmentFactor: 1.5,
    strictStock: true,
    barcodeScanner: { suffix: 'Enter', minLength: 6 },
  },
  business: {
    name: 'Nueva Era Dental',
    legalName: '', // TODO(confirmar) 15.1
    cuit: '', // TODO(confirmar) 15.1
    ivaCondition: 'Responsable Inscripto',
    iibb: '', // TODO(confirmar) 15.1
    activityStart: '', // TODO(confirmar) 15.1
    address: '', // TODO(confirmar) 15.1
    phone: '',
    email: '',
  },
  bank: { alias: '', cbu: '', bankName: '', holder: '' },
  documents: {
    remitoFooter: '',
    invoiceFooter: '',
    quoteFooter: '',
    remitoCopies: ['ORIGINAL · CLIENTE', 'DUPLICADO · CONSTANCIA DE ENTREGA'],
    showCcBox: true,
  },
  quotes: { defaultValidityDays: 7 },
  remito: { pointOfSale: 3 /* TODO(confirmar) 15.1 */, mode: 'interno' /* TODO(confirmar) 15.2 */, cai: '', caiExpiry: '' },
  arca: {
    // Hasta cargar el certificado se factura a mano en "Comprobantes en línea" (9.4).
    mode: 'manual' as 'webservice' | 'manual',
    env: 'homologacion' as 'homologacion' | 'produccion',
    cuit: '', // TODO(confirmar) 15.1
    pointOfSale: 3, // TODO(confirmar) 15.1: punto de venta de webservice
    manualPointOfSale: 4, // TODO(confirmar) 9.4: punto de venta de "Comprobantes en línea", distinto del de webservice
    // TODO(confirmar) 15.3: monto desde el cual ARCA exige identificar al consumidor final. null = sin definir (no se exige).
    cfIdentificationThresholdCents: null as number | null,
  },
  ai: {
    // TODO(confirmar) 10.6.1: proveedor y modelo de cada uso (Anthropic, OpenAI o Gemini) y quién carga las claves.
    models: {
      chat: { provider: 'anthropic' as AiProvider, model: 'claude-opus-5-5', effort: 'medium' as Effort, temperature: null as number | null, maxTokens: 4_000, timeoutMs: 60_000 },
      vision: { provider: 'anthropic' as AiProvider, model: 'claude-opus-5-5', effort: 'medium' as Effort, temperature: null as number | null, maxTokens: 16_000, timeoutMs: 120_000 },
      fast: { provider: 'anthropic' as AiProvider, model: 'claude-haiku-5-5', effort: null as Effort, temperature: null as number | null, maxTokens: 1_000, timeoutMs: 30_000 },
    },
    monthlyBudgetUsd: null as number | null, // TODO(confirmar) 10.6.6: tope mensual de gasto en IA
    alertAtPct: 80,
    // TODO(confirmar) 10.6.6: precios vigentes por millón de tokens (solo para estimar el costo).
    prices: [
      { model: 'claude-opus-5-5', inputUsdPerMTok: 5, outputUsdPerMTok: 25 },
      { model: 'claude-sonnet-5-5', inputUsdPerMTok: 3, outputUsdPerMTok: 15 },
      { model: 'claude-haiku-5-5', inputUsdPerMTok: 1, outputUsdPerMTok: 5 },
    ],
  },
  agent: {
    enabled: true,
    // TODO(confirmar) 10.6.3: horario de atención del bot (hora Argentina). Fuera de horario responde el mensaje de abajo.
    hours: {
      mon: { from: '08:00', to: '20:00' },
      tue: { from: '08:00', to: '20:00' },
      wed: { from: '08:00', to: '20:00' },
      thu: { from: '08:00', to: '20:00' },
      fri: { from: '08:00', to: '20:00' },
      sat: { from: '09:00', to: '13:00' },
      sun: null as { from: string; to: string } | null,
    },
    outOfHoursMessage: '¡Hola! Ahora estamos fuera de horario. Te respondemos apenas volvamos. Si querés, dejanos tu pedido y lo cargamos.',
    toolsEnabled: {
      buscar_productos: true,
      consultar_cliente: true,
      consultar_pedido: true,
      proximas_tandas: true,
      crear_pedido: true,
      crear_presupuesto: true,
      registrar_comprobante_transferencia: true,
      avisar_cuando_ingrese: true,
      derivar_a_humano: true,
    },
    handoffKeywords: ['hablar con una persona', 'reclamo', 'humano'],
  },
  whatsapp: {
    phoneNumberId: '', // TODO(confirmar) 15: número de WhatsApp Business y cuenta de Meta
    wabaId: '',
    // TODO(confirmar) 10.6.4: nombres de las plantillas aprobadas por Meta.
    templates: { orderConfirmed: null, orderDispatched: null, documentSent: null, quoteSent: null, restockAvailable: null } as Record<string, { name: string; language: string } | null>,
  },
  // TODO(confirmar) 10.6.7: cuánto se guardan las conversaciones.
  retention: { textMonths: 24 as number | null, mediaMonths: 6 as number | null, agentRunMonths: 6 as number | null, action: 'anonimizar' as 'anonimizar' | 'borrar' },
  circulo: {
    surcharges: { '1': 0, '3': 600, '6': 1400 }, // TODO(confirmar) 15.5: recargos reales (bps)
    closingDay: 25, // TODO(confirmar) 15.5: día de cierre del período
    fileFormat: 'v1' as const, // formato de la muestra del Círculo (decisión 193)
  },
  notifications: {
    rules: [
      rule('order.whatsapp_new', ['admin', 'ventas'], []),
      rule('order.over_limit', ['admin', 'ventas'], ['admin']),
      rule('payment.transfer_to_confirm', ['admin', 'ventas'], []),
      rule('stock.below_min', ['admin', 'deposito'], []),
      rule('arca.cae_error', ['admin', 'ventas'], ['admin']),
      rule('arca.cert_expiring', ['admin'], ['admin']),
      rule('backup.failed', ['admin'], ['admin']),
      rule('system.disk_full', ['admin'], ['admin']),
      rule('ai.key_error', ['admin'], ['admin']),
      rule('ai.budget', ['admin'], ['admin']),
      rule('security.account_locked', ['admin'], ['admin']),
    ],
  },
  security: { idleLogoutHours: 8, screenLockMinutes: 10 },
  // 19.2 y 19.5: horarios (hora Argentina) y retención de referencia (la aplican las reglas del almacenamiento).
  backup: {
    schedule: ['03:00', '13:30', '20:30'],
    filesSchedule: '03:30',
    // TODO(confirmar) 19.5: cuánto se guardan las copias de cierre de mes (lo indica el contador).
    retention: { intraday: 7, daily: 14, weekly: 8, monthly: 12, manual: 90 },
    beforeRiskyOps: true,
  },
  sales: {
    paymentMethods: [
      { key: 'efectivo', label: 'Efectivo', active: true, channels: ['mostrador'] },
      { key: 'transferencia', label: 'Transferencia', active: true, channels: ['mostrador', 'pedido'] },
      { key: 'debito', label: 'Débito', active: true, channels: ['mostrador'] },
      { key: 'credito', label: 'Crédito', active: true, channels: ['mostrador'] },
      { key: 'qr', label: 'QR / Mercado Pago', active: true, channels: ['mostrador'] },
      { key: 'contra_reembolso', label: 'Contra reembolso', active: true, channels: ['pedido'] },
      { key: 'cuenta_corriente', label: 'Cuenta corriente', active: true, channels: ['mostrador', 'pedido'] },
    ],
    defaultVatRate: 2100,
    priceRounding: 1,
    allowBelowCost: false,
  },
  credit: {
    defaultTermDays: 30, // TODO(confirmar) 15.7: plazo general o por cliente
    defaultLimitCents: 0, // 0 = cuenta corriente no habilitada hasta que se autorice un tope
    overLimitPolicy: 'autorizar',
    overdueGraceDays: 0,
  },
  limits: { maxDiscountPct: 10 /* TODO(confirmar) 15.8 */ },
  delivery: {
    // TODO(confirmar): franjas, días de reparto, cupo y tolerancia reales (7.11.4). Valores de la demo.
    slots: [
      { label: 'Mañana', from: '09:00', to: '12:00' },
      { label: 'Tarde', from: '15:00', to: '18:00' },
    ],
    weekdays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
    defaultCapacity: 10,
    lateToleranceMin: 15,
    defaultDriverUserId: null as string | null,
  },
} satisfies Record<SettingsSection, unknown>;

/** Valores que el admin tiene que revisar: la pantalla los marca "a confirmar" hasta que se guarde su sección. */
export const DEFAULT_TO_CONFIRM = [
  'business.legalName',
  'business.cuit',
  'business.iibb',
  'business.activityStart',
  'business.address',
  'remito.pointOfSale',
  'remito.mode',
  'arca.cfIdentificationThresholdCents',
  'arca.mode',
  'arca.cuit',
  'arca.pointOfSale',
  'arca.manualPointOfSale',
  'ai.models',
  'ai.monthlyBudgetUsd',
  'ai.prices',
  'agent.hours',
  'whatsapp.phoneNumberId',
  'whatsapp.templates',
  'retention.textMonths',
  'circulo.surcharges',
  'circulo.closingDay',
  'credit.defaultTermDays',
  'limits.maxDiscountPct',
  'delivery.slots',
  'delivery.weekdays',
  'delivery.lateToleranceMin',
  'backup.retention',
];

/** Listas de catálogo (7.11 Inventario). Se editan con /catalog-lists para poder renombrar y fusionar. */
export const DEFAULT_CATALOG_LISTS = {
  categories: ['anestesia', 'descartables', 'endodoncia', 'impresión', 'restauración', 'rotatorios'],
  brands: [] as string[],
  units: ['unidad', 'caja', 'frasco', 'jeringa', 'kit', 'bolsa', 'blister'],
};

export type SettingsData = typeof DEFAULT_SETTINGS & {
  _id: 'main';
  version: number;
  toConfirm: string[];
  logoFileId: string | null;
  devices: Device[];
  /** Certificado de ARCA (7.11.2): el PEM es público; la clave privada va cifrada (16.5). */
  arcaCert?: { certPem: string | null; keyEnc: unknown; expiresAt: Date | null; subject: string; updatedAt: Date; pendingCsr: boolean } | null;
  catalogLists: typeof DEFAULT_CATALOG_LISTS;
  updatedAt?: Date;
  updatedBy?: string | null;
};

const sections = Object.fromEntries(
  Object.keys(DEFAULT_SETTINGS).map((k) => [k, { type: Schema.Types.Mixed, required: true }]),
);

export const settingsSchema = new Schema(
  {
    _id: { type: String, default: 'main' },
    version: { type: Number, default: 0 },
    toConfirm: { type: [String], default: [] },
    logoFileId: { type: String, default: null },
    devices: {
      type: [
        new Schema(
          { id: String, name: String, tokenHash: String, registeredAt: Date, registeredBy: String },
          { _id: false },
        ),
      ],
      default: [],
    },
    updatedBy: { type: String, default: null },
    catalogLists: { type: Schema.Types.Mixed },
    ...sections,
  },
  { versionKey: false, minimize: false, timestamps: { createdAt: false, updatedAt: true } },
);
