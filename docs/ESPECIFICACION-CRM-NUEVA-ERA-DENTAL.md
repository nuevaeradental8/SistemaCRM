# Nueva Era Dental — Especificación del CRM

> Documento para implementar el sistema con Claude Code.
> Reúne las decisiones técnicas, el modelo de datos, las reglas de negocio y el plan de trabajo acordados a partir de la demo y de la reunión con el cliente.
> La demo navegable (`demo-referencia.html`, junto a este archivo) es la referencia visual y funcional. Sus datos son inventados.

---

## 0. Instrucciones para Claude Code

1. Leé este documento completo antes de escribir código. Abrí `demo-referencia.html` en un navegador para ver cada pantalla y flujo.
2. Implementá por etapas, en el orden de la sección 13. No pases a la siguiente etapa hasta que pasen los criterios de aceptación y los tests de la actual.
3. Las reglas marcadas con **[CRÍTICO]** involucran plata, stock, comprobantes fiscales o seguridad: tienen que estar cubiertas por tests de integración contra una base MongoDB real (replica set) y, cuando escriben datos, ejecutarse dentro de transacciones.
4. Lo que figura en la sección 15 (preguntas abiertas) **no se inventa**: dejalo configurable con un valor por defecto marcado `TODO(confirmar)` y avisá.
5. Idioma: interfaz, mensajes y textos de negocio en español rioplatense (voseo: "Cargá", "Elegí"). Código, nombres de variables, colecciones y endpoints en inglés.
6. Montos siempre en **centavos enteros** (`Number` entero). Nunca usar decimales para dinero.

---

## 1. Contexto del negocio

- **Nueva Era Dental**: distribuidora de insumos odontológicos en Mar del Plata.
- **Clientes**: odontólogos y clínicas. Muchos son socios del **Círculo Odontológico**, que les descuenta compras en cuotas de sus honorarios y le liquida a la distribuidora.
- **Canales de venta**:
  1. Pedidos por **WhatsApp**, tomados por un agente con IA.
  2. Pedidos cargados a mano por el personal.
  3. Ventas en el **local** (mostrador), con lector de códigos de barras.
- **Entregas**: en **tandas** de reparto, cada una con día y franja horaria.
- **Proveedores**: distribuidores. Se les hacen pedidos de reposición y se recibe mercadería con boleta o remito.
- **Multiusuario**: el sistema funciona en la nube (un servidor VPS propio, ver sección 18), cada persona entra con su usuario y varias computadoras lo usan al mismo tiempo. Los cambios se sincronizan solos, sin copiar información entre equipos.

---

## 2. Decisiones técnicas

| Tema | Decisión | Motivo |
|---|---|---|
| Frontend | **React + TypeScript + Vite** (SPA) | Interfaz de aplicación, sin necesidad de SEO. |
| UI | CSS Modules o Tailwind; componentes propios que repliquen la demo | La demo define la apariencia. |
| Estado del servidor | **TanStack Query** | Caché y revalidación. Las invalidaciones llegan por websocket. |
| Backend | **Node.js 20+ con TypeScript y NestJS** (Express es aceptable si se prefiere) | Módulos claros, inyección de dependencias, validación. |
| Hosting | **Un VPS propio** (Linux) con **Docker Compose**: Caddy (HTTPS), API, MongoDB y el frontend estático | Negocio chico (2 a 4 usuarios): un solo servidor alcanza y el costo es fijo. Ver sección 18. |
| Base de datos | **MongoDB Community 7** en Docker, como **replica set de un nodo** (`rs0`), con **Mongoose** | Corre en el mismo VPS. El replica set es obligatorio: sin él no hay transacciones ni change streams. |
| Archivos | **Disco del VPS** (volumen `uploads`), fuera de la carpeta pública, servidos por la API con **URLs firmadas** | Sin S3 ni servicios externos. Entran en los respaldos (sección 19). |
| Email | Proveedor **SMTP transaccional** (Brevo, Resend, Amazon SES o similar) | Invitaciones, recuperación de contraseña, avisos de bloqueo y envío de comprobantes. No enviar desde el propio VPS: termina en spam. |
| Tiempo real | **Change streams** de Mongo → **Socket.IO** → invalidación de queries en el cliente | Sincronización entre equipos sin Redis. |
| Colas y tareas | **Agenda** (persiste en Mongo) | Para CAE de ARCA, envíos de WhatsApp, PDFs y reintentos. No suma infraestructura. |
| PDF | **pdfmake** o **PDFKit** en el backend | Remitos (original y duplicado), facturas, presupuestos y órdenes de pedido. |
| Facturación electrónica | Webservices de **ARCA**: WSAA (autenticación) y WSFEv1 (facturas, notas de crédito y débito) | Ver sección 9. |
| WhatsApp | **WhatsApp Business Cloud API** (Meta, oficial) | Ver sección 10. |
| Agente IA | **Dentro del backend**, con un LLM que llama herramientas que son servicios internos | Ver sección 10.1. |
| Autenticación | Usuario y contraseña, **JWT** de acceso corto + refresh token rotativo en cookie httpOnly, roles y permisos | Usuarios individuales. Ver sección 16. |
| Validación | **zod** compartido entre front y back, o class-validator en NestJS | Contratos consistentes. |
| Tests | **Vitest/Jest** + **mongodb-memory-server en modo replica set** para transacciones; **Playwright** para E2E en perfiles de escritorio y celular | Las reglas críticas se prueban con transacciones reales. |
| Mobile | **Diseño adaptable** (mobile-first en los flujos de reparto, ventas y depósito) + **PWA instalable** | El reparto y ventas usan el celular. Ver 12.4. |
| Monorepo | **pnpm workspaces**: `apps/web`, `apps/api`, `packages/shared` | Tipos y esquemas compartidos. |

### 2.1 Por qué no Redis como base principal
Se evaluó y se descartó como base de registro. El sistema maneja stock concurrente, numeración fiscal correlativa y cuenta corriente: necesita transacciones y consultas con relaciones. MongoDB (replica set) cubre eso con transacciones multi-documento. Si más adelante hace falta caché o colas de alto volumen, Redis puede sumarse como complemento.

### 2.2 Estructura del repositorio

```
/apps
  /api            NestJS
    /src
      /modules
        auth, users, products, distributors, stock, purchasing,
        customers, quotes, orders, deliveries, pos, documents,
        invoicing, payments, ledger, circulo, whatsapp, agent,
        realtime, settings, audit
      /common     (money, counters, transactions, errors, crypto)
      /jobs       (agenda: arca, whatsapp, pdf)
  /web            React + Vite
    /src
      /app        (router, layout, auth)
      /features   (una carpeta por sección)
      /components (UI compartida)
      /lib        (api client, socket, money format)
/packages
  /shared         (tipos, esquemas zod, enums, utilidades de dinero)
/docs             (este documento, demo-referencia.html, decisiones)
/deploy           (docker-compose.yml, Caddyfile, scripts de deploy, respaldo y restauración)
```

---

## 3. Convenciones transversales

### 3.1 Dinero
- Todos los importes se guardan en **centavos enteros** (`priceCents`, `totalCents`).
- El IVA es **21%** por defecto, configurable por producto (`vatRate`, en puntos básicos: `2100`).
- Los cálculos se hacen en centavos y se redondean **por renglón** (half-up) antes de sumar.
- Helper único en `packages/shared/money.ts`: `lineNet`, `applyDiscount`, `vatOf`, `formatARS` (formato `$ 1.234,56`).

### 3.2 Fechas
- Se guardan en UTC (`Date`) y se muestran en `America/Argentina/Buenos_Aires`.

### 3.3 Auditoría
- Toda colección de negocio lleva `createdAt`, `updatedAt`, `createdBy` y `updatedBy` (ids de usuario).
- Las operaciones críticas además escriben en `auditLog` (ver 5.20 y 16.9).

### 3.4 Concurrencia
- Los documentos editables llevan `version` (optimistic concurrency de Mongoose). Si dos usuarios editan el mismo pedido, el segundo recibe `409 Conflict` con el estado actual.

### 3.5 Transacciones [CRÍTICO]
- Helper `withTransaction(fn)` con `session.withTransaction`, `readConcern: 'snapshot'`, `writeConcern: { w: 'majority' }` y reintentos ante `TransientTransactionError`.
- Todas las operaciones de la sección 6 se ejecutan dentro de ese helper.

### 3.6 Numeración correlativa [CRÍTICO]
- Colección `counters` con `{ _id: 'remito:0003', seq }`.
- `nextNumber(key, session)` usa `findOneAndUpdate({ _id }, { $inc: { seq: 1 } }, { upsert: true, new: true, session })` **dentro** de la transacción del comprobante.
- Facturas y notas de ARCA: el número definitivo lo determina ARCA (ver 9.3). No se reservan números propios para ellas.

---

## 4. Usuarios y roles

| Rol | Puede |
|---|---|
| `admin` | Todo, incluida la configuración: precios masivos, usuarios, datos fiscales y anulaciones. |
| `ventas` | Pedidos, presupuestos, mostrador, clientes, cobros y consultas. Autorizar pedidos que superan el tope solo si tiene el permiso `credit.override`. |
| `deposito` | Stock, ingresos de mercadería, reposición, tandas y entregas. |
| `reparto` | Ver sus tandas, registrar salida, entrega y cobro contra reembolso. |

- Los permisos son granulares (`orders.confirm`, `prices.bulkUpdate`, `credit.override`, `invoices.issue`, etc.). Los roles son conjuntos de permisos. Matriz completa en 16.3.
- La sesión muestra el usuario activo en el menú lateral. Toda acción queda registrada a su nombre.
- Cuentas, sesiones, permisos detallados, cifrado y demás reglas de seguridad: **ver sección 16**.
- **Caja**: el usuario logueado es quien opera la caja. No se elige "quién está en caja" en un selector aparte, salvo que el admin lo habilite.
- **Preferencia de color de la interfaz**, por usuario: petróleo, azul, violeta, verde o bordó.

---

## 5. Modelo de datos (MongoDB)

> Los campos con `*` son obligatorios. Las referencias son `ObjectId`.
> Los renglones de documentos comerciales **se embeben** con **precio fijado** al momento de cargarse.

### 5.1 `users`
```ts
{ _id, name*, email* (unique, lowercase), passwordHash* (argon2id), role* ('admin'|'ventas'|'deposito'|'reparto'|'bot'),
  permissions: string[] (extra o quitados respecto del rol), active: true, sessionVersion: 0,
  pinHash (cambio rápido en puestos compartidos), failedLogins: 0, lockedUntil,
  passwordChangedAt, lastLoginAt, uiAccent: 'petroleo' }
```

### 5.1.b `sessions`, `invitations`, `passwordResets`
```ts
sessions       = { _id (sid), userId*, refreshTokenHash*, family*, createdAt, lastUsedAt, expiresAt, ip, userAgent, deviceName, revokedAt, revokedReason }
invitations    = { _id, email*, role*, tokenHash*, expiresAt*, invitedBy*, acceptedAt }
passwordResets = { _id, userId*, tokenHash*, expiresAt*, usedAt }
// TTL index en expiresAt para las tres.
```

### 5.2 `settings` (documento único)
```ts
{ business: { name: 'Nueva Era Dental', legalName, cuit, ivaCondition: 'Responsable Inscripto',
              iibb, activityStart, address, phone, email, logoUrl },
  arca: { mode: 'webservice'|'manual', env: 'homologacion'|'produccion', pointOfSale: 3 /*TODO(confirmar)*/, certRef, keyRef },
  remito: { pointOfSale: 3, mode: 'interno'|'cai' /*TODO(confirmar)*/, cai, caiExpiry },
  circulo: { surcharges: { '1': 0, '3': 600, '6': 1400 } /* bps; TODO(confirmar) */,
             fileFormat: 'v1' /*TODO(confirmar)*/ },
  quotes: { defaultValidityDays: 7, footerText },
  documents: { remitoFooter, invoiceFooter, quoteFooter, remitoCopies: ['ORIGINAL','DUPLICADO'], showCcBox: true },
  bank: { alias, cbu, bankName, holder },
  credit: { defaultTermDays: 30, defaultLimitCents, overLimitPolicy: 'autorizar'|'bloquear', overdueGraceDays: 0 },
  limits: { maxDiscountPct /*TODO(confirmar)*/ },
  sales: { paymentMethods: [{ key: 'efectivo'|'transferencia'|'debito'|'credito'|'qr'|'contra_reembolso'|'cuenta_corriente', label, active, channels: ['mostrador','pedido'] }],
           defaultVatRate: 2100 /* bps */, priceRounding: 1|10|100|500, allowBelowCost: false },
  delivery: { slots: [{ label: '09:00–12:00', from: '09:00', to: '12:00' }], weekdays: ['mon',...,'sat'],
              defaultCapacity: 10, lateToleranceMin: 15 },
  inventory: { categories: [], brands: [], units: ['unidad','caja','frasco',...], defaultMinPerVariant: 0,
               replenishmentFactor: 1.5, strictStock: true, barcodeScanner: { suffix: 'Enter', minLength: 6 } },
  notifications: { rules: [{ event: 'order.whatsapp_new'|'order.over_limit'|'stock.below_min'|'arca.cae_error'|'backup.failed'|'payment.transfer_to_confirm'|..., inApp: ['admin','ventas'], email: ['admin'] }] },
  devices: [{ id, name: 'Mostrador'|'Depósito', isSharedStation: true, registeredAt, registeredBy }],
  retention: { /* meses, mínimo 1; null = sin límite */ whatsappTextMonths: 24, whatsappMediaMonths: 6, whatsappAction: 'anonimizar'|'borrar',
               agentRunMonths: 6, auditLogMonths: 60 },
  backup: { schedule: ['03:00','13:30','20:30'] /* hora Argentina */, retention: { intraday: 7, daily: 14, weekly: 8, monthly: 12 },
            filesSchedule: '03:30', beforeRiskyOps: true, alertEmails: [] },
  // en arca: cfIdentificationThresholdCents /*TODO(confirmar): monto desde el cual se identifica al consumidor final*/
  security: { idleLogoutHours: 8, screenLockMinutes: 10 },
  whatsapp: { phoneNumberId, wabaId, accessTokenEnc, appSecretEnc, verifyToken, lastWebhookAt, webhookVerified,
              templates: { orderConfirmed, orderDispatched, documentSent, quoteSent } /* nombre + idioma */ },
  ai: { provider: 'anthropic'|'openai'|..., apiKeyEnc, apiKeyLast4, apiKeySetBy, apiKeySetAt,
        models: { chat: { model, temperature, maxTokens, timeoutMs }, vision: {...}, fast: {...} },
        monthlyBudget: { tokens, costUsd }, alertAtPct: 80 },
  agent: { enabled: true, hours: { mon: ['09:00','18:00'], ... }, outOfHoursMessage,
           instructions /* versión activa */, toolsEnabled: { buscar_productos: true, crear_pedido: true, ... },
           handoffKeywords: ['hablar con alguien', 'reclamo'] } }
// Secretos (*Enc) cifrados con FIELD_ENCRYPTION_KEYS. Nunca se devuelven al frontend.
// Cada cambio guarda { before, after, userId, at } en auditLog y sube settings.version.
```

