# Decisiones técnicas

Decisiones que no están en la especificación o que la interpretan. Cada una dice por qué y, si corresponde, cuándo revisarla.

## Etapa 1 — Base y seguridad

### Acordadas con el cliente / responsable
1. **Rol único + permisos extra.** La demo muestra usuarios con dos roles ("Depósito y reparto"). Se mantiene `users.role` único (5.1) y se suman o quitan permisos con `users.permissions` (`"perm"` suma, `"-perm"` quita). Hernán es `deposito`, que ya incluye `orders.deliver`.
2. **Tests de seguridad de 16.11 por etapa.** En la Etapa 1 corren los aplicables y un test que recorre todas las rutas registradas (401 sin token, 403 sin permiso, lista cerrada de rutas públicas). "El repartidor no ve tandas ajenas" (Etapa 4), "el bot no accede a otros clientes" y "webhook con firma inválida" (Etapa 8) quedan como `it.todo` en `apps/api/test/security.int.spec.ts`.
3. **"Vista previa" de comprobantes** (Configuración → Negocio) se difiere a la Etapa 5, cuando existan los PDFs.

### Base de datos
4. **`auditLog` en una base aparte (`<db>_audit`).** En MongoDB los privilegios se suman y no se pueden restar: con `readWrite` sobre `ned`, el usuario `app` podría borrar el `auditLog`. En `ned_audit` el rol `nedAuditAppendOnly` solo permite `find` e `insert` (16.9). Las transacciones abarcan las dos bases del mismo replica set.
5. **Usuarios de Mongo en la base `admin`** (`authSource=admin`), no en `ned` como en el ejemplo de 17, porque tienen roles sobre dos bases.
6. **keyFile generado dentro del volumen** de Mongo en el compose de desarrollo: con un solo nodo no hace falta compartirlo.
7. **`sanitizeFilter` global** (16.6) + helper `op()` (`apps/api/src/common/db.ts`) que marca con `mongoose.trusted` los operadores que arma el servidor. Toda entrada además pasa por zod `.strict()` y por un middleware que rechaza claves con `$` o `.`.
8. **Índices**: `autoIndex` solo fuera de producción; en producción los crea `pnpm api bootstrap` (idempotente, corre en cada despliegue).

### Sesiones y seguridad
9. **Una sesión por familia de refresh tokens.** El `_id` de `sessions` es el `sid` y la familia a la vez. El refresh token es `<sid>.<secreto>`; se guarda el hash del vigente y del anterior. Presentar uno ya rotado revoca la sesión (familia) y se audita. Hay una **gracia de 10 s** para el token anterior (dos pestañas que refrescan a la vez): devuelve solo un access token, sin rotar.
10. **Inactividad** (8 h): cuenta desde el último pedido a la API, no desde el último refresh. El refresh silencioso no mantiene viva una sesión abandonada.
11. **Bloqueo de pantalla**: además del bloqueo en el navegador, la sesión queda marcada `lockedAt` en el servidor y el guard rechaza todo salvo desbloquear, cerrar sesión y `GET /me`. Se desbloquea con la contraseña (`/auth/reauth`) o cambiando de usuario con PIN.
12. **Puestos compartidos**: al registrar una computadora como puesto, el servidor deja una cookie httpOnly `ned_device` (`<id>.<secreto>`, hasheado en `settings.devices`). `GET /auth/pin/users` y `POST /auth/pin/switch` son públicos pero exigen esa cookie (y el PIN). El cambio con PIN cierra la sesión anterior del puesto.
13. **PIN bloqueado tras 5 fallos** hasta el próximo ingreso con contraseña (o desbloqueo del admin).
14. **Rate limit y bloqueo de cuenta conviven** (16.6): el límite de 5 intentos por cuenta cada 15 min hace que el bloqueo por 10 fallidos seguidos recién se alcance en la segunda ventana. Son capas distintas y se dejan las dos.
15. **Rate limiting en memoria** (un proceso de API en un VPS). Si algún día hay más de una réplica, pasar los contadores a Mongo.
16. **Contraseñas filtradas**: lista local de las 10.000 más comunes (`@zxcvbn-ts/language-common`) más palabras del negocio y el nombre o email del usuario. No se consulta HIBP: ningún dato sale del servidor.
17. **Tokens de invitación y recuperación en el fragmento de la URL** (`/invitacion#token=…`): no llegan a logs de servidores ni al header Referer.
18. **Mensaje genérico también con la cuenta bloqueada**: el login responde "Email o contraseña incorrectos" y el aviso de bloqueo llega por email, para no revelar qué cuentas existen.
19. **`POST /auth/logout` es público**: se identifica por la cookie de refresh, así funciona aunque el access token haya vencido.
20. **Reconfirmación de contraseña**: además de lo que lista 16.2, la piden el PIN, el logo, los puestos y las secciones `business` y `remito` de Configuración (🔒 de 7.11).
21. **Archivos**: se sirven desde la API con CSP `sandbox` y `Content-Disposition` (en producción comparten origen con la app detrás de Caddy). Los SVG con scripts, manejadores de eventos o `foreignObject` se rechazan.

### Configuración
22. **Secciones de `PATCH /settings/:section`** siguen las claves del documento `settings` (5.2): `business`, `bank`, `documents`, `quotes`, `remito`, `notifications`, `security`. Cada etapa suma las suyas. El logo, la numeración y los puestos tienen endpoints propios.
23. **"A confirmar"**: `settings.toConfirm` lista los campos con valor por defecto pendiente; se limpian al guardar su sección.
24. **`quotes.footerText` y `documents.quoteFooter`** se superponen en 5.2. La pantalla usa `documents.quoteFooter`. Revisar en la Etapa 4.
25. **Tiempo real en la Etapa 1**: el criterio "un cambio en Configuración se ve en otra computadora sin recargar" necesita change streams + Socket.IO, que el plan pone en la Etapa 9. Se adelantó el módulo `realtime` mínimo (`settings` y `users`); la Etapa 9 suma el resto de las colecciones, salas por permiso y presencia.
26. **`bootstrap` vs. `seed`**: `pnpm api bootstrap` crea la configuración por defecto e índices en todos los entornos. `pnpm api seed` carga datos de ejemplo, se niega a correr en producción o si hay usuarios reales.

### Frontend
27. **CSS global con los tokens y clases de la demo** (`apps/web/src/styles/app.css`) en lugar de CSS Modules: la demo ya define el sistema visual completo y así se replica igual.
28. **Puntos de corte de 12.4.2** (celular < 640 px) aunque la demo cambia a celular en 760 px. Entre 640 y 1024 px el menú lateral se angosta.
29. **Fuentes autoalojadas** (`@fontsource`) para que la CSP no tenga que permitir Google Fonts.
30. **CSP de la web** en `vite preview` (la usan los E2E). En producción la pone Caddy (Etapa 10). `style-src` permite `'unsafe-inline'` por los atributos `style` de React; scripts no.
31. **Sin conexión**: las acciones que escriben se marcan con `data-write` y quedan deshabilitadas por CSS; además el cliente rechaza pedidos que no sean GET.
32. **Barra inferior**: Inicio, Pedidos, Mostrador (con `pos.sell`) o "Mi tanda" (`/tandas`, con `orders.deliver`), Clientes y Más. Reparto no ve Pedidos en la barra.
33. **Auditoría** como pestaña de Configuración desde la Etapa 1 (visor de 16.9).

