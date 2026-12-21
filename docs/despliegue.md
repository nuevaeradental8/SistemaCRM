# Despliegue en el VPS (sección 18)

Todo corre en un solo VPS con Docker Compose: **Caddy** (HTTPS automático, sirve la web y hace de proxy a la API), la **API** (también corre la cola de Agenda), el contenedor de **respaldos** (sección 19) y **MongoDB 7** (replica set de un nodo, con `--auth` y `keyFile`). Solo Caddy publica puertos (80 y 443); Mongo y la API quedan en la red interna de Docker.

Archivos: `Dockerfile` (destinos `api`, `web` y `backup`), `deploy/docker-compose.yml`, `deploy/Caddyfile`, `deploy/mongo/` (`init.js` y `backup-user.js`), `deploy/deploy.sh`, `deploy/backup-now.sh`, `deploy/restore.sh`, `deploy/harden.sh`, `deploy/.env.example`, `deploy/rclone.conf.example` y `.github/workflows/deploy.yml`.

Para la puesta en producción (VPS, almacenamiento externo, GitHub, datos iniciales) ver **`docs/puesta-en-produccion.md`**; para volver atrás una copia, **`docs/restauracion.md`**.

> Homologación: sin datos reales. **No se cargan datos reales en producción hasta que los respaldos funcionen** (`docs/puesta-en-produccion.md`, paso 4).

## 1. Servidor
- Ubuntu Server 24.04 LTS, 2 vCPU, 4 GB de RAM, 50 GB SSD. `TODO(confirmar)` 18.1: proveedor y ubicación (São Paulo si hay).
- Registro A de `crm-homologacion.<dominio>` (o el que se elija) apuntando a la IP del VPS. `TODO(confirmar)` 18.1: dominio.

## 2. Endurecimiento (18.3), una sola vez, como root
```bash
adduser --disabled-password --gecos "" deploy
mkdir -p /home/deploy/.ssh && cp ~/.ssh/authorized_keys /home/deploy/.ssh/ && chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh
# SSH solo con clave y sin root
sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin no/; s/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config && systemctl restart ssh
# Firewall: solo SSH, 80 y 443 (Docker se saltea ufw en los puertos publicados: por eso Mongo y la API no publican)
apt update && apt install -y ufw fail2ban unattended-upgrades
ufw default deny incoming && ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443 && ufw --force enable
systemctl enable --now fail2ban
dpkg-reconfigure -f noninteractive unattended-upgrades
timedatectl set-timezone UTC
# Docker oficial
curl -fsSL https://get.docker.com | sh && usermod -aG docker deploy
```
- Si el proveedor trae un panel web expuesto, deshabilitarlo o protegerlo.
- La rotación de logs ya está en el compose (`max-size: 10m`, `max-file: 5`).

## 3. Primera puesta en marcha, como `deploy`
```bash
sudo mkdir -p /opt/ned && sudo chown deploy:deploy /opt/ned && cd /opt/ned
# Copiar desde el repo: deploy/docker-compose.yml, deploy/Caddyfile, deploy/deploy.sh y deploy/mongo/init.js (en mongo/)
cp .env.example .env && nano .env          # completar (secretos con openssl rand -base64 48 / 32)
chmod 600 .env
# Si las imágenes de GHCR son privadas: docker login ghcr.io -u <usuario> (token con read:packages)
./deploy.sh latest                          # baja, levanta, bootstrap y chequeo de /health
docker compose run --rm api node -r @swc-node/register src/cli/create-admin.ts   # primer admin (interactivo)
```
- `bootstrap` crea la configuración por defecto y los índices; es idempotente y corre en cada despliegue con el usuario `migrations`.
- El seed de ejemplo **nunca** corre en el servidor.

## 4. Despliegue de versiones (18.4)
- Al crear un tag `v*` en GitHub: tests (el mismo CI) → imágenes `ghcr.io/<dueño>/sistemacrm-api` y `-web` con el tag y `latest` → SSH al VPS → `./deploy.sh <tag>`.
- `deploy.sh` baja las imágenes, levanta, corre `bootstrap`, verifica `/health` (API, Mongo y cola de tareas) y, si falla, **vuelve a la versión anterior** (guardada en `.deployed-tag`).
- Secretos del entorno `homologacion` en GitHub (Settings → Environments): `DEPLOY_HOST`, `DEPLOY_USER` (`deploy`), `DEPLOY_SSH_KEY` (clave privada solo para esto) y, opcional, `DEPLOY_PORT`.
- Ventana de despliegue fuera del horario comercial. Producción: Actions → Deploy → Run workflow con el tag (entorno `produccion` con aprobación); hace `backup-now.sh` antes de `deploy.sh`.

## 5. Verificación después de desplegar
```bash
curl -s https://crm-homologacion.<dominio>/api/v1/health          # {"ok":true,"db":"ok","jobs":"ok"}
# Desde otra máquina: 27017 y 3000 no tienen que responder
nc -z -w3 <ip-del-vps> 27017 || echo "27017 cerrado"
nc -z -w3 <ip-del-vps> 3000 || echo "3000 cerrado"
```
- Probado localmente con `DOMAIN=localhost` (certificado interno de Caddy): HTTPS, redirección de http a https, HSTS, CSP, la web con rutas de la SPA, `/api` y `/socket.io` por el proxy, y Mongo y la API sin puertos publicados.

## 6. Monitoreo (18.5)
- Monitor externo (UptimeRobot, Better Stack o Healthchecks.io) sobre `/api/v1/health` cada 5 minutos, con aviso al admin. `TODO(confirmar)`: cuál.
- Sentry y el aviso de disco al 80 % se suman con la Etapa 10.