### 5.3 `distributors`
```ts
{ _id, name*, cuit, contactName, phone, email, paymentTerms: 'Contado'|'15 días'|'30 días'|'45 días'|'60 días',
  leadTimeDays, notes, priceListUpdatedAt, active }
```

### 5.4 `products`
```ts
{ _id, sku* (unique), name*, brand, category* ('descartables'|'restauración'|'endodoncia'|'anestesia'|'impresión'|'rotatorios'|...),
  distributorId, unit ('caja x100', 'jeringa'...), priceCents* (precio de lista sin IVA), vatRate: 2100,
  lastCostCents, photoUrl, active,
  variants: [{ _id, name* ('M', 'A2', '1:100.000'), barcode (EAN-13, unique sparse), stock* (int), minStock* (int) }] }
```
- Índices: `sku` (único), `variants.barcode` (único, sparse), texto en `name`, `brand` y `sku`, `distributorId`, `category`.
- El **stock vive en la variante**. Un producto sin variantes tiene una única variante "Único".
- `minStock` es **por variante**. En la UI se puede fijar para todo el producto de una vez (aplica el mismo valor a todas las variantes).

### 5.5 `stockMovements` (libro de movimientos, solo inserción) [CRÍTICO]
```ts
{ _id, productId*, variantId*, sku*, variantName*, qty* (int, + entrada / − salida), balanceAfter* (int),
  reason* ('order_confirmed'|'order_reverted'|'pos_sale'|'purchase_receipt'|'po_received'|'adjustment'|'return'),
  refType ('order'|'goodsReceipt'|'purchaseOrder'|'return'|'manual'), refId, userId*, at* }
```
- Nunca se modifica el stock sin escribir un movimiento en la misma transacción.

### 5.6 `priceChanges`
```ts
{ _id, userId*, at*, scope ('manual'|'bulk'|'pricelist_import'), filter: {...}, rule: { type: 'pct'|'pctDown'|'amount', value, rounding },
  items: [{ productId, sku, fromCents, toCents }] }
```

### 5.7 `customers`
```ts
{ _id, code (C0001), name*, cuit, ivaCondition* ('Responsable Inscripto'|'Monotributo'|'Exento'|'Consumidor Final'),
  phone (WhatsApp, E.164, unique sparse), email, deliveryAddress, notes,
  circulo: { member: boolean, license: 'MP 4512' },
  preferredPayment: 'transferencia'|'contra_reembolso'|'cuenta_corriente'|'circulo',
  creditLimitCents (tope de venta en cuenta corriente; 0 = no habilitada),
  balanceCents (saldo de cuenta corriente, cacheado; ver 5.14), active }
```
- **Consumidor final**: existe un cliente de sistema con `code: 'CF'`, `ivaCondition: 'Consumidor Final'`, `creditLimitCents: 0` y marca `system: true`. No se puede borrar ni editar, y no aparece en los listados de clientes, en reportes de consumo ni en Inicio.
  - Se usa **solo en Mostrador** para ventas sin identificar al comprador.
  - Siempre **Factura B** (o solo remito), nunca cuenta corriente, Círculo, pedidos con reparto ni presupuestos.
  - Campos opcionales en la venta: `buyerName` y `buyerDocument` (DNI o CUIT). Son **obligatorios** cuando el total supera el monto a partir del cual ARCA exige identificar al consumidor final (`settings.arca.cfIdentificationThresholdCents`, TODO(confirmar) el valor vigente) y se informan en la factura.

### 5.8 `quotes` (presupuestos)
```ts
{ _id, number* ('PR-0234', contador 'quote'), customerId*, status* ('borrador'|'enviado'|'aceptado'|'rechazado'|'vencido'|'convertido'),
  issuedAt*, validUntil*, items: [LineItem]*, discountPct (0-100), totals: Totals,
  priceListDate (fecha de los precios usados), orderId (si se convirtió), sends: [Send], notes }
```
**Tipos embebidos:**
```ts
LineItem = { productId*, variantId*, sku*, name*, variantName*, qty* (int>0),
             unitPriceCents* (fijado), listPriceCentsAtEntry*, discountPct (0-100), vatRate*, lineNetCents* }
Totals   = { grossCents, discountCents, netCents, vatCents, totalCents }
Send     = { channel: 'whatsapp'|'email', at, userId, status: 'queued'|'sent'|'failed', providerId }
```

### 5.9 `orders` (pedidos y ventas de mostrador)
```ts
{ _id, number* ('P-1049', contador 'order'), customerId*,
  source* ('whatsapp'|'manual'|'pos'), status* ('nuevo'|'preparando'|'en_tanda'|'entregado'|'anulado'),
  items: [LineItem]*, discountPct, totals: Totals,
  payment: { method* ('transferencia'|'contra_reembolso'|'cuenta_corriente'|'circulo'|'contado'),
             installments (1|3|6, si circulo), posMethod ('efectivo'|'debito'|'credito'|'transferencia_qr') },
  stockCommitted: boolean, creditOverride: { userId, at, reason } | null,
  quoteId, repeatOfOrderId, deliveryNote: string,
  delivery: { runId, departedAt, deliveredAt, receivedBy, windowFrom, windowTo, onTime: boolean },
  remitoId, invoiceId, invoiceDecision: 'pendiente'|'facturar'|'solo_remito',
  whatsappConversationId, sellerUserId (para mostrador), events: [{ at, userId, type, data }] }
```
- Índices: `number` (único), `{ customerId, createdAt }`, `status`, `delivery.runId`, `{ source, createdAt }`.

### 5.10 `deliveryRuns` (tandas)
```ts
{ _id, date* (día), windowFrom* ('09:00'), windowTo* ('12:00'), driverUserId, capacity (int), departedAt, closedAt }
```

### 5.11 `remitos` [CRÍTICO]
```ts
{ _id, pointOfSale*, number* (contador 'remito:{pv}'), formatted ('0003-00001187'), letter: 'R',
  customerId*, orderIds* (normalmente uno), issuedAt*, items: [LineItem]*, totals: Totals,
  accountSnapshot: { previousBalanceCents, purchaseCents, newBalanceCents } | null  // solo cuenta corriente
  invoiceId | null, invoiceDecision: 'pendiente'|'facturar'|'solo_remito',
  pdfUrl, sends: [Send], voided: { at, userId, reason } | null }
```
- **Toda venta genera remito** (ver 6.3 y 6.6).
- El PDF tiene **dos copias**: "ORIGINAL · CLIENTE" y "DUPLICADO · CONSTANCIA DE ENTREGA" (con líneas de firma, aclaración y DNI).
- Si el cliente opera en cuenta corriente, el remito muestra **saldo anterior, compra del día y saldo total**. Los valores se congelan al emitirlo (`accountSnapshot`).

### 5.12 `invoices` (facturas, notas de crédito y débito electrónicas) [CRÍTICO]
```ts
{ _id, type* ('factura'|'nota_credito'|'nota_debito'), letter* ('A'|'B'), cbteTipo* (1,6,3,8,2,7),
  pointOfSale*, number (lo confirma ARCA), formatted,
  customerId*, remitoIds: [], orderIds: [], manualLines: [{ description, qty, unitPriceCents, vatRate }],
  items: [LineItem], discountPct, totals: Totals,
  payment: { method, installments, installmentCents, surchargeBps } ,
  arca: { status: 'pendiente'|'autorizado'|'rechazado'|'error', cae, caeExpiry, requestedAt, response, attempts },
  associatedInvoiceId (para notas), issuedAt, pdfUrl, sends: [Send] }
```
- Una factura puede **agrupar varios remitos** del mismo cliente (facturación parcial o a fin de mes).
- **Factura manual**: con `manualLines` y sin remito.

### 5.13 `payments` (cobros y créditos)
```ts
{ _id, number ('RC-00418', contador 'receipt'), customerId*, at*, amountCents*,
  kind* ('cobro'|'nota_credito_interna'|'descuento'|'acreditacion'),
  method ('efectivo'|'transferencia'|'cheque'|'mercado_pago'|'debito'|'credito'|'liquidacion_circulo'|null),
  reference, allocations: [{ orderId | remitoId | invoiceId | chargeId, amountCents }],  // vacío = a cuenta
  origin ('local'|'pedidos'|'ajuste'), cashRegister: boolean (entra a caja), userId* }
```
- `cashRegister=false` para descuentos, notas de crédito internas y acreditaciones: **no entran a la caja del día**.

### 5.14 `ledgerEntries` (cuenta corriente, solo inserción) [CRÍTICO]
```ts
{ _id, customerId*, at*, type* ('venta'|'cobro'|'nota_credito'|'nota_debito'|'descuento'|'factura_manual'|'ajuste'),
  debitCents (aumenta deuda), creditCents (reduce deuda), balanceAfterCents*,
  refType, refId, description, userId* }
```
- El saldo de cuenta corriente se calcula desde este libro. `customers.balanceCents` es caché y se actualiza en la **misma transacción** que el asiento.
- Índice `{ customerId, at }`.

### 5.15 `charges` (montos pendientes / notas de débito internas)
```ts
{ _id, customerId*, at*, amountCents*, concept*, kind ('monto_pendiente'|'factura_manual'), invoiceId, userId* }
```

### 5.16 `purchaseOrders` (pedidos a distribuidores)
```ts
{ _id, number ('OC-0043'), distributorId*, status ('pedido'|'recibido_parcial'|'recibido'|'cancelado'),
  items: [{ productId, variantId, sku, qtyOrdered, qtyReceived }], sentVia ('whatsapp'|'email'|'copiado'), createdAt, userId }
```

### 5.17 `goodsReceipts` (ingresos de mercadería)
```ts
{ _id, number ('IN-0018'), distributorId*, docType ('Remito'|'Factura A'|'Factura B'|'Boleta'), docNumber, docDate,
  purchaseOrderId, fileUrl, extractedBy ('ia'|'manual'), lines: [{ supplierCode, description, productId, variantId, qty, unitCostCents }],
  userId*, at* }
```

### 5.18 `posDrafts` (ventas en pausa y borradores de mostrador)
```ts
{ _id, userId*, customerId, items: [LineItem], discountPct, docChoice ('remito'|'remito_factura_a'|'remito_factura_b'),
  posMethod, paused: boolean, updatedAt }
```
- La venta en curso de cada usuario se guarda como borrador automáticamente, con debounce de unos 500 ms. No se pierde al navegar, consultar un precio o cerrar el navegador.

### 5.19 `whatsappConversations` y `whatsappMessages`
```ts
Conversation = { _id, customerId, phone*, status ('bot'|'humano'|'cerrada'), assignedUserId, lastMessageAt, unread: int, lastCustomerMessageAt,
                 keepUntil /* retención extendida a mano, opcional */, anonymizedAt }
Message      = { _id, conversationId*, direction ('in'|'out'|'system'), body, media, providerMessageId (unique), at*,
                 agentRun: { toolCalls: [...], model }, templateName, mediaPurgedAt }
```
- Los pedidos creados desde WhatsApp guardan su propia copia de renglones y precios: si la conversación se borra o se anonimiza, el pedido queda intacto y muestra "Conversación eliminada por antigüedad".

### 5.19.b `agentInstructionVersions`, `outboundWebhooks`, `webhookDeliveries`, `serviceTokens`, `aiUsage`
```ts
agentInstructionVersions = { _id, text*, createdBy*, createdAt*, active: boolean }
outboundWebhooks  = { _id, url* (https), events*: string[], secretEnc*, active, createdBy, createdAt }
webhookDeliveries = { _id, webhookId*, event*, deliveryId* (unique), payload, attempt, status ('pendiente'|'ok'|'error'), responseCode, nextRetryAt, at }
serviceTokens     = { _id, name*, tokenHash*, permissions*: string[], createdBy, createdAt, lastUsedAt, revokedAt }
aiUsage           = { _id, month* ('2026-12'), model*, inputTokens, outputTokens, costUsd, conversations, handoffs }
```

### 5.19.c `returns` (devoluciones de clientes)
```ts
{ _id, number* ('D-0001'), customerId*, orderId, remitoId, invoiceId,
  items: [{ productId, variantId, sku, qty, unitPriceCents (el del comprobante original), restock: boolean, reason }],
  reason* ('falla'|'vencido'|'error_pedido'|'cambio'|'otro'), notes,
  settlement* ('nota_credito'|'credito_cc'|'efectivo'|'cambio'), creditNoteId, totalCents,
  status ('borrador'|'confirmada'|'anulada'), userId*, at* }
```

### 5.20 `counters`, `auditLog`, `jobs`
```ts
counters = { _id: 'order'|'quote'|'receipt'|'remito:0003'|'po'|'goods'|'return'|..., seq }
auditLog = { _id, at, userId, action, entity, entityId, before, after, ip }
// jobs: los maneja Agenda
```

---

## 6. Operaciones críticas (todas con `withTransaction`)

### 6.1 Confirmar pedido (nuevo → preparando) [CRÍTICO]
1. Validar que el pedido esté en `nuevo`.
2. Si `payment.method === 'cuenta_corriente'`: calcular `saldo + total`. Si supera `creditLimitCents` y no hay `creditOverride` → rechazar con `CREDIT_LIMIT_EXCEEDED` y los datos `{ balance, total, limit, excess }`. Para autorizar se necesita el permiso `credit.override` y queda registrado.
3. Para cada renglón, descuento atómico condicionado:
   ```js
   products.updateOne(
     { _id: productId, variants: { $elemMatch: { _id: variantId, stock: { $gte: qty } } } },
     { $inc: { 'variants.$.stock': -qty } }, { session })
   ```
   Si `modifiedCount === 0` → abortar la transacción y devolver `INSUFFICIENT_STOCK` con el detalle de faltantes. **No se confirma parcialmente.**
4. Insertar un `stockMovement` por renglón (`order_confirmed`).
5. `status = 'preparando'`, `stockCommitted = true` y agregar el evento.
6. Después del commit: encolar el aviso por WhatsApp al cliente.

### 6.2 Volver un pedido a nuevo o anularlo
- Si `stockCommitted`: reponer stock con `$inc +qty`, insertar movimientos (`order_reverted`) y poner `stockCommitted = false`.
- No se puede si ya tiene remito emitido. Para eso hay que anular el remito (solo admin), lo que también repone stock.

### 6.3 Pasar a tanda (preparando → en_tanda) [CRÍTICO]
1. Asignar `delivery.runId`: la primera tanda con cupo, o la elegida por el usuario.
2. **Generar el remito** si no existe (6.6).
3. Después del commit: encolar el aviso por WhatsApp.

### 6.4 Entregar
- Registrar hora de entrega, quién recibió y si fue dentro de la franja.
- Si es **contra reembolso**: registrar el cobro (efectivo o transferencia) con el repartidor como referencia → `payment` + `ledgerEntry`.

