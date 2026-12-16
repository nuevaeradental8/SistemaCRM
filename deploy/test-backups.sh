#!/usr/bin/env bash
# Prueba de punta a punta de los respaldos (sección 19, criterio de la Etapa 10), con Docker y sin servicios externos:
#   bash deploy/test-backups.sh
# Arma dos proyectos de Compose (uno con datos y uno limpio) y un MinIO con bloqueo de objetos como almacenamiento
# externo. Verifica: copia manual y programada, archivo cifrado en el almacenamiento, credencial que no puede borrar,
# copia de archivos, y restauración con restore.sh en el proyecto limpio comparando conteos y saldos (y el tiempo).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
W="$(mktemp -d)"
NET=ned-test-net
MINIO=ned-test-minio
# La imagen oficial de MinIO ya no está en Docker Hub: se usa la de Bitnami archivada (trae `mc`). Solo para esta prueba.
MINIO_IMAGE=bitnamilegacy/minio:2025.7.23
say() { printf '\n\033[1m→ %s\033[0m\n' "$*"; }
fail() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
cleanup() {
  if [ -n "${KEEP:-}" ]; then echo "(KEEP: quedan los proyectos en $W)"; return; fi
  for p in prod limpio; do [ -d "$W/$p" ] && (cd "$W/$p" && docker compose down -v --remove-orphans >/dev/null 2>&1 || true); done
  docker rm -f "$MINIO" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$W"
}
trap cleanup EXIT

say "Imágenes"
docker build -q --target api -t ned-api:test "$ROOT" >/dev/null
docker build -q --target backup -t ned-backup:test "$ROOT" >/dev/null