### Tests
34. **Vitest en todo**; la API usa `unplugin-swc` para la metadata de decoradores. Integración contra `MongoMemoryReplSet` (Mongo 7.0.14).
35. **E2E sin Docker**: `apps/api/test/e2e-server.ts` levanta la API contra un replica set en memoria con los 4 usuarios de la demo; Playwright sirve el build de producción con `vite preview`. El servidor de E2E reinicia los límites de pedidos cada 2 s (todos los navegadores piden desde 127.0.0.1); los límites se prueban en integración.
36. **Test contra el Mongo de Docker** (`pnpm --filter @ned/api test:docker`): verifica que `app` no pueda borrar ni modificar el `auditLog` con los roles reales.

### Dependencias
37. **Override `ws >= 8.23`** (GHSA-37g9-w4hg-h9qr) hasta que `socket.io-client` lo actualice.
38. **API en desarrollo con `@swc-node/register`** (sin paso de build). El build de producción y la imagen Docker se resuelven en la Etapa 9/10.

## Etapa 2 — Inventario

### Acordadas con el cliente / responsable
39. **CSV del distribuidor: `precio` es el precio de lista de venta sin IVA** (como la demo). La columna opcional `costo` actualiza `lastCostCents`.
40. **"Actualizar precio y stock": la `cantidad` del CSV pasa a ser el stock**, siempre como ajuste con movimiento (`adjustment`, `refType: import`), nunca pisando el valor directo. En productos nuevos es el stock inicial.
41. **Formato fijo del CSV** (`sku, nombre, marca, categoria, precio, variante, cantidad` + `costo`, `codigo_barras` opcionales), tolerante: `,` o `;`, UTF-8 o Latin-1, decimales con coma, encabezados sin importar tildes ni mayúsculas. `TODO(confirmar)` el formato real de cada distribuidor (15.13).
42. **Redondeo del cambio masivo sobre el precio sin IVA** (el que se guarda). Opciones $1, $10, $100 y $500; "$1" redondea a pesos enteros.
43. **Ajuste manual de stock** incluido en esta etapa: por variante, "conteo físico" (deja el stock en ese valor) o "sumar/restar", con motivo obligatorio. Permiso `stock.adjust`.

### Datos e inventario
44. **Una sola función mueve stock** (`apps/api/src/modules/inventory/stock.ts → applyStock`): `$inc` condicionado con `$elemMatch` (nunca queda negativo) + movimiento con `balanceAfter`, dentro de la transacción que recibe. La van a usar pedidos, mostrador, ingresos y devoluciones.
45. **Unicidad de códigos de barras con una colección aparte** (`barcodes`, `_id` = código). Un índice único multikey sobre `variants.barcode` choca con las variantes sin código (todas indexan `null`). Se reserva y libera en la misma transacción que el producto.
46. **Búsqueda con un campo normalizado `searchText`** (minúsculas, sin tildes: SKU + nombre + marca + variantes) y "contiene" con la entrada escapada. El índice de texto de Mongo no encuentra palabras a medias.
47. **Estado de stock**: "sin stock" si alguna variante está en 0, "bajo mínimo" si alguna está debajo de su mínimo, "con alerta" = cualquiera de los dos. Con los datos de la demo, los 8 productos tienen alguna variante con alerta.
48. **Concurrencia en productos**: campo `version` manual (no `__v`). Los cambios de datos y de precio lo exigen y lo suben; el stock no lo toca, para que una venta no invalide a quien está editando el producto.
49. **No se borran productos** (se desactivan). Una variante se puede quitar solo si nunca tuvo movimientos y su stock es 0.
50. **Categorías, marcas y unidades se guardan como texto** en el producto y en `settings.catalogLists` (fuera de la sección `inventory` para que guardar esa sección no pise las listas). Un valor nuevo al dar de alta o importar se suma solo a la lista. Renombrar o fusionar actualiza los productos en la misma transacción; no se quita un valor en uso.
51. **Nombres de colecciones** explícitos como en la especificación (`stockMovements`, `priceChanges`, `passwordResets`); Mongoose las pasaba a minúscula.
52. **`ensureSettings` agrega las secciones nuevas** de cada etapa a una base existente, sin tocar las que ya están.

### Permisos
53. **Lectura de inventario para todos los roles** (productos, consulta de precio, historiales, distribuidores, listas): 7.6 pide consultar precio y stock desde cualquier pantalla.
54. **Alta de producto con `products.edit`** (admin y depósito), aunque fija el precio inicial. Cambiar el precio después pide `prices.edit` (solo admin), y queda en el historial.
55. **Distribuidores editables con `purchasing.manage`** (admin y depósito).
56. **Reconfirmar contraseña** al aplicar el cambio masivo (16.2) y, por analogía, al aplicar una importación de catálogo. La vista previa no lo pide.
57. **Historiales con nombres**: movimientos y cambios de precio devuelven el nombre del usuario y del producto, porque ventas y depósito no pueden leer `/users`.

### Interfaz
58. **Fotos**: el navegador las achica y convierte a WebP (800 px y miniatura de 160 px; JPEG si no hay WebP). El servidor valida el tipo real y sirve con URL firmada.
59. **Lectura con cámara**: `BarcodeDetector` donde exista y `@zxing/browser` como alternativa, cargado solo cuando se usa.
60. **Celular**: los filtros se abren en una hoja con "Ver N productos". Las acciones secundarias del encabezado (por ejemplo "Cargar catálogo") siguen visibles; la principal va en el botón flotante.
61. **Paginación de 50** productos por página.
62. **Correcciones de componentes comunes** encontradas en esta etapa: los modales re-ejecutaban el foco inicial en cada render del padre (saltaba el foco y el scroll mientras se completaba un formulario), y el overlay no limitaba el alto del modal (en celular no se podía scrollear un formulario largo).

### Tests
63. **E2E en el puerto 3100**: la API de E2E (base en memoria) ya no choca con la de `pnpm dev` (3000). La web de E2E apunta a ella con `API_URL`.

## Etapa 3 — Clientes y cuenta corriente