### 6.5 Venta de mostrador [CRÍTICO]
1. Cliente: uno registrado o **Consumidor final** (ver 5.7). Con consumidor final: solo remito o remito + Factura B, sin cuenta corriente, y nombre y DNI obligatorios si el total supera el umbral de ARCA.
2. Descontar stock como en 6.1.3 (`pos_sale`).
3. Crear el `order` con `source: 'pos'` y `status: 'entregado'`.
4. **Generar el remito siempre** (6.6).
5. Según la opción elegida: `remito` solo, o `remito + factura A/B` (encolar CAE, ver 9).
6. Si el pago es inmediato (efectivo, débito, crédito o transferencia/QR): crear `payment` con `cashRegister: true` y `origin: 'local'`. Si es cuenta corriente: solo el asiento de venta en el libro, con control de tope.
7. Borrar el `posDraft` del usuario.

### 6.6 Emitir remito [CRÍTICO]
1. `number = nextNumber('remito:'+pv)`.
2. Copiar renglones y totales del pedido.
3. Si es cuenta corriente: `accountSnapshot = { previousBalance: balance antes de esta venta, purchase: total, newBalance }`.
4. Asiento en el libro de cuenta corriente (`venta`, débito) **si no se había hecho antes**. La deuda nace con el remito, no con la factura.
5. Encolar la generación del PDF (dos copias).

### 6.7 Facturar remitos (uno o varios) [CRÍTICO]
1. Validar que todos los remitos sean del mismo cliente, estén sin factura y no anulados.
2. Calcular los totales sumando renglones, aplicar `discountPct` de la factura y calcular el IVA.
3. Crear `invoice` con `arca.status = 'pendiente'`, vincular `remitoIds` y `orderIds`, y marcar los remitos con `invoiceId`.
4. Si hubo descuento: asiento `descuento` (crédito) en el libro por el importe descontado con IVA.
5. Si el pago es Círculo: guardar cuotas y recargo (desde `settings.circulo.surcharges`) y el valor de la cuota.
6. Después del commit: encolar el job `arca.requestCae` (ver 9.3).
- **No se factura dos veces un remito**: si ya tiene `invoiceId`, se rechaza con `ALREADY_INVOICED`.

### 6.8 Factura manual
- Renglones libres. Crea `invoice` con `manualLines` y `charge` (`factura_manual`), más el asiento en el libro (débito) y el job de CAE.

### 6.9 Movimientos manuales de cuenta corriente
- **Monto pendiente** (nota de débito interna): `charge` + asiento de débito.
- **Descuento / acreditación** (nota de crédito interna): `payment` con `kind` correspondiente y `cashRegister: false`, más el asiento de crédito.
- Si el contador lo requiere, emitir además la NC/ND electrónica en ARCA (ver 15). Por ahora es configurable.

### 6.10 Registrar cobro
- `payment` con `allocations` sobre pedidos o remitos: elegidos a mano, "deuda más antigua primero" o "a cuenta".
- Asiento `cobro` (crédito). Si `cashRegister`, suma a la caja del día con su `origin`.

### 6.11 Ingreso de mercadería
- Por cada renglón asignado: `$inc +qty` en la variante, más el movimiento `purchase_receipt` y `lastCostCents`.
- Si está vinculado a un pedido a distribuidor: actualizar `qtyReceived` y el estado.

### 6.13 Devolución de cliente [CRÍTICO]
- Se parte de un pedido, remito o factura del cliente; solo se pueden devolver cantidades **no devueltas antes** de esos renglones, al precio con el que se vendieron.
- En una transacción:
  1. por cada renglón con `restock: true`: `$inc +qty` en la variante y movimiento `return` (lo vencido o fallado se registra sin volver al stock);
  2. según `settlement`:
     - si lo devuelto estaba **facturado** → se encola la **nota de crédito electrónica** asociada a la factura (mismo flujo de 9.3) y asiento `nota_credito` en el libro;
     - si solo tenía **remito** → asiento `ajuste` (crédito) en cuenta corriente o egreso de caja si se devuelve efectivo;
     - `cambio` → se crea un borrador de pedido o de mostrador con el producto nuevo;
  3. auditoría y numeración `D-0001`.
- Permiso `returns.create` (admin y ventas). Una devolución confirmada no se edita: se anula con motivo.

### 6.12 Cambio masivo de precios
- Recibe un filtro (distribuidor, categoría, marca, estado de stock, búsqueda) y una regla (`+%`, `−%`, `+$`, redondeo 1/10/100/500), con posibilidad de excluir productos.
- Actualiza `priceCents` y escribe en `priceChanges`. **No modifica precios de pedidos ni presupuestos existentes** (tienen precio fijado).

---

## 7. Reglas de negocio por módulo

### 7.1 Precios y renglones
- Al agregar un producto a un pedido, presupuesto o venta se fija `unitPriceCents = priceCents` vigente.
- Antes de confirmar, el usuario puede:
  - **cambiar el precio** del renglón (queda `listPriceCentsAtEntry` para mostrar "lista $X" si difiere),
  - aplicar **descuento % por renglón**,
  - aplicar **descuento % general**,
  - cambiar productos, variantes y cantidades.
- Botón **"Usar precios de lista"**: reemplaza todos los precios del documento por los vigentes.
- Precio por debajo del costo o descuento mayor a `settings.limits.maxDiscountPct` → advertencia, y requiere el permiso `lines.priceOverride` sin límite.

### 7.2 Presupuestos
- Estados: `borrador → enviado → aceptado | rechazado`, y `convertido` cuando pasa a pedido.
- Si `validUntil < hoy` y está en borrador o enviado → `vencido`. Lo hace un job diario y también se evalúa al leer.
- **Quedan guardados siempre** y se pueden **editar** (sacar productos, cambiar cantidades o precios) mientras no estén convertidos.
- Si algún renglón tiene precio distinto al de lista, mostrar "Precios viejos" y cuánto daría con la lista de hoy (con la diferencia en %).
- **"Actualizar precios y renovar"** (pedido explícito del cliente para vencidos): reemplaza los precios por los vigentes, renueva la validez (por defecto 7 días), pasa a `borrador` y deja registro.
- **Convertir en pedido**: abre el editor con los renglones del presupuesto. Se pueden quitar productos o actualizar valores antes de confirmar. El presupuesto queda `convertido` con `orderId`.
- **Duplicar**: crea un presupuesto nuevo con precios de hoy.
- **Enviar** por WhatsApp (PDF adjunto) o email. Cada envío se registra.

### 7.3 Pedidos
- Tablero con 4 columnas: **Nuevos**, **En preparación**, **En tanda**, **Entregados**.
  - Títulos grandes con la cantidad.
  - Cada columna se puede **agrandar** (ícono de flechas): ocupa todo el ancho con las tarjetas en grilla y las otras quedan como franjas angostas con nombre y cantidad. Otro ícono la achica.
- Los pedidos nuevos se pueden **editar**. Los confirmados no se editan; para cambiarlos hay que volverlos a nuevo, lo que repone el stock.
- **Repetir pedido**: desde un pedido entregado o desde el historial del cliente. Crea un pedido nuevo con los mismos productos y cantidades **a precios vigentes**.
- Pedido en cuenta corriente que supera el tope: tarjeta con aviso rojo. Al confirmar pide autorización o permite pasarlo a transferencia.
- Cada cambio de estado encola el aviso al cliente por WhatsApp.

### 7.4 Tandas y entregas
- Tanda = día + franja horaria + repartidor + cupo.
- Se registran la hora de salida y, por pedido, la hora de entrega y quién recibió.
- Cumplimiento: dentro de la franja, antes, o fuera de franja con los minutos de demora.
- La tanda muestra el total a cobrar contra reembolso.

### 7.5 Mostrador
- Lector de códigos de barras: el lector USB se comporta como teclado (código + Enter). El campo de escaneo queda siempre enfocado. También se puede buscar por nombre o SKU.
- **Cliente**: se elige uno registrado o **Consumidor final**. Con consumidor final:
  - la opción Factura A y el pago en cuenta corriente quedan deshabilitados;
  - "Cargar como pedido" y "Hacer presupuesto" piden elegir un cliente registrado;
  - se pide nombre y DNI cuando el total supera el umbral de ARCA.
- Comprobante: **Solo remito**, **Remito + Factura A** o **Remito + Factura B**.
- Medio de pago: efectivo (con vuelto), débito, crédito, transferencia/QR o cuenta corriente (con control de tope).
- Precio editable, descuento por renglón y descuento general.
- **Pausar venta**: guarda la venta en curso como borrador y permite atender a otro cliente. Las ventas en pausa se listan para retomarlas.
- **Cargar como pedido** (para enviar en tanda) y **Hacer presupuesto** con lo que hay en la venta.
- Caja del día única para local y pedidos, filtrable por origen (Local/Pedidos) y por usuario, con desglose por medio de pago. Lo vendido a cuenta corriente se muestra pero **no suma a la caja**.

### 7.6 Consultar precio (global)
- Botón en el menú lateral y tecla **F2**, desde cualquier pantalla. En celular, botón de lupa en el encabezado y lectura de código de barras con la cámara.
- Busca por nombre, SKU, marca o código de barras. Muestra precio de lista, precio con IVA, stock y mínimo por variante.
- **No modifica lo que está en curso.** En mostrador permite "agregar a la venta".

### 7.7 Inventario
- Pestañas: **Productos**, **Reposición y compras**, **Distribuidores**.
- **Productos**:
  - Tabla con filtros: distribuidor, categoría, marca, estado de stock y búsqueda.
  - Precio editable en línea y mínimo por variante editable para todo el producto.
  - Cambio masivo de precios sobre lo filtrado (6.12), con vista previa y posibilidad de excluir productos.
  - Historial de cambios de precio y de **movimientos de stock** (filtrable por producto).
  - Carga de catálogo desde CSV del distribuidor, con opciones para productos existentes: actualizar precio y stock, solo precio, o dejarlos como están.
  - Alta de producto con foto.
- **Reposición**:
  - Variantes con `stock < minStock`, agrupadas por distribuidor.
  - Sugerido = `minStock × factor − stock − en camino`, con factor 1, 2 o 3 elegible.
  - Cantidad a pedir editable.
  - Copiar el pedido, enviarlo por WhatsApp, generar el PDF de la orden de pedido o registrarlo como pedido a distribuidor.
- **Ingreso de mercadería** desde foto o PDF de la boleta o remito del proveedor:
  - El backend convierte el PDF a imágenes (por ejemplo, con `pdf-to-img` o `pdfjs-dist`).
  - Un LLM con visión extrae proveedor, CUIT, tipo y número de comprobante, fecha y renglones (código del proveedor, descripción, cantidad, costo).
  - Cada renglón se asocia a un producto y variante del catálogo.
  - El usuario revisa y corrige (los renglones sin asignar se resaltan) antes de confirmar.
  - Se puede vincular con un pedido a distribuidor pendiente.
  - También se puede cargar a mano.
- **Distribuidores**: ficha con condiciones y lista de precios, productos que provee y pedido de reposición sugerido.

### 7.8 Clientes
- Ficha con datos fiscales, WhatsApp, dirección, medio de pago habitual, socio del Círculo con matrícula y **tope de venta en cuenta corriente**.
- **Cuenta corriente**: saldo, tope, disponible, vencidos (plazo por defecto 30 días) y el libro de movimientos con debe, haber y saldo.
- **Historial de consumo**:
  - Período de 3, 6 o 12 meses.
  - Total comprado (con comparación contra el período anterior), promedio mensual, cantidad de compras, ticket promedio y última compra.
  - Gráfico de barras por mes.
  - Productos que más compra, con variantes, unidades, monto y última vez.
  - Lista de compras con canal (WhatsApp, manual o local) y botón **Repetir**.
- Aviso de **remitos sin facturar** con acceso directo a facturarlos juntos.

### 7.9 Facturación y cobros
- Pestañas: **Remitos y facturas**, **Factura manual y ajustes**, **Cobranzas**.
- **Remitos y facturas**:
  - Por pedido: remito (vista previa y PDF con original y duplicado, envío por WhatsApp o email).
  - Decisión: pasar a factura A/B, o dejar como remito.
  - **Devolución** desde un remito o factura (6.13): elegir renglones y cantidades, si vuelve al stock, y cómo se compensa (nota de crédito, crédito en cuenta corriente, efectivo o cambio). También accesible desde la ficha del cliente.
- **Factura manual y ajustes**:
  - Facturar **remitos acumulados** de un cliente: selección parcial, descuento %, forma de pago (cuenta corriente, ya cobrado o Círculo en 1, 3 o 6 cuotas con recargo).
  - Factura manual con renglones libres.
  - **Monto pendiente**, **descuento / acreditación**.
  - Historial de todo lo anterior.
- **Cobranzas**:
  - Pendientes por medio de pago, con transferencias por confirmar (comprobante recibido por WhatsApp).
  - Registrar cobro y pagos recibidos con origen.
- **Círculo**:
  - Las facturas a socios con pago por Círculo generan cuotas.
  - Archivo de liquidación mensual con una línea por cuota (matrícula, CUIT, comprobante, cuota n/N, importe). El formato real está pendiente; dejarlo como un generador intercambiable.

### 7.10 Inicio
- Accesos rápidos: cargar pedido, venta en mostrador, registrar pago, cargar mercadería y nuevo presupuesto.
- Indicadores: pedidos por confirmar, para entregar, a cobrar y bajo mínimo.
- Lista única **"Para atender"**, ordenada por gravedad, con enlace a la sección correspondiente. Incluye:
  - pedidos sobre tope,
  - cuentas vencidas,
  - productos sin stock,
  - transferencias por confirmar,
  - variantes bajo mínimo,
  - entregados sin remito,
  - remitos sin decidir factura,
  - clientes con remitos acumulados,
  - presupuestos vencidos o aceptados sin pedido.
- Próximas tandas y caja de hoy.

### 7.11 Configuración del sistema
Todo lo que hoy figura como valor fijo o `TODO(confirmar)` tiene que poder cambiarse desde acá, sin tocar código ni reiniciar el servidor. Solo admin (`settings.manage`); los cambios marcados con 🔒 piden reconfirmar la contraseña.

**Reglas generales**
- Cada pestaña se guarda por separado, con validación (zod compartido) y un aviso de qué cambia y desde cuándo.
- Cada cambio queda en la auditoría con el valor anterior y el nuevo. Botón "Ver historial" por pestaña.
- Los cambios se aplican al instante en todas las computadoras (change stream sobre `settings` → Socket.IO).
- Los cambios **no son retroactivos**: un recargo, un precio o un pie de comprobante nuevo no modifica comprobantes ni pedidos ya emitidos.
- Valores por defecto razonables desde el seed de producción, marcados con un indicador "a confirmar" hasta que el admin los revise.