say "MinIO con bloqueo de objetos y un usuario que solo puede subir y leer"
docker network create "$NET" >/dev/null
docker run -d --name "$MINIO" --network "$NET" -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin-secret "$MINIO_IMAGE" >/dev/null
mc() { docker run --rm --network "$NET" -e HOME=/tmp --entrypoint sh "$MINIO_IMAGE" -c "mc alias set m http://$MINIO:9000 minioadmin minioadmin-secret >/dev/null && $*"; }
for _ in $(seq 1 30); do mc "mc ready m" >/dev/null 2>&1 && break; sleep 1; done
mc "mc mb --with-lock m/ned-backups >/dev/null && cat > /tmp/p.json <<'P'
{\"Version\":\"2012-10-17\",\"Statement\":[
 {\"Effect\":\"Allow\",\"Action\":[\"s3:PutObject\",\"s3:GetObject\"],\"Resource\":[\"arn:aws:s3:::ned-backups/*\"]},
 {\"Effect\":\"Allow\",\"Action\":[\"s3:ListBucket\",\"s3:GetBucketLocation\"],\"Resource\":[\"arn:aws:s3:::ned-backups\"]}]}
P
mc admin policy create m solo-escritura /tmp/p.json >/dev/null && mc admin user add m backup backup-secret-123 >/dev/null && mc admin policy attach m solo-escritura --user backup >/dev/null"

say "Clave de age (la privada queda fuera de los proyectos, como en producción)"
docker run --rm --entrypoint age-keygen ned-backup:test > "$W/age.key" 2>/dev/null
RECIPIENT="$(grep -o 'age1[0-9a-z]*' "$W/age.key")"
OBSCURED="$(docker run --rm --entrypoint rclone ned-backup:test obscure clave-archivos-prueba)"

rnd() { head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24; }
setup() {
  local p="$1" d="$W/$1"
  mkdir -p "$d"
  cp "$ROOT"/deploy/{docker-compose.yml,Caddyfile,deploy.sh,backup-now.sh,restore.sh} "$d/"
  cp -r "$ROOT/deploy/mongo" "$d/mongo"
  local app mig
  app="$(rnd)"; mig="$(rnd)"
  cat > "$d/.env" <<EOF
COMPOSE_PROJECT_NAME=nedtest-$p
DOMAIN=localhost
TAG=test
API_IMAGE=ned-api
BACKUP_IMAGE=ned-backup
MONGO_ROOT_PASSWORD=$(rnd)
MONGO_APP_PASSWORD=$app
MONGO_MIGRATIONS_PASSWORD=$mig
MONGO_READONLY_PASSWORD=$(rnd)
MONGO_BACKUP_PASSWORD=$(rnd)
MONGODB_URI=mongodb://app:$app@mongo:27017/ned?replicaSet=rs0&authSource=admin
MONGODB_MIGRATIONS_URI=mongodb://migrations:$mig@mongo:27017/ned?replicaSet=rs0&authSource=admin
APP_URL=https://localhost
JWT_SECRET=$(head -c 48 /dev/urandom | base64)
FIELD_ENCRYPTION_KEYS={"k1":"$(head -c 32 /dev/urandom | base64)"}
FIELD_ENCRYPTION_ACTIVE_KEY=k1
FILE_URL_SIGNING_KEY=$(head -c 32 /dev/urandom | base64)
SMTP_URL=smtp://localhost:1
MAIL_FROM=Prueba <prueba@localhost>
BACKUP_AGE_RECIPIENT=$RECIPIENT
RCLONE_REMOTE=ned:ned-backups
RCLONE_FILES_REMOTE=nedfiles:
EOF
  cat > "$d/rclone.conf" <<EOF
[ned]
type = s3
provider = Minio
endpoint = http://$MINIO:9000
access_key_id = backup
secret_access_key = backup-secret-123
no_check_bucket = true

[nedfiles]
type = crypt
remote = ned:ned-backups/archivos
password = $OBSCURED
EOF
  cat > "$d/docker-compose.override.yml" <<EOF
services:
  backup:
    networks: [default, minio]
networks:
  minio: { external: true, name: $NET }
EOF
}
setup prod
setup limpio
# Servidor nuevo: se recupera el .env de la copia de configuración (mismas contraseñas), con otro nombre de proyecto.
sed 's/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=nedtest-limpio/' "$W/prod/.env" > "$W/limpio/.env"

say "Proyecto con datos: base, API, respaldos, índices y datos de ejemplo"
cd "$W/prod"
docker compose up -d --wait mongo api >/dev/null 2>&1
MIG="$(grep ^MONGODB_MIGRATIONS_URI= .env | cut -d= -f2-)"
docker compose run --rm -T -e MONGODB_URI="$MIG" api node -r @swc-node/register src/cli/bootstrap.ts >/dev/null
docker compose run --rm -T -e MONGODB_URI="$MIG" -e NODE_ENV=development -e SEED_PASSWORD="$(rnd)" -e SEED_PIN=4826 api node -r @swc-node/register src/cli/seed.ts >/dev/null
docker compose up -d backup >/dev/null 2>&1

ROOT_PW="$(grep ^MONGO_ROOT_PASSWORD= .env | cut -d= -f2-)"
q() { docker compose exec -T mongo mongosh "mongodb://root:$ROOT_PW@mongo:27017/?authSource=admin&replicaSet=rs0" --quiet --eval "$1"; }

say "Copia manual (backup-now.sh)"
./backup-now.sh "prueba de punta a punta" | tee "$W/now.log"
FILE="$(grep -o 'ned-[^ ]*\.age' "$W/now.log")"
mc "mc ls m/ned-backups/manual/" | grep -q "$FILE" || fail "la copia no está en manual/ del almacenamiento"
mc "mc cat m/ned-backups/manual/$FILE" | head -c 40 | grep -q 'age-encryption.org' || fail "el archivo del almacenamiento no está cifrado con age"
echo "✓ $FILE cifrado en manual/"

say "La credencial del servidor no puede borrar"
if docker compose exec -T backup rclone deletefile "ned:ned-backups/manual/$FILE" 2>/dev/null; then fail "la credencial pudo borrar una copia"; fi
mc "mc ls m/ned-backups/manual/" | grep -q "$FILE" || fail "la copia desapareció"
echo "✓ borrado rechazado"

say "Copia programada (turno de ahora) y copia de archivos"
NOW="$(TZ=America/Argentina/Buenos_Aires date +%H:%M)"
q "db.getSiblingDB('ned').settings.updateOne({_id:'main'},{\$set:{'backup.schedule':['$NOW'],'backup.filesSchedule':'$NOW'}})" >/dev/null
for _ in $(seq 1 40); do
  n="$(q "db.getSiblingDB('ned').backups.countDocuments({kind:{\$in:['automatica','archivos']},status:'ok'})")"
  [ "$n" = 2 ] && break; sleep 3
done
[ "$n" = 2 ] || { q "printjson(db.getSiblingDB('ned').backups.find({},{kind:1,status:1,error:1}).toArray())"; fail "no se hicieron las copias programadas"; }
mc "mc ls --recursive m/ned-backups/" | grep -q 'diaria/ned-' || fail "la programada no está en diaria/"
mc "mc ls --recursive m/ned-backups/config/" | grep -q 'config-.*\.tar\.gz\.age' || fail "falta la configuración cifrada"
echo "✓ programada en diaria/ y configuración cifrada en config/"

count() { q "const d=db.getSiblingDB('$1'); print(JSON.stringify(Object.fromEntries(d.getCollectionNames().filter(c=>c!=='backups').sort().map(c=>[c,d[c].countDocuments()]))), d.customers.aggregate([{\$group:{_id:null,t:{\$sum:'\$balanceCents'}}}]).toArray()[0]?.t ?? 0)"; }
BEFORE="$(count ned)"

say "Restauración de prueba en ned_restore (mismo servidor)"
./restore.sh "manual/$FILE" "$W/age.key" | tail -3
[ "$(count ned_restore)" = "$BEFORE" ] || fail "ned_restore no coincide con ned"
echo "✓ ned_restore coincide"

say "Restauración en un servidor limpio (otro proyecto) desde el almacenamiento externo"
cd "$W/limpio"
docker compose up -d --wait mongo api >/dev/null 2>&1
docker compose up -d backup >/dev/null 2>&1
ROOT_PW="$(grep ^MONGO_ROOT_PASSWORD= .env | cut -d= -f2-)"
T0=$(date +%s)
echo RESTAURAR | ./restore.sh "manual/$FILE" "$W/age.key" --produccion > "$W/restore.log" 2>&1 || { tail -30 "$W/restore.log"; fail "restore.sh falló"; }
tail -3 "$W/restore.log"
SECS=$(( $(date +%s) - T0 ))
AFTER="$(count ned)"
[ "$AFTER" = "$BEFORE" ] || { echo "antes: $BEFORE"; echo "después: $AFTER"; fail "los conteos o saldos no coinciden"; }
docker compose up -d --wait api >/dev/null
echo "✓ conteos y suma de saldos iguales; restauración completa en ${SECS} s"
printf '\n\033[32m✓ Respaldos: todo bien\033[0m\n'
