# Puesta en producción (Etapa 10)

Complementa `docs/despliegue.md` (cómo funciona el despliegue) y `docs/restauracion.md` (cómo se vuelve atrás).
**No se cargan datos reales hasta que el paso 4 (respaldos) esté verificado.**

Pendiente del negocio (`TODO(confirmar)`): VPS y ubicación (18.1), dominio, proveedor del almacenamiento externo (19.4), Healthchecks.io (19.5), certificado de ARCA de producción (15.10), número de WhatsApp (15.12–15.14) y la fecha de corte de la importación (20).

## 1. VPS
- Ubuntu Server 24.04, 2 vCPU, 4 GB, 50 GB SSD. Producción y homologación pueden convivir en el mismo VPS (son dos proyectos de Compose separados) o en dos.
- Registros A: `crm.<dominio>` (producción) y `crm-homologacion.<dominio>`.

## 2. Endurecimiento, una vez, como root
```bash
DEPLOY_USER=deploy SSH_KEY="ssh-ed25519 AAAA... tecnico" bash harden.sh
```
Usuario `deploy` solo con clave SSH, sin root ni contraseñas por SSH, firewall (22, 80, 443), fail2ban, actualizaciones de seguridad automáticas, Docker y las carpetas `/opt/ned` y `/opt/ned-homologacion`.

## 3. Almacenamiento externo (19.4)
En **otro proveedor** que el VPS (Backblaze B2, Cloudflare R2 o S3):
1. Un bucket `ned-backups` con **bloqueo de objetos** (o versiones) para que nada se pueda borrar antes de tiempo.
2. **Reglas de vencimiento por carpeta** (19.5, ajustables en Configuración → Datos y sistema): `intradia/` 7 días · `diaria/` 14 días · `semanal/` 8 semanas · `mensual/` 12 meses · `manual/` y `operacion/` 90 días · `config/` 90 días. `archivos/` sin vencimiento. Las copias de cierre de mes: lo que indique el contador (`TODO(confirmar)`).
3. Una **clave de aplicación que pueda listar, leer y escribir, pero no borrar** (B2: sin `deleteFiles`; S3/R2: sin `s3:DeleteObject`).
4. En una máquina del técnico (no en el servidor):
   ```bash
   age-keygen -o ned-backups.key        # muestra la clave pública (age1...)
   ```
   Guardar `ned-backups.key` en dos lugares seguros (por ejemplo, el gestor de contraseñas del técnico y un pendrive en el negocio). **Sin esta clave no se puede abrir ninguna copia.**

## 4. Primera puesta en marcha de producción, como `deploy`
```bash
cd /opt/ned
# Del repo: deploy/docker-compose.yml, Caddyfile, deploy.sh, backup-now.sh, restore.sh y la carpeta mongo/
cp .env.example .env && nano .env        # DOMAIN=crm.<dominio>, contraseñas nuevas (distintas de homologación),
                                         # BACKUP_AGE_RECIPIENT=age1..., RCLONE_REMOTE, HEALTHCHECK_PING_URL
cp rclone.conf.example rclone.conf && nano rclone.conf   # credenciales del paso 3 y claves del remoto crypt
chmod 600 .env rclone.conf
./deploy.sh v1.0.0                       # baja las imágenes (api, web y backup), levanta, bootstrap y /health
docker compose run --rm api node -r @swc-node/register src/cli/create-admin.ts
```
- En una base que ya existía (creada antes de la Etapa 10) hay que crear el usuario de respaldos una vez:
  `docker compose exec -T -e MONGO_BACKUP_PASSWORD="$(grep ^MONGO_BACKUP_PASSWORD= .env | cut -d= -f2-)" mongo mongosh -u root -p --file /docker-entrypoint-initdb.d/backup-user.js`
- Verificar los respaldos **antes de cargar datos**:
  ```bash
  ./backup-now.sh "primera copia"                              # ✓ copia ned-...age
  docker compose exec backup rclone lsf ned:ned-backups/manual/  # está en el almacenamiento
  docker compose exec backup rclone deletefile ned:ned-backups/manual/<archivo>   # tiene que FALLAR
  ./restore.sh manual/<archivo> ~/ned-backups.key              # restaura en ned_restore y muestra conteos
  ```
  Y en Configuración → Datos y sistema: "Hacer copia ahora", el historial y el estado del sistema.

## 5. GitHub
- Settings → Environments:
  - `homologacion`: `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY` (y `DEPLOY_PORT` si no es 22). Despliega en `/opt/ned-homologacion` con cada tag `v*`.
  - `produccion`: los mismos secretos y **Required reviewers** (el responsable aprueba). Se dispara desde Actions → Deploy → Run workflow con el tag ya probado en homologación; antes de desplegar hace una copia (`backup-now.sh`).
- Si las imágenes de GHCR son privadas: `docker login ghcr.io` en el servidor con un token de solo lectura.

## 6. ARCA y WhatsApp de producción
- Configuración → ARCA: entorno **producción**, generar el pedido de certificado, subirlo a ARCA y cargar el certificado (15.10).
- Configuración → Agente e integraciones: número y token de producción; en Meta, el webhook `https://crm.<dominio>/api/v1/whatsapp/webhook`.

## 7. Datos iniciales (sección 20), con la fecha de corte acordada
1. Inventario → Productos → Importar CSV (catálogo por distribuidor).
2. Configuración → Datos y sistema → Importación inicial: clientes, después stock (conteo físico) y después saldos. Cada uno muestra los errores por fila; se aplica solo sin errores, una vez y con copia previa.
3. Configuración → Negocio y comprobantes: contadores de remitos y presupuestos para que sigan la numeración que ya usan; en ARCA, el último número autorizado lo consulta el sistema al facturar.
4. **Planilla de control**: bajarla, compararla con los números del negocio y firmarla. Con eso arranca el uso real.

## 8. Verificación final
- `https://www.ssllabs.com/ssltest/` sobre `crm.<dominio>`: nota **A** (HSTS y TLS de Caddy).
- Desde afuera, 27017 y 3000 cerrados (`docs/despliegue.md`, sección 5).
- Monitor externo sobre `/api/v1/health` y Healthchecks.io recibiendo los pings de cada copia.
- Probar desde un celular: entrar, cargar un pedido, ver Inicio.