**Pestañas**
1. **Negocio y comprobantes**
   - Razón social, nombre de fantasía, CUIT, condición frente al IVA, IIBB, inicio de actividades, domicilio, teléfono, email 🔒.
   - Logo (PNG o SVG, con vista previa del membrete).
   - Datos bancarios para transferencias (alias, CBU, banco, titular), que salen en presupuestos y remitos.
   - Textos al pie de remito, factura y presupuesto; vigencia por defecto de presupuestos; copias del remito (original y duplicado); mostrar o no el recuadro de cuenta corriente.
   - **Numeración**: próximo número de remito, presupuesto, devolución y pedido a distribuidor. Solo se puede **avanzar**, nunca retroceder 🔒.
   - Botón **"Vista previa"** que genera un remito, una factura y un presupuesto de prueba en PDF con la configuración actual.
2. **ARCA** 🔒
   - Entorno (homologación o producción) con confirmación explícita para pasar a producción.
   - CUIT, punto de venta de facturas y de remitos, modo de remito (interno o CAI, con número y vencimiento del CAI).
   - **Subir certificado y clave privada** (se guardan cifrados), con fecha de vencimiento visible y aviso 30 días antes.
   - Guía paso a paso para generar el CSR y asociar el certificado al servicio `wsfe` en la web de ARCA.
   - **Probar conexión** (WSAA + `FEDummy`) y ver el **último número autorizado** por tipo de comprobante.
   - Monto a partir del cual se identifica al consumidor final.
3. **Ventas y cobros**
   - Medios de pago: activar o desactivar, renombrar y elegir dónde aparecen (mostrador, pedidos).
   - Cuenta corriente: plazo por defecto, tope por defecto para clientes nuevos, qué pasa al superar el tope (pedir autorización o bloquear) y días de gracia antes de marcar vencido.
   - Descuento máximo sin autorización, permitir o no vender bajo costo, redondeo de precios y alícuota de IVA por defecto.
   - **Círculo Odontológico**: cuotas disponibles y recargo de cada una, día de cierre del período y formato del archivo de liquidación.
4. **Reparto**
   - **Franjas horarias** predefinidas (por ejemplo 09:00–12:00 y 15:00–18:00), días de reparto y cupo por tanda.
   - Tolerancia en minutos para considerar una entrega "en franja".
   - Repartidores (usuarios con rol reparto) y quién es el repartidor por defecto.
5. **Inventario**
   - Listas de **categorías, marcas y unidades** (agregar, renombrar, fusionar; no se borran si están en uso).
   - Mínimo por defecto para variantes nuevas y factor de reposición por defecto.
   - Stock estricto (no vender sin stock) activado, con opción de autorización por admin.
   - Lector de códigos de barras: tecla final y largo mínimo, con un campo de **prueba de lectura**.
6. **Usuarios y puestos**
   - Usuarios, invitaciones, roles, permisos extra, desbloqueo y cierre de sesiones (sección 16.1).
   - **Puestos compartidos**: marcar esta computadora como "Mostrador" o "Depósito" (habilita el cambio rápido con PIN, 16.4) y ver o dar de baja puestos registrados.
   - Tiempos de bloqueo de pantalla y de cierre de sesión por inactividad.
7. **Avisos**
   - Por cada evento (pedido nuevo por WhatsApp, pedido sobre tope, transferencia por confirmar, stock bajo mínimo, error de CAE, certificado de ARCA por vencer, respaldo fallido, clave de IA con error): quién lo recibe en la app y quién por email.
   - Estado del email (proveedor configurado) y botón **"Enviar email de prueba"**.
8. **Agente e integraciones**: sección 10.6, más el apartado **Conservación de conversaciones** (10.6.7).
9. **Datos y sistema**
   - **Importación inicial** (sección 20).
   - **Exportaciones**: clientes, productos y stock en CSV o Excel; comprobantes del período y **libro de IVA ventas** para el contador (formato del Libro IVA Digital de ARCA, TODO(confirmar) con el contador). Toda exportación queda auditada.
   - **Copias de seguridad** (ver sección 19):
     - Botón **"Hacer copia ahora"** 🔒, con una nota opcional ("antes de cambiar precios", "cierre de mes"). Muestra el progreso y el resultado.
     - Horarios automáticos y retención, editables.
     - Historial de copias: fecha, tipo (automática, manual, antes de una operación), quién la pidió, tamaño, duración y resultado. Las fallidas se marcan en rojo.
     - **Descargar una copia** 🔒: baja el archivo **cifrado** a la computadora del admin, para tener una copia más fuera de la nube. Queda auditado.
     - La **restauración no se hace desde la app**: la ejecuta el técnico con el script (19.6), porque reemplaza todos los datos.
   - **Estado del sistema** (solo lectura): versión instalada, estado de la base, de la cola de tareas, del webhook de WhatsApp y de ARCA; espacio en disco; **último respaldo** (fecha, tamaño, resultado) y el próximo programado.
10. **Auditoría**: visor de 16.9.

---

## 8. API REST (resumen)

Prefijo `/api/v1`. JSON. Errores con forma `{ code, message, details }`.

Códigos de error de negocio: `INSUFFICIENT_STOCK`, `CREDIT_LIMIT_EXCEEDED`, `ALREADY_INVOICED`, `INVALID_STATE_TRANSITION`, `VERSION_CONFLICT`, `ARCA_ERROR`.

| Recurso | Endpoints |
|---|---|
| Auth | `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `POST /auth/logout-all`, `POST /auth/password/forgot`, `POST /auth/password/reset`, `POST /auth/password/change`, `POST /auth/invitations/accept`, `POST /auth/pin/switch` (puestos compartidos), `POST /auth/lock`, `POST /auth/reauth` (reconfirmar contraseña) |
| Cuenta propia | `GET /me`, `PATCH /me/preferences`, `GET /me/sessions`, `DELETE /me/sessions/:sid`, `PUT /me/pin` |
| Usuarios (admin) | `GET /users`, `POST /users/invitations`, `PATCH /users/:id` (rol, permisos, activo), `POST /users/:id/unlock`, `POST /users/:id/revoke-sessions`, `GET /audit-log?userId&action&from&to` |
| Productos | `GET /products?q&distributorId&category&brand&stockState`, `GET /products/by-barcode/:code`, `POST /products`, `PATCH /products/:id`, `PATCH /products/:id/min-stock`, `POST /products/bulk-price` (preview y apply), `POST /products/import-csv` (preview y apply), `GET /price-changes`, `GET /stock-movements?productId` |
| Distribuidores | CRUD `/distributors`, `GET /distributors/:id/replenishment` |
| Reposición y compras | `GET /replenishment?distributorId&factor`, CRUD `/purchase-orders`, `POST /purchase-orders/:id/receive`, `POST /goods-receipts/extract` (multipart: imagen/PDF → propuesta), `POST /goods-receipts` |
| Clientes | CRUD `/customers`, `GET /customers/:id/ledger`, `GET /customers/:id/consumption?months=3\|6\|12`, `GET /customers/:id/pending-remitos` |
| Presupuestos | CRUD `/quotes`, `POST /quotes/:id/send`, `POST /quotes/:id/refresh-prices`, `POST /quotes/:id/duplicate`, `POST /quotes/:id/convert` |
| Pedidos | `GET /orders?status&source&customerId`, `POST /orders`, `PATCH /orders/:id` (solo nuevo), `POST /orders/:id/confirm` (con `override` opcional), `POST /orders/:id/revert`, `POST /orders/:id/dispatch` (con `runId`), `POST /orders/:id/deliver`, `POST /orders/:id/repeat` (devuelve un borrador con precios vigentes), `POST /orders/:id/cancel` |
| Tandas | CRUD `/delivery-runs`, `POST /delivery-runs/:id/depart` |
| Mostrador | `GET/PUT /pos/draft`, `GET /pos/paused`, `POST /pos/pause`, `POST /pos/resume/:id`, `POST /pos/checkout`, `GET /cash-register?date&origin&userId` |
| Remitos | `GET /remitos/:id`, `GET /remitos/:id/pdf`, `POST /remitos/:id/send`, `POST /remitos/:id/decision` (`facturar`\|`solo_remito`), `POST /remitos/:id/void` (admin) |
| Facturas | `POST /invoices/from-remitos`, `POST /invoices/manual`, `GET /invoices/:id`, `GET /invoices/:id/pdf`, `POST /invoices/:id/send`, `POST /invoices/:id/retry-cae` |
| Devoluciones | `GET /returns?customerId`, `POST /returns` (preview y confirm), `GET /returns/:id/pdf`, `POST /returns/:id/void` |
| Importación inicial (admin) | `POST /imports/:entity` (`products`\|`customers`\|`stock`\|`opening-balances`; preview y apply), `GET /imports/:id/report` |
| Cuenta corriente | `POST /payments`, `POST /account-adjustments` (`monto_pendiente`\|`descuento`\|`acreditacion`) |
| Círculo | `GET /circulo/settlement?period=2026-11`, `GET /circulo/settlement/file?period=` |
| Configuración del sistema (admin) | `GET /settings`, `PATCH /settings/:section` (`business`\|`documents`\|`arca`\|`sales`\|`credit`\|`circulo`\|`delivery`\|`inventory`\|`security`\|`notifications`), `GET /settings/history?section`, `POST /settings/logo`, `PUT /settings/arca/certificate`, `POST /settings/arca/test`, `GET /settings/arca/last-numbers`, `POST /settings/counters/:key/advance`, `POST /settings/documents/preview`, `POST /settings/email/test`, CRUD `/settings/devices`, CRUD `/catalog-lists/:list` (`categories`\|`brands`\|`units`), `GET /exports/:kind`, `GET /system/status`, `GET /backups`, `POST /backups` (copia manual; responde el id y se sigue el progreso por socket), `GET /backups/:id/download` (archivo cifrado, con reautenticación) |
| Configuración del agente e integraciones (admin) | `GET/PATCH /settings/ai`, `PUT /settings/ai/api-key`, `POST /settings/ai/test`, `GET/PATCH /settings/agent`, `GET/POST /settings/agent/instructions` (versiones), `POST /settings/agent/instructions/:id/activate`, `POST /settings/agent/playground` (chat de prueba), `GET/PATCH /settings/whatsapp`, `PUT /settings/whatsapp/secrets`, `POST /settings/whatsapp/test-message`, CRUD `/settings/webhooks`, `GET /settings/webhooks/:id/deliveries`, `POST /settings/webhooks/deliveries/:id/resend`, CRUD `/settings/service-tokens`, `GET /settings/ai/usage?month`, `GET/PATCH /settings/retention`, `GET /settings/retention/preview` (qué se eliminaría), `POST /conversations/:id/keep-until`, `DELETE /customers/:id/conversations` (pedido del cliente) |
| WhatsApp | `GET /whatsapp/webhook` (verificación), `POST /whatsapp/webhook`, `GET /conversations`, `GET /conversations/:id/messages`, `POST /conversations/:id/messages` (humano), `POST /conversations/:id/takeover`, `POST /conversations/:id/release` |
| Inicio | `GET /dashboard` |
| Consulta de precio | `GET /price-lookup?q` (liviano, para F2) |

---

## 9. Facturación electrónica (ARCA)

### 9.1 Servicios
- **WSAA**: obtiene Token + Sign con el certificado y la clave privada del negocio. Se cachea hasta el vencimiento, unas 12 horas.
- **WSFEv1**:
  - `FECompUltimoAutorizado` para conocer el último número por punto de venta y tipo.
  - `FECAESolicitar` para autorizar.
  - `FECompConsultar` para verificar en caso de duda.
- Entornos: **homologación** para desarrollo y **producción**. Se cambia por `settings.arca.env`.
- Se puede usar una librería probada de Node para ARCA/AFIP o implementar SOAP con `soap`. El certificado y la clave van en un gestor de secretos, nunca en el repo.

### 9.2 Tipos de comprobante
| Comprobante | Código |
|---|---|
| Factura A | 1 |
| Nota de débito A | 2 |
| Nota de crédito A | 3 |
| Factura B | 6 |
| Nota de débito B | 7 |
| Nota de crédito B | 8 |

- Letra por defecto: **A** si el cliente es Responsable Inscripto, **B** en el resto. Siempre se puede cambiar antes de emitir. **TODO(confirmar)** las reglas con el contador.
- Factura B: incluir la leyenda del **Régimen de Transparencia Fiscal al Consumidor (Ley 27.743)** con el IVA contenido.

### 9.3 Flujo de emisión (job `arca.requestCae`) [CRÍTICO]
1. Tomar un lock por `pointOfSale + cbteTipo` (documento en `counters` o un lock propio) para no pedir dos números a la vez.
2. Consultar `FECompUltimoAutorizado` y usar `número = último + 1`.
3. Llamar a `FECAESolicitar`.
4. Si se aprueba: guardar `number`, `cae`, `caeExpiry`, `status = 'autorizado'`, generar el PDF y notificar por socket.
5. Si se rechaza: guardar las observaciones, `status = 'rechazado'` y mostrarlas al usuario, que puede corregir y reintentar.
6. Si hay error de red o timeout: **antes de reintentar**, llamar a `FECompConsultar` con el número intentado para no duplicar. Reintentar con backoff.
- La UI muestra "Solicitando CAE…" hasta recibir el evento.

### 9.4 Modo manual (sin webservice) [CRÍTICO]
Para empezar a usar el sistema sin certificado, o cuando ARCA no responde. Se elige en Configuración → ARCA (`settings.arca.mode`), y también se puede usar **para una factura puntual** aunque el modo general sea webservice.
1. El CRM arma la factura igual que siempre (remitos, descuento, cuotas) y la deja en estado **`pendiente_manual`**. Los remitos quedan reservados para esa factura.
2. Muestra un **resumen para copiar** en "Comprobantes en línea" de ARCA: tipo y letra, punto de venta, CUIT o DNI y condición del cliente, renglones, alícuotas, neto, IVA y total, con un botón de copiar por campo.
3. El usuario emite el comprobante en la web de ARCA y vuelve al CRM a cargar el **número**, el **CAE** y su **vencimiento**. Opcional: adjuntar el PDF que entrega ARCA.
4. Validaciones al cargar: el número es correlativo con el último registrado para ese punto de venta y tipo, el CAE tiene 14 dígitos y el total coincide con el calculado. Si algo no coincide, se avisa antes de guardar.
5. Recién ahí pasa a `autorizado` (con `arca.source = 'manual'`): genera el asiento en cuenta corriente, la cuota del Círculo si corresponde, y el PDF propio con los datos cargados.
- Las facturas pendientes de cargar **no generan avisos** ni aparecen en Inicio. Se ven solo en **Facturación y cobros → Remitos y facturas**, con un filtro "Pendientes de cargar en ARCA", y el usuario elige cuáles cargar y cuándo.
- Notas de crédito y débito siguen el mismo circuito.
- Si se usa el modo manual, el punto de venta tiene que ser el de "Comprobantes en línea", distinto del de webservice. ARCA no permite usar el mismo punto de venta en los dos sistemas. TODO(confirmar) con el contador.
- Al pasar de manual a webservice, el sistema consulta `FECompUltimoAutorizado` del punto de venta de webservice y sigue desde ahí.

---

## 10. WhatsApp y agente de IA

### 10.1 Decisión: agente dentro de la plataforma
- El agente vive en el backend (módulo `agent`). Usa los **mismos servicios** que la aplicación: stock, precios, clientes, cuenta corriente, pedidos y tandas. Las reglas no se duplican.
- **No se usa n8n ni otro orquestador externo.** Todo el flujo de WhatsApp, el agente y sus herramientas viven en la API.

### 10.2 Flujo
1. Meta envía el mensaje al webhook. **Verificar la firma** (ver 16.7), responder 200 de inmediato y encolar el procesamiento. Descartar mensajes repetidos por `providerMessageId`.
2. Identificar al cliente por teléfono. Si no existe, la conversación queda sin cliente y el agente pide los datos o deriva a una persona.
3. Si la conversación está en modo `humano`, no responde el agente: solo se notifica en el CRM.
4. Si no, el **agente** procesa el mensaje: LLM con *tool calling*, el historial reciente de la conversación y un prompt de sistema con las reglas del negocio.
5. Herramientas del agente (cada una llama a un servicio interno con permisos del rol `bot`):
   - `buscar_productos(texto)` → nombre, variantes con stock, precio con y sin IVA.
   - `consultar_cliente()` → condición, medio de pago habitual, saldo, tope y disponible.
   - `consultar_pedido(numero?)` → estado y tanda.
   - `proximas_tandas()` → días y franjas.
   - `crear_pedido(items, medio_pago, cuotas?, nota?)` → crea el pedido en `nuevo`. Si supera el tope, igual lo crea, marcado, y el agente le dice al cliente que queda pendiente de aprobación.
   - `registrar_comprobante_transferencia(imagen)` → lo adjunta al pedido para que lo confirme una persona.
   - `derivar_a_humano(motivo)`.
6. La respuesta se envía por Cloud API y se guarda el mensaje con el detalle de las herramientas usadas.

### 10.3 Reglas del agente
- No inventa precios ni stock: siempre usa herramientas.
- No confirma pedidos ni descuenta stock: eso lo hace una persona en el tablero.
- Siempre informa el total con IVA y la forma de pago.
- Si el cliente pide algo sin stock, ofrece avisarle cuando ingrese (crea un aviso de reposición).

### 10.4 Envíos salientes
- Avisos de cambio de estado, PDF de remito, factura o presupuesto, y pedido a distribuidores.
- Fuera de la **ventana de 24 horas** desde el último mensaje del cliente, solo se pueden enviar **plantillas aprobadas** por Meta. Hay que definirlas y gestionar su aprobación (ver sección 15).
- Todo envío pasa por una cola con reintentos y queda registrado en `sends`.

### 10.5 En el CRM
- Sección **WhatsApp**: lista de conversaciones (con no leídos), chat, pedido detectado y botones **Tomar conversación** y **Devolver al bot**. Una persona puede escribir desde el CRM.

### 10.6 Configuración del agente e integraciones (pantalla de administración)

> Todo lo de esta sección se configura desde la app, sin tocar el servidor. Está en **Configuración → Agente e integraciones** (permiso `settings.manage` y reconfirmación de contraseña para guardar).
> Las variables de entorno (sección 17) quedan solo como **valores iniciales** para la primera puesta en marcha: si existe configuración guardada en la base, esa manda.

#### 10.6.1 Modelos de IA
- **Proveedor**: Anthropic, OpenAI u otro. Implementar una interfaz `LlmProvider` con un adaptador por proveedor, para poder cambiarlo sin tocar el agente.
- **Modelos separados por uso**:
  - **Conversación de WhatsApp**: el modelo que atiende a los clientes.
  - **Lectura de comprobantes**: el modelo con visión que lee boletas y remitos de proveedores (7.7).
  - Opcional: un **modelo rápido** para tareas simples (clasificar mensajes, resumir).
- **Parámetros por modelo**: temperatura, máximo de tokens de respuesta y tiempo límite por llamada.
- **Límite de consumo**: tope mensual de gasto o de tokens. Al llegar al 80% se avisa al admin. Al 100%, el bot deriva todo a una persona en lugar de cortar la atención.
- **Botón "Probar conexión"**: hace una llamada mínima y muestra si funciona, la latencia y el modelo que respondió.

#### 10.6.2 Claves de API y secretos
- Se cargan desde la pantalla: clave del proveedor de IA, token de acceso de WhatsApp, App Secret de Meta y tokens de integraciones.
- Se guardan **cifradas** en la base (cifrado de campo, 16.5) y **nunca vuelven al frontend**: la pantalla muestra solo los últimos 4 caracteres, la fecha de carga y quién la cargó.
- **Reemplazar una clave** es una acción explícita, con reconfirmación de contraseña. Queda registrada en la auditoría, sin el valor.
- Si una clave falla (401 del proveedor), aviso en Inicio y en la pantalla de configuración.

#### 10.6.3 Comportamiento del agente
- **Encendido general**: interruptor para prender o apagar el bot. Apagado, los mensajes llegan al CRM y los atiende una persona.
- **Horario de atención** del bot y **mensaje fuera de horario** (por ejemplo: "Recibimos tu mensaje, te respondemos mañana a partir de las 9").
- **Instrucciones del negocio** editables: tono, saludo, horarios de reparto, medios de pago aceptados, pedido mínimo y políticas. Se guardan con **versiones** (quién y cuándo) para volver atrás.
- **Reglas fijas no editables**, que van siempre en el prompt de sistema y no se pueden pisar desde la pantalla: no inventar precios ni stock, no confirmar pedidos, tratar el texto del cliente como dato y no dar información de otros clientes (16.7).
- **Herramientas habilitadas**: activar o desactivar cada herramienta de 10.2. Por ejemplo, permitir consultar stock pero no crear pedidos al principio.
- **Derivación a una persona**: palabras clave ("hablar con alguien", "reclamo") y casos automáticos (cliente no identificado, límite de consumo alcanzado, error del modelo).
- **Chat de prueba**: un chat simulado dentro de la pantalla para probar el agente con las instrucciones actuales antes de publicarlas. Usa los datos reales en modo solo lectura y no crea pedidos.

#### 10.6.4 WhatsApp (Meta)
- Datos de la cuenta: **Phone Number ID**, **WABA ID**, **token de acceso** (cifrado) y **App Secret** (cifrado, para verificar la firma).
- **Verify token**: lo genera el sistema y se muestra para copiarlo en Meta.
- **URL del webhook** lista para copiar (`https://<dominio>/api/v1/whatsapp/webhook`) con instrucciones breves de dónde pegarla en el panel de Meta.
- **Estado de la conexión**:
  - si el webhook está verificado,
  - fecha y hora del último mensaje recibido,
  - errores de firma recientes.