### Cuenta corriente
64. **Una sola forma de escribir en el libro**: `postLedger` (como `applyStock`). Hace un `$inc` atómico del saldo cacheado del cliente y agrega el asiento con `balanceAfterCents` en la misma transacción. Si corresponde controlar el tope, el `$inc` va condicionado (`saldo + débito ≤ tope`): dos débitos simultáneos que juntos lo superan chocan en el mismo documento y solo pasa uno.
65. **Cobros a cuenta**: en esta etapa no hay pedidos ni remitos donde imputarlos; `allocations` queda vacío y el cobro baja el saldo. La imputación (a mano o "deuda más antigua primero") llega en la Etapa 5.
66. **"Nota de crédito" del criterio = nota de crédito interna** (descuento o acreditación, 6.9). Si además hace falta NC/ND electrónica en ARCA es `TODO(confirmar)` 15.4, para la Etapa 6.
67. **Tipos**: cobro → `payment` `cobro` + asiento `cobro`; descuento → `payment` `descuento` + asiento `descuento`; acreditación → `payment` `acreditacion` + asiento `nota_credito`; monto pendiente → `charge` `monto_pendiente` + asiento `nota_debito`. Los créditos internos tienen `cashRegister: false`.
68. **Numeración**: cobros `RC-00001` (contador `receipt`), notas internas `NCI-0001` y `NDI-0001` (contadores `credit_note_internal` y `debit_note_internal`), para no confundirlas con las electrónicas.
69. **Tope**: el monto pendiente lo respeta con `credit.overLimitPolicy`: "autorizar" pide `credit.override` (queda `credit.override` en la auditoría); "bloquear" rechaza siempre. Tope $0 = cuenta corriente no habilitada. El tope de clientes nuevos es `credit.defaultLimitCents` (por defecto 0).
70. **Quién cambia el tope**: solo `credit.override` (admin), auditado. Alta y edición de clientes con los permisos nuevos `customers.view` y `customers.edit` (admin y ventas). Bajar el tope por debajo del saldo está permitido: el cliente figura "supera el tope".
71. **Vencidos desde el libro**: los créditos cancelan primero los débitos más viejos (FIFO); lo impago con más de plazo + días de gracia está vencido. Un asiento anulado y su contraasiento se descartan juntos. Plazo general (`credit.defaultTermDays`); por cliente es `TODO(confirmar)` 15.7. Se calcula en memoria para los clientes con saldo (alcanza para cientos).
72. **Anulación** de cobros y ajustes: `POST /payments/:id/void` y `/account-adjustments/:id/void`, con `documents.void`, contraseña reciente y motivo. Marca el documento y agrega un asiento `ajuste` que lo compensa (`reversalOf`); el original queda en el libro.
73. **Fecha del cobro**: la informada se guarda en el pago (`at`) y en el asiento (`docDate`); el libro se ordena por momento de registro, así el saldo acumulado nunca se reescribe. No se aceptan fechas futuras.
74. **Idempotency-Key** en `POST /payments` y `/account-adjustments` (colección `idempotencyKeys`, 24 h, por usuario): la respuesta se guarda en la misma transacción; un pedido repetido devuelve la misma respuesta sin registrar otra vez. El frontend manda una clave por formulario.

### Clientes
75. **Consumidor final**: cliente de sistema `CF` que crea `bootstrap` (y la API al arrancar). No se lista, no se edita ni se borra, y rechaza movimientos de cuenta corriente.
76. **Borrar**: solo sin movimientos en el libro (`IN_USE`); si tiene, se desactiva. Anonimización y exportación de los datos de un cliente (16.10) quedan para la Etapa 10.
77. **Teléfono en E.164 sin librería**: sin código de país se asume +54; único cuando está cargado (`DUPLICATE`). **CUIT** con dígito verificador; no es único (puede haber sucursales), pero se avisa si se repite. Los CUIT de la demo no tienen verificador válido: el seed les corrige el último dígito.
78. **Partes de la ficha que dependen de pedidos** (historial de consumo, Repetir, pedidos y presupuestos, remitos sin facturar) se suman en las Etapas 4 y 5.

### Interfaz
79. **Celular**: la lista de clientes y la ficha son pantallas separadas (`/clientes` y `/clientes/:id`); en escritorio, dos columnas. En las tarjetas del libro se ocultan "Debe" o "Haber" vacíos.
80. **Cobranzas** muestra "Clientes con saldo" en lugar de los pendientes por pedido y medio hasta la Etapa 5. **Factura manual y ajustes** tiene solo el movimiento manual y su historial; facturar remitos y la factura manual llegan en las Etapas 5 y 6.

## Etapa 4 — Pedidos, presupuestos y tandas

### Acordadas con el cliente / responsable
81. **Remito y cuenta corriente.** Pasar a tanda todavía no emite remito ni asienta la venta (eso es de la Etapa 5). El cobro contra reembolso al entregar crea el `payment` (cobro, entra a caja, origen "pedidos", imputado al pedido) **sin asiento** en el libro: así el saldo nunca queda a favor por un cobro sin su débito. En la Etapa 5 el remito asienta la venta y el cobro asienta su crédito, en la misma transacción. Anular uno de estos cobros no genera contraasiento.
82. **Entregas sin conexión** (12.4.6): no se hacen. Sin señal, las acciones que escriben siguen deshabilitadas. Revisar si el reparto lo pide.
83. **Descuento sobre el umbral o precio bajo costo**: permiso nuevo `lines.priceOverrideUnlimited` (solo admin). `lines.priceOverride` (admin y ventas) alcanza para bajar precios o descontar hasta `limits.maxDiscountPct`. El descuento efectivo se calcula contra el precio de lista del renglón, sumando el precio cambiado, el descuento del renglón y el general. Solo se controla lo que cambió en esa edición.
84. **Enviar presupuesto**: en esta etapa se registra a mano ("Enviado por WhatsApp/email", `sends.status = 'manual'`) y pasa a "enviado". El PDF y el email llegan en la Etapa 5; WhatsApp, en la 8.
85. **Vencimiento de presupuestos al leer**, antes de cada lista y cada acción. El job diario se suma cuando entre Agenda (Etapa 6). Resuelve la decisión 24: queda solo `documents.quoteFooter`; `quotes.footerText` sale del esquema.

### Pedidos y presupuestos
86. **Precio fijado**: un renglón que ya estaba conserva precio, IVA y precio de lista de referencia aunque la lista cambie. Un renglón nuevo, o uno al que se le cambia el precio, toma como referencia la lista vigente. Convertir un presupuesto parte de sus renglones (con sus precios); repetir un pedido toma los precios de hoy.
87. **Volver atrás de a un paso** (`POST /orders/:id/revert`, `orders.confirm`): en tanda → en preparación (sale de la tanda); en preparación → nuevo (repone stock y borra la autorización de tope). **Anular** pide `orders.edit` y motivo, y repone el stock si estaba descontado. Ambos se rechazan si hay remito (para la Etapa 5).
88. **Confirmar**: primero informa *todos* los faltantes (`INSUFFICIENT_STOCK` con el detalle) y después descuenta con `applyStock`, todo en una transacción. Un pedido nuevo sin stock se puede cargar igual (como en la demo). "Pasar a transferencia" desde el aviso de tope pide `orders.edit`.
89. **Consumidor final** y clientes inactivos no pueden tener pedidos ni presupuestos. Círculo solo para socios, en 1, 3 o 6 cuotas; el recargo se calcula al facturar (Etapa 6).
90. **Concurrencia**: `version` manual en pedidos, presupuestos y tandas; cada escritura va condicionada a la versión y al estado. Dos conversiones simultáneas de un presupuesto crean un solo pedido.
91. **Tablero**: muestra lo abierto y lo entregado en los últimos 7 días. Las ventas de mostrador (`source: 'pos'`) no aparecen.

### Tandas y entregas
92. **`deliveryRuns.date` es texto `YYYY-MM-DD`** (día en hora Argentina), para que no cambie de día por la zona horaria.
93. **Cupo**: cuenta los pedidos en tanda y entregados. "En tanda →" toma la primera tanda futura que no salió y tiene cupo; elegir una tanda a mano no controla el cupo (7.3: "o la elegida por el usuario"). A una tanda que ya salió no se suman pedidos. Una tanda con pedidos no se borra.
94. **Quién ve las tandas**: con `orders.dispatch` (admin, ventas, depósito) se ven todas; con solo `orders.deliver` (reparto), las propias. La lectura (`GET /delivery-runs`, `/:id`) no lleva `@RequirePermission` porque es "cualquiera de los dos": lo resuelve el servicio (403 sin ninguno, 404 para tandas ajenas) y está en la lista cerrada del test de seguridad. Salida y entrega también se limitan a sus tandas para el rol reparto.
95. **Entrega**: la hora es del día en que se registra (una tanda se puede entregar antes o después de su fecha). Cumplimiento: antes de la franja, en franja (hasta `lateToleranceMin` después del fin) o fuera de franja con los minutos de demora. Entregar no exige haber registrado la salida.
96. **Repartidores**: usuarios activos (no admin) que pueden registrar entregas, también depósito (Hernán en la demo). Para el repartidor, "Pedidos" lleva a "Mi tanda" (`/tandas`).

