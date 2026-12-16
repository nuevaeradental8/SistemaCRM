import { MODELS } from './modules/users/models';
import { INVENTORY_MODELS } from './modules/inventory/models';
import { CUSTOMER_MODELS } from './modules/customers/models';
import { ORDER_MODELS } from './modules/orders/models';
import { BILLING_MODELS } from './modules/billing/models';
import { INVOICING_MODELS } from './modules/invoicing/models';
import { PURCHASING_MODELS } from './modules/purchasing/models';
import { WHATSAPP_MODELS } from './modules/whatsapp/models';
import { RETURN_MODELS } from './modules/returns/returns';
import { DASHBOARD_MODELS } from './modules/dashboard/dashboard';
import { SYSTEM_MODELS } from './modules/system/models';

/** Todos los modelos compartidos: los usan la API y los comandos de consola (bootstrap sincroniza sus índices). */
export const ALL_MODELS = { ...MODELS, ...INVENTORY_MODELS, ...CUSTOMER_MODELS, ...ORDER_MODELS, ...BILLING_MODELS, ...INVOICING_MODELS, ...PURCHASING_MODELS, ...WHATSAPP_MODELS, ...RETURN_MODELS, ...DASHBOARD_MODELS, ...SYSTEM_MODELS };