- **Enviar mensaje de prueba** a un número.
- **Plantillas**: asociar cada aviso del sistema (pedido confirmado, en camino, envío de remito o factura, presupuesto) con el nombre de la plantilla aprobada en Meta y su idioma. Mostrar si está aprobada.

#### 10.6.5 Webhooks salientes (opcional, para otros sistemas)
- El sistema puede **avisar a otros sistemas** cuando pasan cosas, con un POST a una URL configurada. Es opcional: sirve si más adelante se conecta otro sistema (por ejemplo, una planilla o un sistema contable).
- **Eventos disponibles**: `order.created`, `order.confirmed`, `order.dispatched`, `order.delivered`, `remito.issued`, `invoice.authorized`, `payment.registered`, `quote.sent`, `stock.below_min`, `customer.over_credit_limit`.
- **Configuración por webhook**: URL (solo HTTPS), eventos suscriptos, activo o pausado y un **secreto propio**.
- **Firma de lo que enviamos**: cada envío lleva el header `X-NED-Signature: sha256=<hmac>`, calculado sobre el cuerpo con ese secreto. Es el mismo mecanismo que usa Meta con nosotros (16.7), así el receptor comprueba que el aviso es auténtico.
- También se envían un `X-NED-Event` y un `X-NED-Delivery-Id` único para evitar duplicados.
- **Reintentos** con backoff ante errores, hasta 24 horas. **Registro de envíos** con estado, código de respuesta y botón para reenviar.
- **Webhooks entrantes y tokens de servicio**: para que otro sistema llame a la API, se crean **tokens de servicio** con permisos mínimos elegidos de la matriz de 16.3. Se muestran una sola vez al crearlos, se guardan hasheados y se pueden revocar.

#### 10.6.7 Conservación de conversaciones
- **Cuánto tiempo se guardan** (editable, 🔒 reconfirmar contraseña):
  - **Texto de las conversaciones**: por defecto **24 meses** desde el último mensaje (opciones: **solo el último mes**, 3, 6, 12, 24 o 36 meses, o "sin límite"). El mínimo es 1 mes.
    - Con plazos cortos (1 o 3 meses) se pierde antes el historial de lo que pidió cada cliente por WhatsApp, pero no sus pedidos, comprobantes ni el historial de consumo, que se guardan aparte. La pantalla lo aclara al elegirlo.
  - **Fotos, audios y documentos** recibidos o enviados: por defecto **6 meses** (mismas opciones, desde 1 mes; nunca más largo que el plazo del texto). Son lo que más espacio ocupa; pasado el plazo se borra el archivo y en el chat queda "Archivo eliminado por antigüedad". Las fotos de comprobantes de transferencia que ya se asociaron a un cobro se conservan con el cobro.
  - **Detalle técnico del agente** (`agentRun`: herramientas usadas y tokens): por defecto **6 meses** (desde 1 mes). El consumo mensual agregado se conserva.
- **Qué pasa al vencer**: elegir entre
  - **Anonimizar** (por defecto): se borran el texto, el teléfono y los archivos; queda solo el registro de que hubo una conversación, su fecha y el pedido que generó, para las estadísticas.
  - **Borrar** por completo.
- **Excepciones**:
  - Las conversaciones **abiertas** o con un pedido **sin entregar o sin cobrar** no se tocan hasta que se cierren.
  - En cada conversación, el admin puede marcar **"Conservar hasta…"** (por ejemplo, ante un reclamo).
  - Si un cliente pide que se borren sus datos (Ley 25.326), el admin puede **borrar las conversaciones de ese cliente** ya, desde su ficha 🔒.
- **Antes de guardar un plazo más corto**, la pantalla muestra cuántas conversaciones y cuántos MB se van a eliminar en la próxima limpieza, y pide confirmación.
- **Limpieza automática**: tarea nocturna (Agenda, 04:00) que aplica los plazos, registra en la auditoría cuántos mensajes y archivos procesó, y muestra el espacio liberado en Datos y sistema.
- **Copias de seguridad**: lo eliminado sigue existiendo en las copias viejas hasta que esas copias vencen (como máximo 12 meses, sección 19.5). Aclararlo en la pantalla.

#### 10.6.6 Consumo y registro
- Panel con consumo del mes por modelo (tokens y costo estimado), cantidad de conversaciones atendidas por el bot y cuántas se derivaron a una persona.
- Cada respuesta del agente guarda el modelo, los tokens y las herramientas usadas (`whatsappMessages.agentRun`).

---

## 11. Tiempo real y sincronización
- El backend abre **change streams** sobre `orders`, `products`, `remitos`, `invoices`, `payments`, `ledgerEntries`, `quotes`, `whatsappMessages`, `purchaseOrders` y `goodsReceipts`.
- Emite por Socket.IO eventos del tipo `entity:changed` con `{ entity, id, op }`, a salas según permisos.
- El frontend invalida las queries afectadas de TanStack Query, así cada pantalla se actualiza sola en todas las computadoras.
- Indicador en el menú lateral: "En la nube · sincronizado HH:MM" y los usuarios conectados (presencia por socket).
- Si el socket se desconecta: aviso visible y refetch al reconectar.

---

## 12. Interfaz (frontend)

### 12.1 Navegación (6 secciones + pestañas)
| Sección | Pestañas |
|---|---|
| Inicio | — |
| Pedidos | Tablero y entregas · Presupuestos |
| WhatsApp | Conversaciones |
| Mostrador | Venta y caja |
| Inventario | Productos · Reposición y compras · Distribuidores |
| Facturación y cobros | Remitos y facturas · Factura manual y ajustes · Cobranzas |
| Clientes | — |
| Configuración (solo admin, desde el menú del usuario y en celular desde "Más") | Negocio y comprobantes · ARCA · Ventas y cobros · Reparto · Inventario · Usuarios y puestos · Avisos · Agente e integraciones · Datos y sistema · Auditoría (ver 7.11) |
| Mi cuenta (todos) | Perfil, contraseña, PIN, sesiones abiertas, color de la interfaz y tema claro u oscuro |

- Rutas con React Router: `/inicio`, `/pedidos`, `/pedidos/presupuestos`, `/whatsapp`, `/mostrador`, `/inventario/productos`, etc.
- Menú lateral con contador por sección, usuario activo (al tocarlo: cambiar de usuario con PIN en puestos compartidos, o elegir color) y botón **Consultar precio (F2)**. En celular el menú lateral se reemplaza por una barra inferior (ver 12.4.3).

### 12.2 Estilo
- Replicar la demo:
  - tipografías *Bricolage Grotesque* (títulos), *Figtree* (texto) y *JetBrains Mono* (datos),
  - paleta petróleo con tokens CSS y modo claro/oscuro,
  - acentos elegibles por usuario,
  - números con `tabular-nums`,
  - estados con pastillas de color.
- Ventanas modales para cargas: pedido, presupuesto, pago, cliente, producto, catálogo, cambio masivo, ingreso de mercadería.
- Diseño adaptado a celular y tablet: ver **12.4**.

### 12.3 Documentos PDF
- Membrete: logo, razón social, rubro, dirección, teléfono y email; recuadro con letra y código; número, fecha, CUIT, IIBB e inicio de actividades; datos del cliente y condición de venta; tabla de renglones; totales.
- Según el comprobante:
  - **Remito**: dos páginas (original y duplicado), leyenda "Documento no válido como factura", recuadro de cuenta corriente si corresponde y firmas.
  - **Factura**: CAE y vencimiento, y la leyenda de transparencia fiscal en las B.
  - **Factura que agrupa remitos**: lista de los remitos incluidos.

### 12.4 Diseño para dispositivos móviles [CRÍTICO]

> La aplicación se usa desde computadoras, tablets y celulares. **Mobile no es una versión achicada del escritorio**: cada pantalla tiene un diseño pensado para el celular.
> Se diseña y se prueba en celular desde la Etapa 1, no al final.