### Interfaz y datos
97. **`/settings/public` suma** los medios de pago para pedidos, el descuento máximo, si se permite vender bajo costo, la validez por defecto de presupuestos y la sección Reparto: los usan el editor y la carga de tandas, que no son solo de admin.
98. **Ficha del cliente**: suma "Pedidos y presupuestos" con "Repetir". El historial de consumo es de la Etapa 9 (sección 13).
99. **Avisos por WhatsApp** al confirmar, despachar y salir la tanda (6.1.6, 6.3.3, 7.3): quedan marcados en el código para la Etapa 8.
100. **Seed**: suma un repartidor de ejemplo (Cristian, rol reparto), pedidos en todos los estados (los confirmados descuentan stock con movimiento), 3 tandas próximas más 2 pasadas con las entregas registradas, y 6 presupuestos (uno vencido y uno enviado con precios viejos). El servidor de E2E duplica el vencido, uno por perfil de Playwright.

## Etapa 5 — Remitos y mostrador

### Acordadas con el cliente / responsable
101. **La deuda nace con el remito.** Todo remito de un cliente registrado asienta la venta (`venta`, débito) en la cuenta corriente, sea cual sea el medio de pago; cada cobro asienta su crédito. El tope se controla solo en ventas a cuenta corriente: en pedidos, al confirmar (6.1.2); en mostrador, al cobrar. Consumidor final no tiene libro. Una venta de mostrador pagada en el momento deja venta y cobro en el libro, en la misma transacción (saldo sin cambios).
102. **Contra reembolso**: el cobro al entregar ahora asienta su crédito (reemplaza la decisión 81). Un pedido entregado sin remito (anterior a la Etapa 5) no asienta, para no dejar saldo a favor.
103. **Volver de "en tanda" a "en preparación"** pide anular el remito (6.2): todo pedido en tanda tiene remito. Mover de tanda conserva el remito.
104. **Anular un remito** (admin, `documents.void`, contraseña reciente, motivo): repone el stock (movimiento `remito_voided`), contraasiento `ajuste` con `reversalOf` y el pedido vuelve a "nuevo" sin tanda (una venta de mostrador queda anulada). Los cobros no se tocan; se anulan aparte. Un remito facturado no se anula (nota de crédito, Etapa 6).
105. **PDF en el servidor con `pdfkit`**, generado al pedirlo a partir de los datos congelados del remito (sin archivos guardados ni cola). El remito guarda al emitirse el emisor (negocio, banco, pie, copias, recuadro de cuenta corriente, modo CAI y logo) y el cliente (o el comprador, si es consumidor final): un cambio de Configuración no modifica remitos emitidos (7.11). Los presupuestos nuevos también guardan el emisor; los anteriores usan la configuración actual. El logo sale en el PDF si es PNG o JPEG; con SVG se usa el monograma.
106. **Envíos**: email con el PDF adjunto (módulo de mail); WhatsApp se registra a mano (`status: 'manual'`) hasta la Etapa 8. Presupuestos: "Enviar por email" ahora manda el PDF (reemplaza el registro manual de la decisión 84 para email).
107. **Decisión de factura**: en esta etapa solo "Dejar como remito" ↔ "Sin decidir" (`POST /remitos/:id/decision`). "Pasar a factura" llega con ARCA (Etapa 6). En mostrador el único comprobante es "Solo remito"; las opciones con factura se suman en la Etapa 6.
108. **Umbral de consumidor final** en `settings.arca.cfIdentificationThresholdCents` (sección `arca`, 🔒), con `null` = sin definir (no se exige) y marca "a confirmar" (`TODO(confirmar) 15.3`). Se edita desde Ventas y cobros → Mostrador hasta que exista la pestaña ARCA.
109. **Ventas en pausa compartidas**: las ve y retoma cualquier usuario con `pos.sell` (el puesto se comparte con cambio de usuario por PIN). La venta en curso es una por usuario; al retomar, la que estaba en curso con productos queda en pausa.
110. **Medios del mostrador**: las claves de Configuración → Ventas y cobros con el canal "mostrador". El cobro se guarda con el medio de 5.13 (`qr` → `mercado_pago`).

### Remitos, mostrador y caja
111. **Una sola función emite remitos** (`apps/api/src/modules/billing/remitos.ts → issueRemito`), dentro de la transacción que recibe: número `remito:{pv}`, copia de renglones y totales, asiento de venta y `accountSnapshot` en cuenta corriente. La usan "pasar a tanda", el mostrador y el seed.
112. **Cobro de mostrador** (`POST /pos/checkout`) con `Idempotency-Key`: dos clics hacen una sola venta. Stock todo o nada (`assertStock`, ahora en `inventory/stock.ts`, y después `applyStock`); el pedido nace `source: 'pos'`, `entregado`, con `payment.method` `contado` o `cuenta_corriente` y `posMethod`.
113. **La venta en curso vive en el servidor** (`posDrafts`): se guarda 500 ms después de cada cambio y, si quedó algo pendiente, al salir de la pantalla o cerrar la pestaña (`keepalive`). El tiempo real solo refresca la lista de pausadas, nunca la venta que se está cargando.
114. **Caja del día**: cobros del día (hora Argentina) que entran a caja, sin anulados, separados por origen (`local` / `pedidos`) y filtrables por usuario, más las ventas de mostrador a cuenta corriente como "no ingresa a caja". Permiso `reports.view`.
115. **Permisos de remitos**: ver y descargar el PDF con `orders.dispatch` (también depósito, que arma la constancia de entrega); enviar y decidir con `invoices.issue`; anular con `documents.void`.
116. **Vista previa** (Configuración → Negocio y comprobantes, decisión 3): remito y presupuesto de prueba en PDF con la configuración guardada. La factura de prueba se suma en la Etapa 6.

### Interfaz y datos
117. **Mostrador en celular**: la venta es un panel inferior desplegable con el total y el botón Cobrar siempre visibles (12.4.4). En celular el remito se muestra como resumen con el botón del PDF; la hoja A4 solo en pantallas de 640 px o más.
118. **F2 en mostrador**: la consulta de precio muestra "Agregar a la venta" (7.6), sin tocar la venta en ninguna otra pantalla.
119. **Seed**: los pedidos de ejemplo en tanda y entregados tienen remito con la venta asentada; ventas de mostrador del día (efectivo, débito, QR y cuenta corriente), dos anteriores de Consultorio Sonrisas (3 remitos sin facturar en total) y una venta en pausa de Sofía. En una base de desarrollo cargada con la Etapa 4, `pnpm api seed` suma solo las ventas de mostrador; los pedidos viejos en tanda quedan sin remito.

## Etapa 6 — Facturación ARCA y Círculo

