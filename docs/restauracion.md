# Restauración de una copia de seguridad (sección 19.6)

Las copias **no se restauran desde la app**: reemplazan todos los datos. Se hace en el servidor, con `deploy/restore.sh`, y hace falta la **clave privada de age** (la guarda el técnico; no está en el servidor).

## Qué hay en cada copia
| Dónde (almacenamiento externo) | Qué | Cuándo |
|---|---|---|
| `intradia/`, `diaria/`, `semanal/`, `mensual/` | Toda la base (`ned` y `ned_audit`) en el mismo instante, cifrada: `ned-AAAAMMDD-HHMM-automatica-xxxxxx.age` | 03:00, 13:30 y 20:30 (Configuración → Datos y sistema) |
| `manual/`, `operacion/` | Igual, pedida a mano o antes de un cambio masivo / importación / despliegue | Cuando se pide |
| `archivos/` | Fotos, audios y PDFs (`uploads`), cifrados con nombres ocultos (remoto `crypt` de rclone) | 03:30, incremental |
| `config/` | `docker-compose.yml`, `Caddyfile`, scripts y `.env`, cifrados: `config-AAAAMMDD-HHMM-....tar.gz.age` | 03:30 |

En el servidor quedan además las copias de la base de las últimas 48 h (volumen `backups`).

Para ver qué hay: `docker compose exec backup rclone lsf ned:ned-backups/diaria/` (o la carpeta que corresponda).

## 1. Consultar un dato viejo o probar una copia (sin tocar la base en uso)
```bash
cd /opt/ned
./restore.sh diaria/ned-20261215-0300-automatica-a1b2c3.age ~/age.key
```
- Restaura en las bases **`ned_restore`** y **`ned_audit_restore`** y muestra cuántos documentos hay por colección y la suma de saldos.
- Para mirar: `docker compose exec mongo mongosh -u readonly -p` → `use ned_restore`.
- Al terminar: `docker compose exec mongo mongosh -u root -p --eval "db.getSiblingDB('ned_restore').dropDatabase(); db.getSiblingDB('ned_audit_restore').dropDatabase()"`.
- Esta restauración no repite el registro de cambios del momento de la copia (pueden faltar las escrituras de esos segundos): sirve para consultar, no para volver atrás.

## 2. Volver atrás la base en uso (mismo servidor)
```bash
cd /opt/ned
./restore.sh manual/ned-20261216-1100-manual-d4e5f6.age ~/age.key --produccion
```
1. Pide escribir `RESTAURAR`.
2. Hace una copia de lo que hay ahora (por si hay que deshacer).
3. Para la API, restaura **toda** la base de forma consistente (`--drop --oplogReplay`), vuelve los archivos que falten y cierra los pedidos de copia que quedaron a medias.
4. Muestra los conteos y la suma de saldos, y vuelve a levantar la API y el contenedor de respaldos.

Avisar antes a todos: lo cargado después de la copia se pierde.

## 3. Servidor nuevo (el VPS se rompió o se perdió)
1. Crear el VPS y prepararlo con `deploy/harden.sh` (ver `docs/puesta-en-produccion.md`, pasos 1 y 2).
2. Recuperar la configuración desde otra máquina con rclone y la clave de age:
   ```bash
   rclone copy ned:ned-backups/config/ ./config --include 'config-20261216-*'     # la más nueva
   age -d -i age.key config/config-20261216-0330-*.tar.gz.age | tar -xz -C /opt/ned
   ```
   Así vuelven el `.env` (mismas contraseñas de Mongo, claves de cifrado de campos y de JWT), el compose, el Caddyfile y los scripts. **Tiene que ser este `.env`**: la restauración trae también los usuarios de Mongo, y sin las mismas claves de cifrado no se leen el certificado de ARCA ni los tokens guardados.
3. Copiar `rclone.conf` (lo guarda el técnico junto a la clave de age) a `/opt/ned/`.
4. Levantar la base y los respaldos, y restaurar la copia más nueva:
   ```bash
   cd /opt/ned
   docker compose up -d --wait mongo
   docker compose up -d backup
   ./restore.sh diaria/ned-20261216-0300-automatica-a1b2c3.age ~/age.key --produccion
   ./deploy.sh <tag de la versión que estaba en producción>
   ```
5. Apuntar el DNS a la IP nueva y verificar (`docs/despliegue.md`, sección 5).
6. Comparar los conteos y la suma de saldos que muestra `restore.sh` con la última planilla de control o con un listado de cuenta corriente impreso.

## 4. Prueba trimestral (19.6)
- Una vez por trimestre, restaurar la copia diaria más nueva en `ned_restore` (paso 1) y anotar en la tabla de abajo los conteos, la suma de saldos y cuánto tardó.
- Antes de producción se probó todo el circuito con `pnpm test:backups` (Docker y MinIO): copia manual y programada, archivo cifrado en el almacenamiento, credencial que no puede borrar y restauración en un proyecto limpio con los mismos conteos y saldos (7 s con los datos de ejemplo).

| Fecha | Copia | Clientes | Comprobantes | Suma de saldos | Tiempo | Quién |
|---|---|---|---|---|---|---|
| | | | | | | |