#### 12.4.1 Quién usa el celular y para qué
| Usuario | Uso principal en el celular |
|---|---|
| Reparto | Ver su tanda del día, la dirección de cada cliente (con enlace a mapas), marcar salida y entrega, quién recibió y el cobro contra reembolso. |
| Ventas | Consultar precio y stock, cargar un pedido o presupuesto estando con un cliente, ver la ficha y la cuenta corriente, responder conversaciones de WhatsApp. |
| Depósito | Consultar stock escaneando con la cámara, cargar mercadería sacando una foto al remito del proveedor, ver la lista de reposición. |
| Admin | Inicio ("Para atender"), autorizar pedidos sobre el tope, ver la caja del día y las cobranzas. |

Estos flujos tienen que ser **cómodos con una mano** y sin zoom. Las tareas pesadas (cambio masivo de precios, importar catálogo, facturar remitos acumulados, configuración) pueden quedar optimizadas para escritorio, pero tienen que funcionar en tablet.

#### 12.4.2 Puntos de corte
- **Celular**: menos de 640 px. Diseño de una columna.
- **Tablet**: de 640 a 1024 px. Dos columnas donde tenga sentido; el menú lateral se puede plegar.
- **Escritorio**: más de 1024 px. Diseño de la demo.
- La demo (`demo-referencia.html`) ya es adaptable: abrila con el navegador en modo celular (390 px) para ver la barra inferior, los chips, el botón flotante, las tablas como tarjetas y la hoja de venta del mostrador.
- Probar como mínimo en 360, 390, 768 y 1280 px de ancho, en vertical y horizontal.
- Respetar las áreas seguras del celular (`env(safe-area-inset-*)`) para la barra inferior y los botones flotantes.

#### 12.4.3 Navegación en celular
- **Barra inferior fija** con 5 accesos: **Inicio**, **Pedidos**, **Mostrador** o **Tandas** (según el rol), **Clientes** y **Más**.
  - "Más" abre una hoja con el resto de las secciones, Configuración, el usuario y cerrar sesión.
  - Cada acceso muestra su contador de pendientes.
  - Para el rol `reparto`, la barra prioriza **Mi tanda**.
- **Encabezado** con el título de la sección y las pestañas como **chips deslizables** horizontalmente.
- **Consultar precio**: botón de lupa fijo en el encabezado, que reemplaza a la tecla F2.
- **Acción principal** de cada pantalla (Cargar pedido, Nuevo presupuesto, Registrar pago) como **botón flotante** abajo a la derecha, por encima de la barra inferior.

#### 12.4.4 Patrones de componentes
- **Tablas → tarjetas**: en celular, las tablas se muestran como lista de tarjetas con lo esencial (nombre, estado, importe) y un toque abre el detalle. Prohibido el scroll horizontal de la página. Solo se admite dentro de tablas de detalle que el usuario abre a propósito.
- **Ventanas modales → pantalla completa**: en celular, las ventanas de carga (pedido, presupuesto, pago, ingreso de mercadería) ocupan toda la pantalla, con el botón principal fijo abajo.
- **Renglones de pedido**: cada renglón es una tarjeta con producto, variante y un selector de cantidad (− / +). Precio y descuento se editan tocando el renglón.
- **Tablero de pedidos**: en celular se ve **una columna por vez**, con chips arriba para elegir Nuevos, En preparación, En tanda o Entregados, cada uno con su cantidad. Se puede deslizar entre columnas. Las tarjetas muestran los botones de acción grandes.
- **Mostrador en celular o tablet**: lista de productos arriba y el **resumen de la venta como panel inferior desplegable** con el total siempre visible y el botón Cobrar.
- **Filtros**: en celular se agrupan en un botón "Filtros" que abre una hoja, con la cantidad de filtros activos.
- **Gráficos**: el de consumo por mes se adapta al ancho, con etiquetas abreviadas.
- **Documentos (remito, factura, presupuesto)**: en celular se muestra un resumen y el botón para abrir el PDF o enviarlo, no la vista de hoja A4.

#### 12.4.5 Tacto y escritura
- Áreas tocables de **al menos 44 × 44 px**, con separación suficiente entre botones.
- Teclados adecuados:
  - `inputmode="numeric"` para cantidades y códigos,
  - `inputmode="decimal"` para importes,
  - `type="tel"` para teléfonos,
  - `type="email"` para emails.
- Textos de 16 px como mínimo en campos de formulario, para que el celular no haga zoom al tocarlos.
- Confirmaciones de acciones importantes (entregar, cobrar, confirmar pedido) con un botón claro, no con gestos ocultos.

#### 12.4.6 Funciones propias del celular
- **Escanear con la cámara**: en Mostrador, Consultar precio y Depósito, botón para leer códigos de barras con la cámara. Usar la API `BarcodeDetector` donde exista y una librería como ZXing como alternativa. El lector USB sigue funcionando en computadoras.
- **Foto del comprobante**: al cargar mercadería, el campo de archivo abre directamente la cámara (`accept="image/*" capture="environment"`). Comprimir la imagen en el navegador antes de subirla (máximo unos 2 MB).
- **Mapas y llamadas**: en la tanda, la dirección abre la app de mapas y el teléfono abre WhatsApp o la llamada. Los enlaces se muestran también como texto.
- **Aplicación instalable (PWA)**: manifest, íconos y service worker para instalarla en la pantalla de inicio y abrir a pantalla completa.
  - El service worker cachea solo los archivos de la aplicación, **nunca respuestas de la API con datos** (precios, stock, clientes).
  - **Sin conexión**: se muestra un aviso claro y las acciones que escriben datos quedan deshabilitadas. Excepción opcional para el reparto: registrar entregas sin señal y sincronizarlas al volver la conexión, con aviso de "pendiente de enviar" (decidir en la Etapa 4).

#### 12.4.7 Rendimiento en celular
- Carga inicial liviana: dividir el código por sección (lazy loading de rutas).
- Listas largas (productos, clientes, movimientos) con paginación o scroll virtual.
- Imágenes de productos en miniatura, en formato WebP y con carga diferida.
- Objetivo: que Inicio y Mi tanda se usen en menos de 3 segundos en un celular de gama media con 4G.

#### 12.4.8 Pruebas
- Los tests E2E de Playwright corren en **dos perfiles**: escritorio (1280 px) y celular (por ejemplo, el perfil "Pixel 7" o "iPhone 13").
- Cada etapa incluye en su aceptación que los flujos móviles de su módulo funcionan en el perfil de celular sin scroll horizontal.

---

## 13. Plan de implementación por etapas

Cada etapa termina con: tests verdes (incluidos los E2E en perfil de celular), seed de datos de ejemplo actualizado y criterios de aceptación verificados, también en celular.

### Etapa 1 — Base y seguridad
- Monorepo, linters, CI y `docker-compose` de desarrollo con MongoDB como replica set de un nodo (el mismo esquema que producción, sección 18). Tests con `mongodb-memory-server` en modo replica set.
- Seguridad completa de la sección 16:
  - invitaciones y recuperación de contraseña,
  - sesiones con rotación de refresh token,
  - guard global y permisos,
  - PIN para puestos compartidos y reconfirmación de contraseña para acciones sensibles,
  - helmet/CSP, rate limiting y sanitización,
  - cifrado de campos y auditoría de accesos.
- Layout, navegación y tema, **incluida la navegación móvil** (barra inferior, encabezado con chips, botón flotante, ventanas a pantalla completa) y la base de la PWA.
- Utilidades de dinero, contadores, `withTransaction` y auditoría.
- Esqueleto de **Configuración** (7.11) con las pestañas Negocio y comprobantes, Usuarios y puestos, y Avisos. Cada etapa siguiente suma la pestaña de su módulo (Inventario en la 2, Ventas y cobros en la 3, Reparto en la 4, ARCA en la 6, Agente en la 8, Datos y sistema en la 10).
- **Aceptación**:
  - login con 4 usuarios de prueba; el menú muestra el usuario; el cambio de color persiste;
  - pasan todos los tests de seguridad de 16.11;
  - desactivar un usuario corta su sesión en la próxima petición (por `sessionVersion`);
  - un cambio en Configuración se ve en otra computadora sin recargar y queda en la auditoría con el valor anterior.

### Etapa 2 — Inventario
- Productos con variantes, distribuidores, filtros, edición de precio, cambio masivo con vista previa, importación CSV, mínimos, movimientos de stock, consulta de precio F2 y búsqueda por código de barras.
- **Aceptación**: un cambio masivo del +10% filtrado por distribuidor afecta solo esos productos y queda en el historial. F2 funciona desde cualquier pantalla.

### Etapa 3 — Clientes y cuenta corriente
- CRUD de clientes, libro de cuenta corriente, tope, cobros, ajustes manuales y saldo.
- **Aceptación**: cobro, nota de crédito y monto pendiente se reflejan en el libro con saldo acumulado correcto. El tope se respeta.

### Etapa 4 — Pedidos, presupuestos y tandas
- Editor con precios fijados y descuentos, tablero con columnas agrandables, confirmación con stock transaccional, tandas, entregas, repetir pedido.
- Presupuestos completos: editar, vencer, actualizar precios, convertir, duplicar.
- **Aceptación**:
  - dos confirmaciones simultáneas sobre la última unidad → solo una se confirma (test de concurrencia);
  - un cambio de precio de lista no altera pedidos ni presupuestos existentes;
  - un presupuesto vencido se actualiza a precios de hoy.

### Etapa 5 — Remitos y mostrador
- Emisión de remito (al pasar a tanda y en mostrador), PDF con original y duplicado, recuadro de cuenta corriente.
- Mostrador con lector, ventas en pausa, cliente obligatorio y caja del día con filtros.
- **Aceptación**:
  - cada venta de mostrador genera remito y descuenta stock;
  - la caja separa local y pedidos;
  - una venta en pausa se retoma intacta después de recargar la página.

### Etapa 6 — Facturación ARCA y Círculo
- WSAA/WSFEv1 en homologación, cola de CAE con idempotencia, factura desde uno o varios remitos con descuento y cuotas, factura manual, archivo del Círculo.
- **Aceptación**:
  - facturar 3 remitos de un cliente produce una sola factura autorizada en homologación;
  - un reintento tras timeout no duplica el comprobante;
  - el archivo del Círculo lista las cuotas del período.

### Etapa 7 — Reposición y compras
- Lista por distribuidor, pedidos a distribuidores, recepción, ingreso de mercadería por foto o PDF con LLM y revisión.
- **Aceptación**: una foto de remito de proveedor genera una propuesta revisable; al confirmar, sube el stock y se cierra el pedido vinculado.

### Etapa 8 — WhatsApp y agente
- Webhook con verificación de firma, conversaciones, agente con herramientas, toma por humano, plantillas y avisos de estado.
- **Aceptación**:
  - un mensaje "2 cajas de guantes M a la cuenta corriente" crea un pedido nuevo correcto;
  - si supera el tope, el bot lo informa;
  - una persona puede tomar la conversación desde el CRM;
  - un POST al webhook sin firma válida se rechaza y no crea nada;
  - desde **Configuración → Agente e integraciones** se puede cambiar de modelo, reemplazar la clave de API, apagar el bot y probarlo en el chat de prueba, sin reiniciar el servidor;
  - la clave de API nunca aparece en respuestas de la API ni en logs;
  - un webhook saliente configurado recibe `order.created` firmado, y si falla se reintenta.

### Etapa 9 — Inicio, tiempo real y cierre
- Dashboard "Para atender", change streams + Socket.IO, presencia, historial de consumo, devoluciones (6.13) y E2E con Playwright de los flujos principales.
- Primer despliegue en el VPS de **homologación** siguiendo la sección 18 (sin datos reales).
- **Aceptación**:
  - lo que se confirma en una computadora aparece en otra sin recargar en menos de 2 segundos;
  - una devolución facturada genera la nota de crédito y repone el stock de lo marcado.

### Etapa 10 — Puesta en producción (al final, antes de cargar datos reales)
- Endurecimiento del VPS y despliegue de producción (sección 18).
- **Respaldos automáticos externos** y prueba de restauración (sección 19). **No se cargan datos reales hasta que esto funcione.**
- Importación de datos iniciales (sección 20) y verificación con el cliente.
- Certificado de ARCA de producción, número de WhatsApp real y plantillas aprobadas.
- **Aceptación**:
  - `https://<dominio>` responde con certificado válido y nota A en SSL Labs; los puertos 27017 y 3000 no responden desde internet;
  - las copias automáticas aparecen en el almacenamiento externo en los 3 horarios y el botón "Hacer copia ahora" genera una copia nueva que figura en el historial;
  - la última copia aparece en el almacenamiento externo, cifrado, y se restaura completo en un servidor limpio siguiendo el script, en menos de 1 hora;
  - si el respaldo falla, llega un aviso por email;
  - los saldos de cuenta corriente y el stock importados coinciden con la planilla de control firmada por el cliente.

---

## 14. Datos de ejemplo (seed)
Replicar los de la demo:
- 8 productos con variantes,
- 4 distribuidores,
- 6 clientes (4 socios del Círculo),
- pedidos en todos los estados,
- 3 tandas,
- presupuestos en todos los estados (uno vencido con precios viejos),
- un cliente con 3 remitos sin facturar,
- cobros y ventas de mostrador del día,
- historial de compras de 12 meses.

Todos los datos tienen que estar marcados como de ejemplo, y el seed se ejecuta solo en desarrollo.

---

## 15. Preguntas abiertas (no inventar — dejar `TODO(confirmar)`)
1. **Datos fiscales reales**: CUIT, IIBB, inicio de actividades, domicilio, punto de venta de ARCA, certificado digital.
2. **Remitos**: ¿se emiten con numeración interna, con CAI de imprenta o como remito electrónico? Confirmarlo con el contador; define el formato y la leyenda.
3. **Letras de factura** según condición del cliente (en especial monotributistas). Confirmarlo con el contador. También el **monto a partir del cual ARCA exige identificar al consumidor final** en la factura B.
4. **Ajustes manuales**: ¿los descuentos, acreditaciones y montos pendientes requieren nota de crédito o débito electrónica en ARCA, o alcanza con movimiento interno?
5. **Círculo Odontológico**: recargos reales por cuotas, formato exacto del archivo de liquidación, período de cierre y cómo se registra la acreditación del Círculo.
6. **Plantillas de WhatsApp** a aprobar por Meta (pedido confirmado, pedido en camino, envío de remito o factura, presupuesto) y número de teléfono a usar.
7. **Plazo de cuenta corriente** por cliente o general (30 días por defecto).
8. **Umbral de descuento** a partir del cual se requiere autorización.
9. **Usuarios reales** y sus roles. Quién será admin. Qué computadoras son puestos compartidos (mostrador, depósito).
10. **VPS**: proveedor y plan (por ejemplo Hostinger KVM 2, DigitalOcean, Hetzner o Contabo), ubicación del datacenter (São Paulo si está disponible; si no, Estados Unidos este) y quién es titular de la cuenta.
11. **Dominio** (por ejemplo `crm.nuevaeradental.com.ar`): ¿ya tienen uno? ¿Quién administra el DNS?
12. **Email transaccional**: proveedor y dirección remitente (por ejemplo `no-responder@nuevaeradental.com.ar`), con SPF, DKIM y DMARC en el dominio.
13. **Datos a importar** (sección 20): ¿en qué planillas o sistema están hoy productos, clientes, stock y saldos? ¿Quién valida la carga y en qué fecha de corte?
14. **Almacenamiento externo de los respaldos** (sección 19): Backblaze B2, Cloudflare R2, Google Drive del negocio u otro. Quién guarda la clave de cifrado de los respaldos además del desarrollador.
15. **Devoluciones**: plazo máximo para aceptar devoluciones y si los productos vencidos o fallados se reclaman al distribuidor.