### Acordadas con el cliente / responsable
120. **Simulador de ARCA para tests y E2E** (`apps/api/test/arca-sim.ts`): responde como WSAA/WSFEv1 y permite provocar rechazos, timeouts y caídas. La prueba contra la homologación real queda en `pnpm --filter @ned/api test:arca`, que corre solo con un certificado de homologación en el `.env` (`ARCA_TEST_*`). Hasta tenerlo, el criterio "autorizada en homologación" está verificado contra el simulador.
121. **Cuándo se asienta una factura**: la venta ya la asentó el remito (decisión 101). Al **autorizarse** (webservice o carga manual) se asientan solo el descuento de la factura (crédito `descuento`, con IVA, 6.7.4), el recargo del Círculo (débito `nota_debito`) y, en la factura manual, el débito `factura_manual` con su `charge`. Si ARCA la rechaza, no hay nada para deshacer.
122. **Recargo del Círculo** como renglón gravado a la alícuota general sobre el neto con descuento. `TODO(confirmar) 15.5` con el contador; recargos, día de cierre y formato del archivo también "a confirmar".
123. **Cuotas del Círculo** (`circuloInstallments`): se crean al autorizar; la 1 cae en el período de la fecha de autorización (o el siguiente si es después del día de cierre) y las demás en los meses siguientes. El resto de la división va en la primera. El archivo (`v1`, ancho fijo de la demo) es un generador intercambiable por formato. La acreditación del Círculo se registra como cobro "Liquidación Círculo".
124. **Cola con Agenda 6** (`@agendajs/mongo-backend`, colección `jobs`), dentro de la API. `arca.requestCae` corre de a uno: nunca se piden dos números al mismo tiempo (9.3.1). Suma el vencimiento diario de presupuestos (decisión 85) y el aviso de certificado por vencer. `JOBS_PROCESS_EVERY_MS=0` desactiva el procesamiento. `/health` informa el estado de la cola.
125. **Reintento sin duplicar (9.3.6)**: antes de `FECAESolicitar` se guarda el número pedido (`arca.attemptNumber`). Sin respuesta, el reintento consulta `FECompConsultar` y, si ARCA lo autorizó con el mismo total y documento, adopta ese CAE. Reintentos automáticos a los 5 s, 30 s, 2 min, 10 min y 30 min; después queda en "error" con Reintentar o "Cargar a mano".
126. **SOAP con `fetch`** y sobres armados a mano para las 5 operaciones; `fast-xml-parser` lee las respuestas y `node-forge` firma el TRA (CMS/PKCS#7), que Node no trae. Se envía `CondicionIVAReceptorId` (RG 5616). Token y firma del WSAA se guardan en `arcaTokens` hasta su vencimiento.
127. **Certificado en la base**: el PEM del certificado se guarda tal cual y la clave privada cifrada (16.5). "Generar clave y CSR" crea la clave en el servidor (nunca sale) y el pedido para pegar en ARCA; al subir el certificado se verifica que corresponda a la clave. Las variables `ARCA_CERT_PATH`/`ARCA_KEY_PATH` de 17 no se usan: se administra desde Configuración → ARCA.
128. **Letra por defecto**: A para Responsable Inscripto, B para el resto, editable antes de emitir; consumidor final siempre B (`TODO(confirmar) 15.3`).
129. **QR de ARCA en el PDF** (RG 4892) con `qrcode`, más CAE y vencimiento; en las B, la leyenda de transparencia fiscal (Ley 27.743) con el IVA contenido.
130. **Anular una factura** (admin, contraseña reciente): nota de crédito electrónica por el total, asociada (`CbtesAsoc`). Al autorizarse revierte los asientos de la factura, libera los remitos, da de baja las cuotas y anula el `charge`. Otras NC/ND (devoluciones, 15.4) quedan para después.
131. **Modo manual (9.4)** por defecto hasta cargar el certificado. Punto de venta propio (`arca.manualPointOfSale`, distinto del de webservice, validado). La carga avisa si el número no es correlativo o el total no coincide, y se puede guardar igual; un número repetido no se acepta. Una factura rechazada o con error se puede pasar a carga manual si no hay un pedido sin confirmar.
132. **Mostrador**: "Remito + Factura A/B" crea la factura en la misma transacción que la venta y encola el CAE después del commit. El DNI/CUIT del comprador de consumidor final va a la factura.

### Interfaz y datos
133. **Remitos y facturas**: un selector Remitos | Facturas dentro de la pestaña; filtro "Pendientes de cargar en ARCA"; el detalle se refresca solo mientras se pide el CAE (además del aviso por socket). El archivo del Círculo está debajo de Facturas.
134. **Configuración**: pestaña ARCA (modo, entorno con confirmación para producción, CUIT, puntos de venta, umbral de consumidor final, certificado, CSR, prueba de conexión, últimos números y guía); el Círculo en Ventas y cobros. Las claves nuevas de una sección existente toman su valor por defecto y su marca "a confirmar".
135. **Seed**: facturas de ejemplo en el punto de venta manual (cargadas a mano, CAE de ejemplo) para no ocupar los números que asigna ARCA en el de webservice: una A, dos B por el Círculo (3 y 6 cuotas) y una pendiente de cargar. Consultorio Sonrisas conserva sus remitos sin facturar.

## Etapa 7 — Reposición y compras

### Acordadas con el cliente / responsable
136. **IA para leer comprobantes con Anthropic** (interfaz `LlmProvider`, 10.6.1), con el SDK oficial `@anthropic-ai/sdk`. Modelo por defecto `claude-opus-5-5` (el plan decía Sonnet 5.5; se usa el modelo por defecto recomendado y se puede cambiar en Configuración), con salida estructurada (JSON Schema derivado del mismo zod que valida la respuesta) y el reintento del proveedor ante un rechazo (`fallbacks: "default"`). `TODO(confirmar)`: proveedor, modelo y quién carga la clave.
137. **El LLM solo lee el comprobante; la asociación con el catálogo la hace el servidor**: códigos del proveedor ya conocidos (`supplierCodes`, por distribuidor) → SKU → código de barras → texto (gana el producto con más palabras de la descripción, al menos 2 y sin empate), y la variante por palabra exacta en la descripción. Lo dudoso queda sin asignar y resaltado. Al LLM no se le manda el catálogo ni datos de clientes (16.7); lo leído es dato y se valida con zod.
138. **PDF directo** al modelo (sin convertir a imágenes); las fotos se achican en el navegador (WebP, ~2200 px). El archivo queda en `files` con URL firmada.
139. **Proveedor simulado** (`LLM_PROVIDER=fake`) en los tests y los E2E: devuelve un remito de ejemplo de Descartables del Atlántico (con número distinto en cada lectura). No hay prueba automática contra Anthropic: hace falta una clave.
140. **Consumo registrado** en `aiUsage` (modelo, tokens, ok/error, tamaño del archivo; sin contenido). El tope mensual y el panel de uso son de la Etapa 8.
141. **Clave de IA cifrada** (fuera de la sección `ai`, como el certificado de ARCA): solo se ven los últimos 4 caracteres, la fecha y quién la cargó; reemplazarla pide la contraseña y queda auditado sin el valor. `LLM_API_KEY` del `.env` es solo el valor inicial.
142. **Sugerido** = mínimo × factor − stock − en camino (sin negativos); factor 1, 2 o 3 (el inicial es el de Configuración → Inventario redondeado). "En camino" = pedido − recibido de los pedidos abiertos. El mínimo se edita por variante desde la lista (`PATCH /products/:id/min-stock` con `variantId` opcional).
143. **Pedidos a distribuidores**: Copiar, WhatsApp por enlace `wa.me` (el envío por la API de Meta es de la Etapa 8), PDF sin precios y Registrar. Se cancelan solo sin nada recibido.
144. **Recepción**: todo ingreso suma stock con movimiento (`po_received` desde el pedido, `purchase_receipt` por comprobante), actualiza el último costo si trae costo y el pedido vinculado (recibido en parte o recibido). Recibir de más se permite.
145. **Duplicados**: mismo distribuidor, tipo y número → aviso `DUPLICATE`, se puede confirmar igual.
146. **Idempotencia**: si una operación con `Idempotency-Key` falla por cualquier motivo y la clave ya tiene respuesta guardada (la hizo un pedido simultáneo), se devuelve esa respuesta. Cubre el caso en que el reintento de la transacción ve lo que hizo el primero.
147. **Permisos**: la lista de reposición es lectura de inventario (decisión 53); pedidos con `purchasing.manage`; ingresos con `goodsReceipts.create`; recibir desde el pedido pide los dos.
148. **Configuración → Agente e integraciones** se abre con la sección Inteligencia artificial (proveedor, modelo, tiempo límite, clave, probar conexión); la Etapa 8 suma el resto.
149. **Seed**: un pedido pendiente a Descartables del Atlántico (guantes L y XL) y uno recibido de Pampa Insumos con su ingreso IN-0001 y dos códigos de proveedor ya asociados.

## Etapa 8 — WhatsApp y agente

### Acordadas con el cliente / responsable
150. **Varios proveedores de IA** (pedido del responsable al aprobar el plan): Anthropic (Claude), OpenAI (ChatGPT) y Google (Gemini), cada uno con su SDK oficial (`@anthropic-ai/sdk`, `openai`, `@google/genai`) detrás de la interfaz `LlmProvider` (10.6.1). Cada uso (conversación, lectura de comprobantes, modelo rápido) elige proveedor y modelo por separado; hay una clave cifrada por proveedor. La clave de Anthropic de la Etapa 7 sigue sirviendo hasta reemplazarla. `TODO(confirmar)`: proveedor y modelo de cada uso, tope mensual y precios.
151. **Adaptadores**: Claude con herramientas estrictas, esfuerzo (no acepta temperatura) y reintento del lado del servidor (`fallbacks`) solo en los modelos que lo soportan; OpenAI con Chat Completions (funciones estrictas, `reasoning_effort`, `json_schema`); Gemini con `functionDeclarations` y `responseJsonSchema`. Dentro de una vuelta de herramientas se reenvía el mensaje original del proveedor (bloques de razonamiento o firmas). Se prueban con un servidor local que responde con el formato de cada proveedor; no hay prueba automática contra los servicios reales.
152. **Se empieza con el simulador de Meta** (sin cuenta real): `test/meta-sim.ts` responde como la Cloud API y entrega mensajes firmados al webhook. Los tokens de servicio (10.6.5, webhooks entrantes) se difieren.

### Agente
153. **El agente vive en la API** (10.1) y llama a los mismos servicios: el pedido lo crea `OrdersService.createInTx` con origen `whatsapp`, firmado por un usuario de sistema con rol `bot` (sin permisos humanos). Vuelta manual de herramientas con un máximo de 6 por turno; los parámetros se validan con el mismo zod del que sale el JSON Schema.
154. **Seguridad del agente (16.7)**: reglas fijas en el prompt que no se pueden pisar desde la pantalla; las herramientas operan solo sobre el cliente de la conversación (identificado por el teléfono que manda Meta); no se manda CUIT ni datos de otros clientes; fotos y audios nunca llegan al modelo (van como marca `[imagen]`); un número sin cliente solo puede consultar productos y tandas.
155. **Un turno por conversación**: lock en la conversación (`processingUntil`); los mensajes que llegan mientras tanto se procesan juntos en el turno siguiente.
156. **Derivación a una persona**: palabras clave, la herramienta `derivar_a_humano`, error del modelo y tope mensual alcanzado (el bot avisa y deja la conversación en modo humano, no corta la atención). Apagado o fuera del modo bot, el mensaje queda sin leer para una persona.
157. **Fuera de horario**: el mensaje configurado se manda una vez cada 12 horas por conversación.
158. **Sin stock**: `crear_pedido` no crea el pedido si falta stock de algún renglón; el bot ofrece la cantidad disponible o avisar cuando ingrese (`restockAlerts`). Al cargar mercadería se avisa a los que esperaban esa variante.
159. **Sobre el tope**: el pedido se crea igual (el tablero ya lo marca con el exceso) y el bot dice que queda pendiente de aprobación; aviso `order.over_limit` y webhook `customer.over_credit_limit`.
160. **Comprobante de transferencia**: el bot registra la última foto o PDF de las últimas 48 h; queda en Cobranzas → "Transferencias por confirmar", donde se registra el cobro y se confirma (o se descarta).
161. **Instrucciones con versiones**: guardar crea una versión; publicar la activa (una sola activa, índice único parcial). El chat de prueba usa el texto sin guardar.
162. **Chat de prueba**: datos reales en solo lectura; `crear_pedido`, comprobantes y avisos se simulan. Límite de 30 por minuto por usuario.
163. **Consumo**: cada llamada guarda proveedor, modelo, tokens y costo estimado con los precios de Configuración. Aviso por email al llegar al porcentaje configurado (`ai.budget`, aviso nuevo).

### WhatsApp
164. **Webhook**: HMAC-SHA256 del cuerpo crudo (`rawBody` de Nest) con el App Secret, comparado en tiempo constante; sin firma válida responde 401, no procesa nada y queda en "errores de firma recientes". Se descartan repetidos por `providerMessageId` (índice único). El GET de verificación es la única ruta que acepta claves con punto en la query (`hub.mode`). Límite de 600 por minuto.
165. **Cola de envíos** (`whatsapp.send`): reintentos a los 30 s, 2, 10, 30 y 60 min ante errores de red, 429 o 5xx; los demás errores (fuera de ventana, sin configurar) quedan como error con el motivo. Los estados de Meta (enviado, entregado, leído, error) se reflejan en el mensaje y en el registro de envíos del comprobante.
166. **Ventana de 24 h**: dentro, texto libre; fuera, plantilla (remitos, facturas y presupuestos van con el PDF como encabezado de la plantilla). Sin plantilla configurada el envío se rechaza con el motivo. Una persona que escribe toma la conversación automáticamente.
167. **Avisos de estado**: confirmado y en camino (al salir la tanda) solo para pedidos que entraron por WhatsApp (`TODO(confirmar)` 10.4). Nunca hacen fallar la operación.
168. **Teléfono**: se busca al cliente por los dígitos (Meta manda `549…`; la ficha puede tener el número con o sin el 9 y con separadores).
169. **Fotos y PDF** recibidos se descargan a `files` (máx. 10 MB, tipo real verificado); audios y videos quedan anotados y el bot pide que lo escriban.
170. **Secretos de Meta** cifrados como `*Enc` (no salen en `GET /settings`). El verify token lo genera el sistema si no hay uno en el `.env`.

### Webhooks salientes y conservación
171. **Webhooks salientes**: secreto propio (`whsec_…`, se muestra una sola vez), cuerpo `{ id, event, createdAt, data }`, headers `X-NED-Signature`, `X-NED-Event` y `X-NED-Delivery-Id` (el mismo en los reintentos). Reintentos a 1, 5 y 15 min, 1, 3, 6 y 13 h (~24 h). Solo https y nunca a direcciones internas (se resuelve el DNS en cada envío; sin seguir redirecciones). Se emiten después del commit; `stock.below_min` sale de un change stream de los movimientos de stock.
172. **Conservación**: limpieza a las 04:00 (Agenda). "Abierta" = atendida por una persona o con mensajes sin leer; tampoco se tocan las que tienen un pedido nuevo, en preparación o en tanda, ni las marcadas "Conservar hasta…". Las fotos de comprobantes ya confirmados se conservan. La vista previa cuenta conversaciones, mensajes, archivos y MB antes de guardar un plazo más corto.

### Interfaz y datos
173. **WhatsApp**: lista con filtros (sin leer, bot, persona) y búsqueda; chat; panel con cliente, pedido detectado y lo que hizo el agente. En celular, lista o conversación con botón para volver. El pedido de WhatsApp en el tablero enlaza a su conversación; la ficha del cliente, a las suyas (y el admin puede borrarlas, Ley 25.326).
174. **Configuración → Agente e integraciones** en cinco partes: Inteligencia artificial (modelos por uso, tope, precios, claves, consumo), Agente (comportamiento, instrucciones, chat de prueba), WhatsApp, Webhooks y Conservación.
175. **Seed**: tres conversaciones de ejemplo (un pedido tomado por el bot, una consulta sin stock con su aviso de reposición y un número sin cliente derivado y sin leer) e instrucciones v1.

## Etapa 9 — Inicio, tiempo real y cierre

### Devoluciones (6.13)
176. **Se parte del remito** (desde la factura que lo incluye o la ficha del cliente se elige el remito). Solo se devuelve lo no devuelto antes de cada variante, al precio, descuento del renglón y descuento general con que se vendió, con el mismo redondeo por renglón. Dos devoluciones simultáneas del mismo remito se serializan con una escritura en el remito (conflicto de escritura → reintento → recuento).
177. **Facturado → nota de crédito electrónica parcial** asociada a la factura (con su descuento), por la misma cola del CAE. Al autorizarse acredita solo lo devuelto (`nota_credito`) y **no** anula la factura ni libera remitos (a diferencia de "anular factura"). Con devoluciones con nota de crédito, la factura ya no se anula entera: lo que queda se devuelve con otra devolución.
178. **Sin facturar**: crédito en cuenta corriente (`ajuste`) o **efectivo**: reintegro que resta en la caja del día (pago `reintegro`), sin tocar el libro (lo cobrado y lo devuelto se compensan). Consumidor final solo efectivo. Una venta facturada no se devuelve en efectivo: nota de crédito y, si hace falta, la plata va como pago aparte.
179. **Cambio** (acordado al aprobar el plan): la devolución queda como crédito (o nota de crédito si estaba facturada) y se crea un pedido nuevo a cuenta corriente con lo que se lleva, elegido en el mismo formulario. Se compensan en la cuenta.
180. **Stock**: vuelve solo lo marcado (movimiento `return`); por defecto no vuelve con motivo "falla" o "vencido". Numeración `D-0001`.
181. **Anular una devolución** (con motivo y contraseña reciente) revierte stock, crédito o reintegro. Con nota de crédito no se anula (ya es un comprobante fiscal; se corregiría con una nota de débito, fuera de esta etapa). El pedido de cambio no se toca.
182. El **recargo del Círculo** no se devuelve en la nota de crédito parcial (`TODO(confirmar)` 15.5).

### Inicio y avisos
183. **`GET /dashboard`** sin permiso específico: cada rol ve lo que puede atender (lo filtra el servicio). Indicadores, "Para atender" ordenado por gravedad (urgente, importante, para revisar), próximas 3 tandas y caja de hoy. Las facturas pendientes de cargar en ARCA no aparecen (9.4).
184. **Avisos en la app**: `notify()` ahora también guarda el aviso en `notifications` para los roles de la columna "en la app" de Configuración → Avisos, con enlace a la sección. Aparecen en "Para atender" 14 días; cada usuario los descarta ("Listo"); se borran solos a los 60 días. Se sumó el aviso de cuenta bloqueada por intentos fallidos.
185. **"Cuentas vencidas"** usa el cálculo de vencidos existente con el plazo general (`TODO(confirmar)` 15.7).

### Tiempo real
186. **Presencia** en memoria en el gateway (un solo proceso de API): sockets por usuario; se avisa a todos al conectarse o desconectarse alguien. El menú lateral (y "Más" en celular) muestra "También conectados". Al reconectar se refrescan todas las pantallas (ya estaba).
187. **Inicio se invalida con cualquier cambio** que llega por socket (solo se vuelve a pedir si está abierto).
188. **Criterio de los 2 segundos** medido en un test de integración (socket) y en un E2E con dos navegadores (confirmar en uno, la tarjeta cambia de columna en el otro).

### Historial de consumo
189. Pedidos **entregados** y ventas de mostrador del cliente, con lo devuelto descontado (montos con IVA). El período anterior es el de igual largo inmediatamente antes. Gráfico de barras en SVG propio (sin librería). "Repetir" usa el flujo existente; las ventas de mostrador no se repiten.

### Despliegue (18)
190. **Una imagen de API** que corre con `@swc-node/register` (el mismo runtime que desarrollo y tests; compila al arrancar, ~2 s) en lugar de un paso de build; `@swc/core` y `@swc-node/register` pasan a dependencias. **Una imagen web** = Caddy con el build de Vite y el Caddyfile (HSTS, CSP, compresión, caché de `/assets` por un año).
191. **Homologación preparada pero no desplegada**: falta el VPS y el dominio. Se probó el compose completo localmente con `DOMAIN=localhost`. Despliegue por tag `v*` con GitHub Actions → GHCR → SSH → `deploy.sh` (bootstrap con el usuario `migrations`, chequeo de `/health` y vuelta a la versión anterior si falla). Guía en `docs/despliegue.md`.
192. **Una sola lista de modelos** (`src/models.ts`) para la API y los comandos de consola: antes `bootstrap` no creaba los índices de los modelos de la Etapa 8 (por ejemplo, el único de `providerMessageId`), y en producción `autoIndex` está apagado.

### Archivo del Círculo (muestra del negocio)
193. **Formato real del archivo de liquidación** (reemplaza el de ejemplo; cierra el `TODO(confirmar)` 15.5 del formato): ancho fijo de 59 caracteres, CRLF, sin cabecera ni total, una línea por cuota del período, ordenado por letra, fecha y número. Columnas: matrícula (5 dígitos, ceros a la izquierda; error si tiene más de 5 o ninguno), fecha de la cuota `dd/mm/aaaa` (la de la compra, corrida un mes por cuota; si el mes no tiene ese día, el último), `FAC  `, letra, punto de venta (4), número (8), fecha de generación del archivo, importe con punto decimal alineado a la derecha (11). Las notas de crédito no van. Verificado regenerando la muestra de 109 líneas, idéntica byte por byte.
194. **El agente arma y manda presupuestos** (herramienta `crear_presupuesto`, pedido del responsable): con los SKU de `buscar_productos`, el precio vigente y la validez de Configuración; se envía en PDF por la misma conversación y queda "enviado". Lo puede pedir **cualquier número**: si no es de un cliente, el presupuesto va a consumidor final con el contacto de WhatsApp (nombre y teléfono) y, al pasarlo a pedido, se elige el cliente. No reserva stock. Una configuración del agente guardada antes de existir la herramienta la toma como habilitada.

### Dependencias
195. **Mongoose 9 (driver de MongoDB 7.9)**: `pnpm audit` del CI marcó avisos del driver 6.x (uno crítico, solo corregido en 7.8+). Se pasa a Mongoose 9.13.5 y Agenda 6.2.9 / `@agendajs/mongo-backend` 4.0.6, respetando la antigüedad mínima de publicación de pnpm (sin excepciones). Los tipos de Mongoose 9 son más estrictos: los modelos declaran `createdBy`/`updatedBy` y `op()` conserva los literales de los filtros.

## Etapa 10 — Producción, respaldos, exportaciones e importación

### Respaldos (19)
196. **Contenedor `backup` aparte** (imagen = la de la API + `mongodump`/`mongorestore` copiados de `mongo:7`, `age` y `rclone`). La API no tiene herramientas ni credenciales de almacenamiento: solo inserta pedidos en `backups` y lee las copias locales (volumen montado de solo lectura). El contenedor revisa cada 15 s los turnos (`settings.backup.schedule`, hora de Argentina, ventana de 2 h para no perder un turno si estuvo caído) y los pedidos; el avance llega a la web por los change streams. **Una copia a la vez** con un índice único parcial (`active: true`); el mismo turno no corre dos veces (índice único de `slot`). Usuario de Mongo `backup` (rol `backup` + escribir solo en `ned.backups`), creado por `deploy/mongo/backup-user.js` (idempotente).
197. **Retención por carpetas del almacenamiento**: las credenciales del servidor pueden subir y leer pero **no borrar** (19.4), así que el servidor no puede aplicar la retención. Cada copia se sube a `intradia/`, `diaria/` (la primera del día), `semanal/` (domingo), `mensual/` (día 1), `manual/` u `operacion/`, y las reglas de vencimiento de cada carpeta en el almacenamiento aplican los plazos. Configuración muestra y guarda la retención como referencia (`TODO(confirmar)`: cargar las reglas en el proveedor elegido). En el VPS solo quedan las de las últimas 48 h.
198. **Cifrado con `age`**: en el servidor está solo la clave **pública** (`BACKUP_AGE_RECIPIENT`); la privada la guarda el técnico y se pasa a `restore.sh`. Los archivos de `uploads` van por un remoto `crypt` de rclone (incremental, `--immutable`), y la configuración (compose, Caddyfile, scripts, `.env`) en un `.tar.gz.age` por día en `config/`.
199. **"Descargar copia"** solo para las copias locales (48 h): baja el archivo cifrado, con reconfirmación y auditoría. Las más viejas las baja el técnico del almacenamiento.
200. **Copia antes de operaciones riesgosas** (cambio masivo de precios e importaciones): se pide una copia `operacion` y se espera hasta 2 minutos; si falla o no termina, **no se aplica nada** (`BACKUP_FAILED`). Sin contenedor de respaldos (`BACKUP_ENABLED=false`, desarrollo) se saltea. No hay anulación de comprobantes en lote, así que ese caso de 19.2 no aplica todavía. Antes de cada despliegue a producción el workflow corre `backup-now.sh`.
201. **Vigilancia cada 15 min** (Agenda): aviso `backup.failed` (correo + Inicio) por copia fallida, pedido no tomado en 30 min, copia trabada más de 2 h, copia de la base de menos de la mitad que la anterior y 12 h sin ninguna copia de la base (sin repetir el aviso dentro de las 12 h). Además, ping a Healthchecks.io desde el contenedor si se configura (`TODO(confirmar)` 19.5).
202. **Restauración**: `restore.sh` restaura por defecto en `ned_restore`/`ned_audit_restore` (consulta o prueba, sin `--oplogReplay`, que no admite filtros). `--produccion` hace una copia previa, para la API, restaura **todo** con `--drop --oplogReplay` (también los usuarios de Mongo: por eso el `.env` tiene que ser el de la copia) y vuelve los archivos. Al restaurar usuarios se invalida la sesión de root y la repetición del oplog falla por autenticación: el script hace una segunda pasada solo en ese caso. Los pedidos que quedaron "en curso" dentro de la copia se cierran.
203. **Prueba real con Docker** (`pnpm test:backups`): MinIO con bloqueo de objetos y una política sin `DeleteObject` como almacenamiento externo, copia manual y programada, archivo cifrado en el almacenamiento, borrado rechazado, restauración en `ned_restore` y en un proyecto limpio comparando conteos y suma de saldos (7 s con los datos de ejemplo). La imagen oficial de MinIO ya no está en Docker Hub: la prueba usa `bitnamilegacy/minio`.

### Estado, exportaciones e importación
204. **Estado del sistema** (`GET /system/status`, `settings.manage`): versión (`APP_VERSION`, la pone el compose con el tag), base, cola, último mensaje de WhatsApp, certificado de ARCA y comprobantes sin CAE, disco (`statfs` del volumen de archivos) y última/próxima copia. Tarea cada hora: aviso nuevo `system.disk_full` al pasar el 80 % (una vez por día).
205. **Exportaciones** en CSV con `;`, coma decimal y marca UTF-8 (abren directo en Excel argentino), sin librería; celdas que empiezan con `=`, `+`, `-` o `@` se escapan (inyección de fórmulas). Auditadas (`export.run`).
206. **Libro IVA Digital, ventas** (comprobantes de 266 caracteres y alícuotas de 62, RG 4597) solo con comprobantes autorizados del mes. `TODO(confirmar)` 7.11.9: revisarlo con el contador antes de presentarlo.
207. **Importación inicial** (sección 20) en CSV (no Excel, como en la carga de catálogo): vista previa guardada en `imports` con errores por fila; **no se aplica si hay errores**, se aplica una sola vez (cambio de estado dentro de la transacción), todo o nada y con copia previa. Clientes: duplicados por CUIT y teléfono (E.164) contra la base y dentro del archivo; los existentes se omiten. Stock: movimiento `adjustment` hasta la cantidad contada, nota "Stock inicial al <fecha>". Saldos: asiento `ajuste` "Saldo inicial al <fecha>" (positivo = debe), sin tope y una sola vez por cliente. Productos: la carga de catálogo de Inventario. Planilla de control en pantalla y en CSV con lugar para la firma.

### Producción (18)
208. **Homologación y producción son dos proyectos de Compose** (`/opt/ned-homologacion` y `/opt/ned`, `COMPOSE_PROJECT_NAME`), con su `.env`, sus volúmenes y sus credenciales de respaldo. Tag `v*` → homologación; producción por `workflow_dispatch` con el tag ya probado, entorno `produccion` con aprobación manual y copia de seguridad antes. `deploy/harden.sh` arma el VPS (usuario, SSH solo con clave, ufw, fail2ban, actualizaciones automáticas y Docker). Sentry queda afuera (los errores quedan en los logs y en la auditoría).

### Apariencia
209. **Tamaño de la letra por usuario** (pedido del responsable, no está en la especificación): Chica, Normal, Grande y Muy grande en "Usuario y apariencia", junto al color y el tema; se guarda en el usuario (`uiFontSize`) y vale en todas sus computadoras. Escala **toda** la interfaz con `zoom` en la raíz (0,9 / 1,15 / 1,3), porque las medidas del CSS están en px; probado en 375 px con "Muy grande" sin scroll horizontal.
