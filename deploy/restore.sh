#!/usr/bin/env bash
# Restauración de una copia (19.6). Ver docs/restauracion.md. En el servidor, en la carpeta del proyecto:
#
#   ./restore.sh <copia> <clave-privada-age>                 → a las bases ned_restore y ned_audit_restore (prueba)
#   ./restore.sh <copia> <clave-privada-age> --produccion    → reemplaza ned y ned_audit (pide escribir RESTAURAR)
#
# <copia>: un archivo local (/var/lib/docker/... o ./ned-2026...age) o una ruta del almacenamiento externo
# (diaria/ned-20261216-0300-automatica-abc123.age). La clave privada NO vive en el servidor: la trae el técnico.
set -euo pipefail
cd "$(dirname "$0")"
SRC="${1:?Uso: ./restore.sh <copia> <clave-privada-age> [--produccion]}"
KEY="${2:?Falta la clave privada de age}"
MODE="${3:-}"
ROOT_PW="$(grep ^MONGO_ROOT_PASSWORD= .env | cut -d= -f2-)"
URI="mongodb://root:${ROOT_PW}@mongo:27017/?authSource=admin&replicaSet=rs0"
test -r "$KEY" || { echo "✗ No puedo leer la clave $KEY" >&2; exit 1; }

if [ "$MODE" = "--produccion" ]; then
  echo "⚠ Esto REEMPLAZA la base de producción por la copia $SRC."
  echo "  Antes se hace una copia de lo que hay ahora (./backup-now.sh)."
  read -r -p "Escribí RESTAURAR para seguir: " ok
  [ "$ok" = "RESTAURAR" ] || { echo "Cancelado."; exit 1; }
  ./backup-now.sh "Antes de restaurar $SRC" || { echo "✗ No se pudo hacer la copia previa: no restauro." >&2; exit 1; }
  docker compose stop api
  # Restauración completa y consistente (--oplogReplay no admite filtros): también vuelven los usuarios de Mongo,
  # por eso el .env tiene que ser el de la copia (docs/restauracion.md, servidor nuevo).
  NS=(--drop --oplogReplay)
  TARGET=ned
  FILES=(-v uploads:/restore-uploads)
else
  # Prueba o consulta: a bases aparte. Sin --oplogReplay (no admite filtros): pueden faltar las escrituras de los
  # segundos que duró la copia.
  NS=(--drop --nsInclude 'ned.*' --nsInclude 'ned_audit.*' --nsFrom '$db$.$coll$' --nsTo '$db$_restore.$coll$')
  TARGET=ned_restore
  FILES=()
fi

START=$(date +%s)
# Si la copia no está en el disco, se baja del almacenamiento externo dentro del contenedor.
docker compose run --rm -T --no-deps -e SRC="$SRC" -e URI="$URI" -e NSARGS="${NS[*]}" -v "$(realpath "$KEY")":/run/age.key:ro \
  -v "$(pwd)":/host:ro ${FILES[@]+"${FILES[@]}"} --entrypoint bash backup -eo pipefail -c '
    trap '\''echo "✗ falló: $BASH_COMMAND" >&2'\'' ERR
    if [ -f "/host/$SRC" ]; then IN="/host/$SRC"; elif [ -f "/backups/$(basename "$SRC")" ]; then IN="/backups/$(basename "$SRC")";
    else IN=/tmp/copia.age; rclone copyto "$RCLONE_REMOTE/$SRC" "$IN"; fi
    restore() { age -d -i /run/age.key "$IN" | mongorestore --uri="$URI" --archive --gzip $NSARGS 2>/tmp/restore.log; }
    # Restauración completa: al volver los usuarios de Mongo se invalida la sesión de root y la repetición del oplog
    # falla por "requires authentication". La segunda pasada entra con los usuarios ya restaurados y termina bien.
    restore || { grep -q "requires authentication" /tmp/restore.log && echo "(segunda pasada)" && restore; } \
      || { grep -iv index /tmp/restore.log | tail -5 >&2; exit 1; }
    tail -1 /tmp/restore.log
    # En producción también vuelven los archivos (incremental: solo baja lo que falta).
    if [ -d /restore-uploads ]; then rclone copy "$RCLONE_FILES_REMOTE/uploads" /restore-uploads && echo "✓ archivos"; fi
  '
echo "✓ Restaurada en $TARGET en $(( $(date +%s) - START )) s"

# La copia se tomó mientras se hacía ella misma: ese pedido quedó "en curso" en los datos restaurados.
docker compose exec -T mongo mongosh "$URI" --quiet --eval "
  db.getSiblingDB('$TARGET').backups.updateMany({ status: { \$in: ['pendiente', 'en_curso'] } },
    { \$set: { status: 'error', active: false, step: '', error: 'Quedó a medias en la copia restaurada', finishedAt: new Date() } })" >/dev/null

# Control: cantidad de documentos por colección y suma de saldos (comparar con la planilla o con producción).
docker compose exec -T mongo mongosh "$URI" --quiet --eval "
  const d = db.getSiblingDB('$TARGET');
  d.getCollectionNames().sort().forEach((c) => print(c.padEnd(28), d[c].countDocuments()));
  const s = d.customers.aggregate([{ \$group: { _id: null, t: { \$sum: '\$balanceCents' } } }]).toArray()[0];
  print('suma de saldos (centavos)'.padEnd(28), s ? s.t : 0);
"
if [ "$MODE" = "--produccion" ]; then docker compose restart backup && docker compose start api; fi