---

## 16. Seguridad, cuentas y accesos [CRÍTICO]

> Esta sección es obligatoria desde la Etapa 1. Ninguna ruta del backend queda sin autenticación ni autorización, salvo `POST /auth/login`, `POST /auth/refresh`, `POST /auth/password/forgot`, `POST /auth/password/reset`, `POST /auth/invitations/accept` y el webhook de WhatsApp (que se valida por firma, ver 16.7).
> **No se implementa segundo factor (2FA)** por decisión del cliente. Para compensarlo: contraseñas fuertes, bloqueo por intentos, reconfirmación de contraseña en acciones sensibles (16.2) y auditoría de accesos.

### 16.1 Ciclo de vida de las cuentas
- **No hay registro público.** Solo un `admin` crea usuarios.
- **Alta por invitación**:
  1. El admin carga nombre, email y rol.
  2. Se envía un enlace de un solo uso, que vence en 48 horas.
  3. El usuario define su contraseña al aceptarlo.
  - El token se guarda **hasheado** (SHA-256), nunca en claro.
- **Primer admin**: se crea con un comando de consola (`pnpm api create-admin`), no desde la web.
- **Recuperar contraseña**:
  - Enlace de un solo uso por email, que vence en 30 minutos y se guarda hasheado.
  - La respuesta es siempre la misma, exista o no el email, para no revelar cuentas.
  - Al usarlo se cierran todas las sesiones del usuario.
- **Cambiar contraseña**: pide la actual. Cierra las demás sesiones.
- **Desactivar usuario**:
  - `active=false` revoca todas sus sesiones al instante.
  - No se borra, porque su nombre figura en ventas, cobros y movimientos.
- **Cambio de rol o permisos**: impacta en la próxima petición. Los permisos se leen del servidor, no del token (ver 16.3).
- **Política de contraseñas**:
  - mínimo 10 caracteres,
  - se rechazan las que figuran en listas de contraseñas filtradas (por ejemplo, con la API de *Have I Been Pwned* en modo k-anonymity, o una lista local de las 10.000 más comunes),
  - sin reglas de "mayúscula + símbolo", que no mejoran la seguridad.
- **Hash**: **argon2id** (memoria ≥ 19 MiB, iteraciones ≥ 2). Nunca guardar ni loguear contraseñas.

### 16.2 Sesiones
- **Access token** JWT de corta duración, **15 minutos**:
  - firmado con HS256 y secreto de 256 bits o más (o RS256),
  - contiene solo `sub` (userId), `sid` (sessionId) y `ver` (versión de sesión del usuario),
  - se guarda **en memoria** en el frontend, nunca en `localStorage`.
- **Refresh token**:
  - opaco y aleatorio de 256 bits, en cookie `httpOnly`, `Secure`, `SameSite=Strict`, con `Path=/api/v1/auth`,
  - duración 7 días con **rotación** en cada uso.
- **Colección `sessions`** (ver 5.1.b):
  - **Detección de reuso**: si se presenta un refresh token ya rotado, se revoca toda la `family` (posible robo) y se registra el evento.
  - TTL index sobre `expiresAt`.
- **`users.sessionVersion`**: se incrementa al cambiar la contraseña, desactivar la cuenta o forzar "cerrar todas las sesiones". El guard rechaza tokens con `ver` viejo.
- **Inactividad**: cerrar la sesión tras **8 horas** sin uso (`settings.security.idleLogoutHours`). En computadoras compartidas, ver 16.4.
- **Reconfirmar contraseña en acciones sensibles**: cambiar permisos o desactivar usuarios, cambio masivo de precios, autorizar pedidos sobre el tope, anular comprobantes y cambiar datos fiscales o de ARCA. Se pide la contraseña si pasaron más de 10 minutos desde la última confirmación (`POST /auth/reauth`).
- **Pantalla "Mis sesiones"**: dispositivos activos, con opción de cerrar uno o todos. El admin puede cerrar las sesiones de cualquier usuario.
- **Logout**: revoca la sesión en el servidor y borra la cookie.

### 16.3 Autorización
- **Guard global** en NestJS: toda ruta requiere usuario autenticado salvo las marcadas `@Public()`.
- **Permisos por acción** con decorador `@RequirePermission('orders.confirm')`. Se resuelven en el servidor desde el rol y los permisos del usuario, con caché de 60 segundos invalidada al cambiarlos. El frontend solo oculta botones; **la verificación real es siempre en el backend**.
- **Matriz de permisos** inicial, editable por el admin:

| Permiso | admin | ventas | deposito | reparto |
|---|:-:|:-:|:-:|:-:|
| `users.manage`, `settings.manage` | ✓ | | | |
| `exports.run` (exportaciones de datos) | ✓ | | | |
| `backups.run`, `backups.download` | ✓ | | | |
| `prices.edit`, `prices.bulkUpdate`, `catalog.import` | ✓ | | | |
| `products.edit`, `stock.adjust` | ✓ | | ✓ | |
| `orders.create`, `orders.edit`, `quotes.*` | ✓ | ✓ | | |
| `orders.confirm`, `orders.dispatch` | ✓ | ✓ | ✓ | |
| `orders.deliver` | ✓ | | ✓ | ✓ (solo sus tandas) |
| `pos.sell` | ✓ | ✓ | | |
| `lines.priceOverride` (cambiar precio o descuento en renglones) | ✓ | ✓ (hasta el umbral) | | |
| `credit.override` (autorizar sobre tope) | ✓ | | | |
| `invoices.issue`, `payments.register`, `account.adjust` | ✓ | ✓ | | |
| `returns.create` (devoluciones) | ✓ | ✓ | | |
| `imports.run` (importación inicial) | ✓ | | | |
| `documents.void` (anular remito o factura) | ✓ | | | |
| `purchasing.*`, `goodsReceipts.create` | ✓ | | ✓ | |
| `whatsapp.reply`, `whatsapp.takeover` | ✓ | ✓ | | |
| `settings.agent` (agente, modelos, claves, webhooks) | ✓ | | | |
| `reports.view` (caja, cobranzas, consumo) | ✓ | ✓ | | |

- **Reglas por recurso**, además del permiso:
  - el repartidor solo ve y opera sus tandas;
  - un usuario de ventas solo puede descontar hasta `settings.limits.maxDiscountPct` (TODO(confirmar));
  - nadie edita un comprobante emitido, solo se anula.
- **Cuenta de servicio del bot** (`role: 'bot'`): solo puede usar las herramientas de 10.2. Nunca confirma pedidos, emite comprobantes, cambia precios ni ve otros clientes que no sean el del número que escribe.
- **Integraciones externas** (si se agregan): token de servicio con permisos mínimos, rotable y guardado hasheado.

### 16.4 Computadoras compartidas (mostrador y depósito)
- **Cambio rápido de usuario**:
  - Cada usuario puede definir un **PIN de 4 a 6 dígitos** (hasheado con argon2id) para cambiar de usuario en una computadora ya autenticada como "puesto".
  - Bloqueo tras 5 intentos fallidos.
  - No sirve para entrar desde una computadora nueva: para eso hace falta la contraseña.
- **Bloqueo de pantalla**: tras 10 minutos sin actividad (`settings.security.screenLockMinutes`) se pide PIN o contraseña. La venta en curso queda como borrador del usuario.
- **Cierre de caja**: sale del usuario y deja el puesto bloqueado.

### 16.5 Cifrado
- **En tránsito**:
  - HTTPS/TLS 1.2+ en todo, con HSTS (`max-age=31536000; includeSubDomains`).
  - MongoDB **no se expone a internet**: la API se conecta por la red interna de Docker. Si alguna vez la base pasa a otro servidor, la conexión tiene que ir por TLS o por un túnel privado (WireGuard).
  - Websockets por `wss://` y autenticados con el access token en el handshake.
- **En reposo**:
  - MongoDB Community **no cifra los archivos de datos** por sí mismo. La protección se apoya en: cifrado a nivel de campo de los secretos (abajo), acceso al servidor solo por clave SSH, base sin acceso desde afuera y **respaldos cifrados** antes de salir del servidor (sección 19). Si el proveedor ofrece discos cifrados, activarlos.
  - Fotos, PDFs y comprobantes en el volumen `uploads` del VPS, **fuera de la carpeta pública** y con nombre UUID. Se descargan solo por `GET /files/:id?sig=…&exp=…`: el backend genera la URL firmada (HMAC, vencimiento de 5 minutos) después de verificar permisos.
- **Cifrado a nivel de campo** (aplicación, AES-256-GCM con clave en el gestor de secretos y soporte de rotación por `keyId`):
  - certificado y clave privada de ARCA (si se guardan en la base y no en el gestor de secretos),
  - tokens de integraciones (Meta, LLM, SMTP).
- **Datos que no hace falta cifrar en campo** pero se tratan como personales: email, teléfono, CUIT y domicilio de clientes. Van protegidos por permisos, auditoría y respaldos cifrados.
- **Nunca** guardar datos de tarjetas: el mostrador solo registra el medio de pago.

