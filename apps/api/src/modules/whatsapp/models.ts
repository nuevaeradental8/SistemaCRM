import { Schema, Types } from 'mongoose';

// 5.19 y 5.19.b: conversaciones de WhatsApp, mensajes, instrucciones del agente, webhooks salientes, avisos de
// reposición y comprobantes de transferencia recibidos por WhatsApp.

export interface ConversationDoc {
  _id: Types.ObjectId;
  customerId: Types.ObjectId | null;
  /** wa_id de Meta (solo dígitos, con código de país). */
  phone: string;
  profileName: string;
  status: 'bot' | 'humano' | 'cerrada';
  assignedUserId: Types.ObjectId | null;
  lastMessageAt: Date;
  lastCustomerMessageAt: Date | null;
  lastPreview: string;
  unread: number;
  /** Lock para que el agente procese de a un turno por conversación. */
  processingUntil: Date | null;
  keepUntil: string | null;
  anonymizedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const conversationSchema = new Schema<ConversationDoc>(
  {
    customerId: { type: Schema.Types.ObjectId, default: null },
    phone: { type: String, required: true },
    profileName: { type: String, default: '' },
    status: { type: String, enum: ['bot', 'humano', 'cerrada'], default: 'bot' },
    assignedUserId: { type: Schema.Types.ObjectId, default: null },
    lastMessageAt: { type: Date, required: true },
    lastCustomerMessageAt: { type: Date, default: null },
    lastPreview: { type: String, default: '' },
    unread: { type: Number, default: 0 },
    processingUntil: { type: Date, default: null },
    keepUntil: { type: String, default: null },
    anonymizedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'whatsappConversations' },
);
// Una conversación activa por número (las anonimizadas quedan con phone vacío).
conversationSchema.index({ phone: 1 }, { unique: true, partialFilterExpression: { anonymizedAt: null } });
conversationSchema.index({ lastMessageAt: -1 });
conversationSchema.index({ customerId: 1 });

export interface MediaDoc {
  kind: 'image' | 'audio' | 'video' | 'document' | 'sticker';
  fileId: string | null;
  mime: string;
  filename: string;
  providerMediaId: string | null;
}
export interface ToolRunDoc {
  name: string;
  input: unknown;
  output: string;
  ms: number;
}
export interface MessageDoc {
  _id: Types.ObjectId;
  conversationId: Types.ObjectId;
  direction: 'in' | 'out' | 'system';
  /** out: quién lo escribió. system: handoff, takeover, release, out_of_hours… */
  author: 'cliente' | 'bot' | 'humano' | 'sistema';
  kind: string;
  body: string;
  media: MediaDoc | null;
  providerMessageId: string | null;
  at: Date;
  userId: Types.ObjectId | null;
  /** Mensajes del cliente ya procesados por el agente (o descartados por estar en modo humano). */
  handled: boolean;
  /** Envíos: cola con reintentos (10.4). */
  status: 'recibido' | 'en_cola' | 'enviado' | 'entregado' | 'leido' | 'error';
  attempts: number;
  error: string;
  templateName: string | null;
  /** Parámetros del cuerpo de la plantilla. */
  params: string[];
  /** Documento enviado (remito, factura, presupuesto) para actualizar su registro de envíos. */
  ref: { collection: string; id: Types.ObjectId } | null;
  agentRun: { provider: string; model: string; inputTokens: number; outputTokens: number; toolCalls: ToolRunDoc[]; ms: number } | null;
  mediaPurgedAt: Date | null;
}

export const messageSchema = new Schema<MessageDoc>(
  {
    conversationId: { type: Schema.Types.ObjectId, required: true },
    direction: { type: String, enum: ['in', 'out', 'system'], required: true },
    author: { type: String, required: true },
    kind: { type: String, default: 'text' },
    body: { type: String, default: '' },
    media: { type: Schema.Types.Mixed, default: null },
    providerMessageId: { type: String, default: null },
    at: { type: Date, required: true },
    userId: { type: Schema.Types.ObjectId, default: null },
    handled: { type: Boolean, default: true },
    status: { type: String, default: 'recibido' },
    attempts: { type: Number, default: 0 },
    error: { type: String, default: '' },
    templateName: { type: String, default: null },
    params: { type: [String], default: undefined },
    ref: { type: Schema.Types.Mixed, default: null },
    agentRun: { type: Schema.Types.Mixed, default: null },
    mediaPurgedAt: { type: Date, default: null },
  },
  { versionKey: false, collection: 'whatsappMessages' },
);
// Meta puede reenviar el mismo evento: se descarta por providerMessageId (10.2).
messageSchema.index({ providerMessageId: 1 }, { unique: true, partialFilterExpression: { providerMessageId: { $type: 'string' } } });
messageSchema.index({ conversationId: 1, at: 1 });
messageSchema.index({ at: 1 });

export interface InstructionVersionDoc {
  _id: Types.ObjectId;
  text: string;
  active: boolean;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export const instructionVersionSchema = new Schema<InstructionVersionDoc>(
  { text: { type: String, required: true }, active: { type: Boolean, default: false }, createdBy: { type: Schema.Types.ObjectId, default: null } },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, collection: 'agentInstructionVersions' },
);
instructionVersionSchema.index({ active: 1 }, { unique: true, partialFilterExpression: { active: true } });

export interface OutboundWebhookDoc {
  _id: Types.ObjectId;
  url: string;
  events: string[];
  secretEnc: unknown;
  active: boolean;
  description: string;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export const outboundWebhookSchema = new Schema<OutboundWebhookDoc>(
  {
    url: { type: String, required: true },
    events: { type: [String], required: true },
    secretEnc: { type: Schema.Types.Mixed, required: true },
    active: { type: Boolean, default: true },
    description: { type: String, default: '' },
    createdBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, collection: 'outboundWebhooks' },
);

export interface WebhookDeliveryDoc {
  _id: Types.ObjectId;
  webhookId: Types.ObjectId;
  event: string;
  deliveryId: string;
  payload: unknown;
  attempt: number;
  status: 'pendiente' | 'ok' | 'error';
  responseCode: number | null;
  error: string;
  nextRetryAt: Date | null;
  at: Date;
}
export const webhookDeliverySchema = new Schema<WebhookDeliveryDoc>(
  {
    webhookId: { type: Schema.Types.ObjectId, required: true },
    event: { type: String, required: true },
    deliveryId: { type: String, required: true, unique: true },
    payload: { type: Schema.Types.Mixed, required: true },
    attempt: { type: Number, default: 0 },
    status: { type: String, enum: ['pendiente', 'ok', 'error'], default: 'pendiente' },
    responseCode: { type: Number, default: null },
    error: { type: String, default: '' },
    nextRetryAt: { type: Date, default: null },
    at: { type: Date, required: true },
  },
  { versionKey: false, collection: 'webhookDeliveries' },
);
webhookDeliverySchema.index({ webhookId: 1, at: -1 });

/** "Avisame cuando ingrese" (10.3): se avisa por WhatsApp al recibir mercadería. */
export interface RestockAlertDoc {
  _id: Types.ObjectId;
  customerId: Types.ObjectId;
  productId: Types.ObjectId;
  variantId: Types.ObjectId;
  conversationId: Types.ObjectId | null;
  status: 'pendiente' | 'avisado' | 'cancelado';
  notifiedAt: Date | null;
  createdAt: Date;
}
export const restockAlertSchema = new Schema<RestockAlertDoc>(
  {
    customerId: { type: Schema.Types.ObjectId, required: true },
    productId: { type: Schema.Types.ObjectId, required: true },
    variantId: { type: Schema.Types.ObjectId, required: true },
    conversationId: { type: Schema.Types.ObjectId, default: null },
    status: { type: String, enum: ['pendiente', 'avisado', 'cancelado'], default: 'pendiente' },
    notifiedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, collection: 'restockAlerts' },
);
restockAlertSchema.index({ variantId: 1, status: 1 });
restockAlertSchema.index({ customerId: 1, variantId: 1 }, { unique: true, partialFilterExpression: { status: 'pendiente' } });

/** Comprobante de transferencia recibido por WhatsApp, para que lo confirme una persona en Cobranzas (10.2). */
export interface TransferProofDoc {
  _id: Types.ObjectId;
  customerId: Types.ObjectId;
  orderId: Types.ObjectId | null;
  conversationId: Types.ObjectId | null;
  messageId: Types.ObjectId | null;
  fileId: string | null;
  status: 'pendiente' | 'confirmado' | 'descartado';
  paymentId: Types.ObjectId | null;
  resolvedBy: Types.ObjectId | null;
  resolvedAt: Date | null;
  note: string;
  createdAt: Date;
}
export const transferProofSchema = new Schema<TransferProofDoc>(
  {
    customerId: { type: Schema.Types.ObjectId, required: true },
    orderId: { type: Schema.Types.ObjectId, default: null },
    conversationId: { type: Schema.Types.ObjectId, default: null },
    messageId: { type: Schema.Types.ObjectId, default: null },
    fileId: { type: String, default: null },
    status: { type: String, enum: ['pendiente', 'confirmado', 'descartado'], default: 'pendiente' },
    paymentId: { type: Schema.Types.ObjectId, default: null },
    resolvedBy: { type: Schema.Types.ObjectId, default: null },
    resolvedAt: { type: Date, default: null },
    note: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, collection: 'transferProofs' },
);
transferProofSchema.index({ status: 1, createdAt: -1 });
transferProofSchema.index({ messageId: 1 }, { unique: true, partialFilterExpression: { messageId: { $type: 'objectId' } } });

/** Estado del webhook de Meta (10.6.4): un documento. Aparte de `settings` para no versionar cada mensaje. */
export interface WhatsappStateDoc {
  _id: string;
  verifiedAt: Date | null;
  lastWebhookAt: Date | null;
  signatureErrors: { at: Date; ip: string }[];
}
export const whatsappStateSchema = new Schema<WhatsappStateDoc>(
  { _id: { type: String }, verifiedAt: { type: Date, default: null }, lastWebhookAt: { type: Date, default: null }, signatureErrors: { type: Schema.Types.Mixed, default: () => [] } },
  { versionKey: false, collection: 'whatsappState' },
);

export const WHATSAPP_MODELS = {
  WhatsappConversation: conversationSchema,
  WhatsappMessage: messageSchema,
  AgentInstructionVersion: instructionVersionSchema,
  OutboundWebhook: outboundWebhookSchema,
  WebhookDelivery: webhookDeliverySchema,
  RestockAlert: restockAlertSchema,
  TransferProof: transferProofSchema,
  WhatsappState: whatsappStateSchema,
} as const;
