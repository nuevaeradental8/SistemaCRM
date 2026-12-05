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