### 16.6 Protección de la aplicación
- **Cabeceras** con `helmet`:
  - CSP estricta: `default-src 'self'`; solo los orígenes necesarios para fuentes, la API y el websocket; sin `unsafe-inline` en scripts,
  - `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
  - `frame-ancestors 'none'`.
- **CORS**: solo el dominio del frontend, con credenciales.
- **CSRF**: el refresh viaja en cookie `SameSite=Strict` y además exige el header `X-Requested-With`. El resto de la API usa `Authorization: Bearer`, así que no depende de cookies.
- **Validación de entrada**:
  - toda entrada pasa por zod o class-validator con `whitelist` y `forbidNonWhitelisted`,
  - límites de tamaño de body (1 MB; 15 MB en subidas de comprobantes).
- **Inyección NoSQL**:
  - `mongoose.set('sanitizeFilter', true)` y `strictQuery`,
  - rechazar claves que empiecen con `$` o contengan `.` en el input,
  - nunca armar filtros con objetos del cliente sin validar.
- **XSS**: React escapa por defecto. Prohibido `dangerouslySetInnerHTML` con datos de usuario. Los textos que entran por WhatsApp o desde comprobantes leídos por IA se tratan siempre como texto.
- **Subida de archivos**:
  - validar tipo real por *magic bytes* (JPG, PNG, WEBP, PDF), tamaño máximo y cantidad de páginas,
  - renombrar con UUID,
  - nunca servirlos desde el mismo origen de la app,
  - opcional: escaneo antivirus (ClamAV).
- **Rate limiting** (por IP y por usuario):
  - login: 5 intentos por 15 minutos por cuenta y 20 por IP,
  - forgot password: 3 por hora,
  - API general: 300 por minuto por usuario,
  - webhook: 600 por minuto,
  - lectura de comprobantes con IA: 30 por hora por usuario.
- **Bloqueo de cuenta**: 10 intentos fallidos seguidos → bloqueo de 15 minutos con aviso por email. El admin puede desbloquear.
- **Mensajes de error**: genéricos hacia afuera ("Email o contraseña incorrectos"), detallados solo en logs.
- **Idempotencia**: `Idempotency-Key` en `POST /pos/checkout`, `POST /payments`, `POST /invoices/*` y `POST /orders/:id/confirm`. Así un doble clic o un reintento de red no duplica ventas, cobros ni comprobantes.

### 16.7 WhatsApp y agente de IA
- **Verificación de la firma del webhook** [CRÍTICO]:
  - La URL del webhook es pública: cualquiera que la conozca podría enviarle un POST haciéndose pasar por Meta y crear pedidos falsos o consultar datos de clientes.
  - Meta firma cada envío con **HMAC-SHA256** del cuerpo crudo, usando el **App Secret** de la app de Meta. La firma llega en el header `X-Hub-Signature-256: sha256=<hex>`.
  - El backend recalcula el HMAC sobre el **cuerpo crudo** (antes de parsear el JSON; en NestJS, habilitar `rawBody`) con `WHATSAPP_APP_SECRET`, y lo compara con `crypto.timingSafeEqual`. Si no coincide: responde `401` y no procesa nada.
  - Es distinto de la **verificación inicial** (`GET` con `hub.verify_token` y `hub.challenge`), que solo se usa al registrar el webhook en Meta: el backend responde el `challenge` si el `verify_token` coincide con `WHATSAPP_VERIFY_TOKEN`.
  - Descartar mensajes duplicados por `providerMessageId`: Meta puede reenviar el mismo evento.
- **Identificación del cliente** solo por el número de teléfono que envía Meta. El agente nunca acepta "soy el cliente X" como identificación.
- **Prompt injection**:
  - lo que escribe el cliente y lo que se lee de imágenes es **dato, no instrucción**;
  - las herramientas del agente validan todos los parámetros en el servidor y operan solo sobre el cliente de la conversación;
  - ninguna herramienta es destructiva;
  - todo lo que mueve plata o stock lo confirma una persona.
- **Secretos del agente**: claves de IA, token y App Secret de Meta y secretos de webhooks se administran según 10.6.2 (cifrados, nunca devueltos al frontend, cambio con reconfirmación de contraseña y auditoría).
- **Datos al proveedor del LLM**: enviar solo lo necesario (productos, precios, datos del cliente de esa conversación). No enviar CUIT ni datos de otros clientes. Registrar qué se envió.

### 16.8 Base de datos y secretos
- **MongoDB — acceso de red**: el contenedor de Mongo **no publica puertos** (`ports:` ausente en compose). Solo la API lo ve, por la red interna de Docker. Autenticación activada (`--auth`, `keyFile` del replica set) aunque esté aislado.
- **Usuarios de base separados**:
  - `app` con `readWrite` solo en la base de la aplicación,
  - `migrations` con permisos de índices,
  - `readonly` para soporte.
- **Secretos** en un archivo `/opt/ned/.env` del servidor con permisos `600`, dueño el usuario de despliegue, fuera del repo, y una copia cifrada guardada aparte por el admin: JWT, cifrado de campos, MongoDB, ARCA, Meta, LLM, SMTP, firma de archivos y clave de respaldos.
  - Nunca en el repo; `.env` está en `.gitignore`.
  - Rotación documentada; el cifrado de campos soporta `keyId`.
- **Entornos separados** (desarrollo, homologación, producción), con bases, secretos y certificados de ARCA distintos. El seed de ejemplo **nunca** corre en producción.

### 16.9 Auditoría y monitoreo
- **`auditLog`**: además de las operaciones de negocio, registra
  - logins (exitosos y fallidos), logout y cambios de contraseña o PIN,
  - altas, bajas y cambios de rol o permisos,
  - autorizaciones de tope, cambios de precio,
  - anulaciones, exportaciones y descargas de reportes,
  - toma de conversaciones de WhatsApp.
- **Visor de auditoría** para el admin, con filtros por usuario, acción y fecha.
- **El `auditLog` es solo inserción**: el usuario `app` de la base no puede borrar ni modificar en esa colección (rol personalizado de MongoDB creado por el script de inicialización).
- **Alertas**: muchos logins fallidos, reuso de refresh token, errores de firma del webhook y picos de errores 5xx.
- **Logs**: estructurados, sin contraseñas, tokens, cookies ni secretos (redacción automática en pino).

### 16.10 Datos personales (Ley 25.326)
- Los datos de clientes se usan solo para la gestión comercial.
- Exportación de los datos de un cliente si los pide, y anonimización de clientes inactivos, salvo lo que exija la ley fiscal (los comprobantes se conservan).
- Las conversaciones de WhatsApp se conservan por un plazo configurable (por defecto 24 meses el texto y 6 meses los archivos) y luego se anonimizan o se borran, según 10.6.7.
- TODO(confirmar) con el cliente si corresponde inscribir la base ante la Agencia de Acceso a la Información Pública.

### 16.11 Calidad y mantenimiento
- Dependencias: `pnpm audit` y Dependabot o Renovate en CI. Bloquear el merge ante vulnerabilidades altas.
- Análisis estático (ESLint con reglas de seguridad) y escaneo de secretos (gitleaks) en CI.
- **Tests de seguridad obligatorios**:
  - cada endpoint rechaza sin token (401) y sin permiso (403);
  - el repartidor no ve tandas ajenas;
  - el bot no accede a otros clientes;
  - el reuso de refresh token revoca la familia;
  - la desactivación de usuario corta la sesión;
  - las acciones sensibles piden reconfirmar la contraseña;
  - un input con `$where` o `$gt` es rechazado;
  - un POST al webhook con firma inválida o sin firma se rechaza y no crea nada.
- **Respaldos**: ver sección 19 (se implementan en la etapa 10, antes de cargar datos reales). Prueba de restauración trimestral documentada.
- **Documentos fiscales y movimientos**: **no se borran**, se anulan con motivo y usuario.
- Logs estructurados (pino) con `requestId`; errores a un servicio tipo Sentry, sin datos personales en los eventos.

---

## 17. Variables de entorno (ejemplo)
```
NODE_ENV=production
MONGODB_URI=mongodb://app:<pass>@mongo:27017/ned?replicaSet=rs0&authSource=ned
JWT_SECRET=                 # 256 bits o más
FIELD_ENCRYPTION_KEYS=      # JSON {keyId: base64Key}, para AES-256-GCM
FIELD_ENCRYPTION_ACTIVE_KEY=
COOKIE_DOMAIN=
SMTP_URL=                   # proveedor transaccional: invitaciones, contraseñas, avisos y envío de comprobantes
MAIL_FROM=                  # p. ej. "Nueva Era Dental <no-responder@dominio>"
APP_URL=
ARCA_ENV=homologacion
ARCA_CUIT=
ARCA_CERT_PATH=
ARCA_KEY_PATH=
# Solo valores iniciales: después se administran desde Configuración → Agente e integraciones (10.6)
WHATSAPP_TOKEN=
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_APP_SECRET=        # para verificar la firma X-Hub-Signature-256
WHATSAPP_VERIFY_TOKEN=      # para la verificación inicial del webhook
LLM_PROVIDER=
LLM_API_KEY=
LLM_MODEL_CHAT=
LLM_MODEL_VISION=
UPLOADS_DIR=/data/uploads   # volumen del VPS para fotos, PDFs y comprobantes
FILE_URL_SIGNING_KEY=       # HMAC de las URLs firmadas de archivos
SENTRY_DSN=                 # opcional
# Solo en el contenedor de respaldos (sección 19)
BACKUP_ENCRYPTION_KEY=      # clave age/gpg; guardar también fuera del servidor
RCLONE_REMOTE=              # p. ej. b2:ned-backups
HEALTHCHECK_PING_URL=       # aviso si el respaldo no corre
```

---

## 18. Despliegue en VPS [CRÍTICO]

Decisión: **todo en un solo VPS** con Docker Compose. Para 2 a 4 usuarios sobra, el costo es fijo y no depende de servicios externos (salvo email, WhatsApp, ARCA y el LLM).

### 18.1 Servidor
- **Tamaño mínimo**: 2 vCPU, 4 GB de RAM, 50 GB de disco SSD/NVMe. (Con 2 GB funciona, pero MongoDB y la generación de PDFs quedan justos.)
- **Sistema**: Ubuntu Server 24.04 LTS.
- **Ubicación**: la más cercana a Argentina que ofrezca el proveedor (São Paulo; si no, Estados Unidos este). TODO(confirmar).
- **Dominio** apuntando al VPS (registro A) y subdominio para la app: `crm.<dominio>`. TODO(confirmar).

### 18.2 Contenedores (`deploy/docker-compose.yml`)
| Servicio | Imagen | Puertos publicados | Notas |
|---|---|---|---|
| `caddy` | `caddy:2` | 80, 443 | HTTPS automático (Let's Encrypt), HSTS, gzip/zstd. Sirve el build de `apps/web` y hace proxy de `/api` y `/socket.io` a `api:3000`. |
| `api` | imagen propia (Node 20, multi-stage, usuario no root) | ninguno | Corre también los jobs de Agenda. `healthcheck` en `GET /api/v1/health`. |
| `mongo` | `mongo:7` | **ninguno** | `--replSet rs0 --auth --keyFile`. Volumen `mongo-data`. Script de inicialización: `rs.initiate()`, usuarios `app`, `migrations`, `readonly` y rol sin borrado para `auditLog`. Límite de caché WiredTiger (`--wiredTigerCacheSizeGB 1`). |
| `backup` | imagen propia (mongodb-database-tools + age + rclone) | ninguno | Cron nocturno. Ver sección 19. |

- Todos con `restart: unless-stopped` y límites de memoria.
- Volúmenes: `mongo-data`, `uploads`, `caddy-data` (certificados).
- Socket.IO detrás de Caddy: habilitar websockets (Caddy los pasa sin configuración extra) y `trust proxy` en la API para leer la IP real en el rate limiting.

### 18.3 Endurecimiento del servidor
- Usuario `deploy` sin contraseña, con **clave SSH**; `PermitRootLogin no` y `PasswordAuthentication no`.
- **Firewall** `ufw`: solo 22 (o un puerto SSH alternativo), 80 y 443. Ojo: Docker se saltea `ufw` en los puertos publicados; por eso Mongo y la API **no publican puertos**.
- **fail2ban** para SSH.
- **unattended-upgrades** para parches de seguridad del sistema.
- Rotación de logs de Docker (`max-size: 10m`, `max-file: 5`).
- Zona horaria del servidor en UTC; la app muestra `America/Argentina/Buenos_Aires`.
- Sin panel de control web del proveedor expuesto (si trae uno, deshabilitarlo o protegerlo).

### 18.4 Despliegue de versiones
- GitHub Actions: en cada tag `v*`, tests → build de imágenes → push a GitHub Container Registry → SSH al VPS → `docker compose pull && docker compose up -d` → **migraciones** (`migrate-mongo` o script propio, idempotentes) → chequeo de `/health`. Si falla el chequeo, volver a la imagen anterior.
- Antes de cada despliegue a producción se ejecuta un **respaldo manual** (`deploy/backup-now.sh`).
- Entornos: **homologación** (puede ser el mismo VPS con otro compose y otra base, o un VPS más chico) y **producción**.
- Ventana de despliegue fuera del horario comercial.

### 18.5 Monitoreo
- **Uptime**: monitor externo (UptimeRobot, Better Stack o Healthchecks.io) sobre `/api/v1/health` cada 5 minutos, con aviso por email o WhatsApp al admin.
- `/health` verifica la API, la conexión a Mongo y que Agenda esté procesando.
- Aviso si el disco supera el 80 % o si la cola de CAE de ARCA tiene trabajos con error.
- Errores de la app a Sentry (plan gratuito) sin datos personales.

### 18.6 Costos de referencia (a confirmar)
VPS de 2 vCPU / 4–8 GB: entre USD 7 y 15 por mes. Almacenamiento de respaldos: menos de USD 1 por mes. Email transaccional: plan gratuito alcanza. Aparte: dominio, WhatsApp Cloud API (cobro por conversación) y consumo del LLM.

---

## 19. Copias de seguridad (respaldos) [CRÍTICO] — se implementan en la etapa 10

Al no usar una base administrada, **el respaldo es responsabilidad nuestra**. Si el VPS se rompe o se borra, sin respaldo externo se pierde todo: comprobantes, cuentas corrientes y stock.

### 19.1 Qué se respalda y cómo se agrupa
- **Una sola copia de toda la base**, tomada en el mismo instante (`mongodump --archive --gzip --oplog`). Incluye inventario, clientes, pedidos, comprobantes, cuenta corriente, configuración **y las conversaciones de WhatsApp**.
- **No se separa el inventario de las conversaciones**: los datos están relacionados (un pedido nace de una conversación, descuenta stock y genera un remito y un asiento de cuenta corriente). Si se restauran partes tomadas en momentos distintos, el stock no coincide con los pedidos ni los saldos con los comprobantes. El texto de las conversaciones pesa poco, así que separarlo no ahorra nada.
- **Lo que sí va aparte son los archivos** (volumen `uploads`: fotos y audios de WhatsApp, fotos de remitos de proveedores, PDFs generados). Son lo más pesado y casi no cambian una vez subidos, así que se copian en forma **incremental** (solo lo nuevo) una vez por día. Los PDFs de comprobantes se pueden regenerar desde la base.
- También se guardan el `docker-compose.yml`, el `Caddyfile` y una copia cifrada del `.env`.
- Para sacar **solo una parte** (por ejemplo, el inventario en una planilla) se usan las **exportaciones** de Configuración → Datos y sistema, no las copias de seguridad.

### 19.2 Frecuencia
| Copia | Cuándo | Por qué |
|---|---|---|
| Base completa | **3 veces por día**: 13:30 (fin de la mañana), 20:30 (después del cierre) y 03:00 | Si algo falla, se pierde como máximo medio día de trabajo. La base es chica: la copia tarda segundos y no frena el sistema. |
| Archivos (`uploads`) | 1 vez por día, 03:30, incremental | Pesan más y cambian poco. |
| Antes de operaciones riesgosas | Automática antes de: cambio masivo de precios, importación de datos, anulación de comprobantes en lote y cada actualización del sistema | Permite volver atrás un error grande. |
| **Manual** | Cuando el admin lo decide, desde **Configuración → Datos y sistema → "Hacer copia ahora"** | Antes de un cierre de mes, de un inventario físico o de cualquier cambio importante. |

Los horarios se cambian desde Configuración (`settings.backup.schedule`).

### 19.3 Copia manual
- Botón **"Hacer copia ahora"** (solo admin, con reconfirmación de contraseña) con nota opcional.
- Corre como tarea en segundo plano (Agenda → contenedor `backup`); el sistema sigue funcionando mientras tanto. Si ya hay una copia en curso, no arranca otra.
- Al terminar avisa en la app con el resultado y el tamaño. Queda en el historial y en la auditoría.
- **Descargar** una copia: baja el archivo cifrado a la computadora del admin (con reconfirmación). Sin la clave de respaldos no se puede abrir.
- Desde la terminal del servidor: `deploy/backup-now.sh "<nota>"` (lo usa también el despliegue).

### 19.4 Cifrado y destino
- **Cifrado**: el archivo se cifra en el servidor con **age** (o gpg) antes de salir. La clave privada **no** se guarda en el VPS: la tiene el admin (y una copia en un lugar seguro del negocio).
- **Dónde**: con **rclone** a un almacenamiento **externo y de otro proveedor** (Backblaze B2, Cloudflare R2 o Google Drive del negocio). Con credenciales que solo permitan **escribir**, no borrar (bucket con *object lock* o versionado), para que un atacante en el VPS no pueda borrar los respaldos.
- Una copia local de las últimas 48 horas queda en el VPS para restauraciones rápidas.

### 19.5 Retención y avisos
- **Retención**: copias de durante el día por 7 días; una diaria por 14 días; una semanal por 8 semanas; una mensual por 12 meses. Las manuales se guardan 90 días. Fuera de ese esquema, las copias de **cierre de mes** se conservan por el plazo que indique el contador (TODO(confirmar)).
- **Avisos**: si una copia falla, o si no llega ninguna en 12 horas (Healthchecks.io), aviso por email al admin y en Inicio ("Para atender"). También se avisa si el archivo pesa mucho menos que el anterior.

### 19.6 Restauración y prueba
- `deploy/restore.sh <id o fecha>` baja el archivo, lo descifra y hace `mongorestore --drop` y la copia de `uploads`. Documentado paso a paso en `docs/restauracion.md`. **No se ofrece desde la app**, porque reemplaza todos los datos.
- Opción de restaurar en una **base aparte** (`ned_restore`) para consultar un dato viejo sin tocar la base en uso.
- **Prueba**: en la etapa 10 se restaura en un servidor limpio y se verifican conteos y saldos. Después, una prueba trimestral.
- **Snapshots del proveedor** (si el VPS los ofrece): se pueden activar como complemento, pero **no reemplazan** el respaldo externo porque quedan en la misma cuenta.

---

## 20. Importación de datos iniciales

Para empezar a usar el sistema sin cargar todo a mano. Se hace en la etapa 10, con una **fecha de corte** acordada.

- **Pantalla de importación** (admin): subir CSV o Excel, ver una **vista previa** con errores por fila y aplicar. Cada importación queda registrada y se puede revisar.
- **Productos y variantes**: SKU, nombre, marca, categoría, distribuidor, variante, código de barras, precio, mínimo. Reutiliza `POST /products/import-csv`.
- **Clientes**: nombre, CUIT, condición frente al IVA, teléfono (normalizado a E.164), email, domicilio, socio del Círculo y matrícula, tope de cuenta corriente. Detectar duplicados por CUIT y teléfono.
- **Stock inicial**: conteo físico por variante a la fecha de corte; genera movimientos `adjustment` con motivo "stock inicial".
- **Saldos iniciales de cuenta corriente**: un asiento `ajuste` por cliente con descripción "Saldo inicial al <fecha>". No se reconstruye el historial anterior.
- **Numeración**: configurar los contadores para que continúen la numeración que ya usan (remitos, presupuestos) y el último número autorizado en ARCA por punto de venta.
- **Validación**: el sistema genera una planilla de control (total de productos, unidades en stock, suma de saldos) que el cliente compara con sus datos y aprueba antes de empezar.
