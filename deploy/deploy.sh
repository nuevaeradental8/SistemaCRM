#!/usr/bin/env bash
# Despliegue de una versión (18.4), en el servidor: ./deploy.sh v1.2.0
# Baja las imágenes, levanta, corre bootstrap (índices y configuración, idempotente) y verifica /health.
# Si el chequeo falla, vuelve a la versión anterior.
set -euo pipefail
cd "$(dirname "$0")"
NEW="${1:?Uso: ./deploy.sh <tag>}"
PREV="$(cat .deployed-tag 2>/dev/null || echo latest)"

up() {
  export TAG="$1"
  docker compose pull api caddy backup
  docker compose up -d --remove-orphans
}

healthy() {
  for _ in $(seq 1 30); do
    if docker compose exec -T api node -e "fetch('http://127.0.0.1:3000/api/v1/health').then(r=>r.json()).then(b=>process.exit(b.ok&&b.jobs==='ok'?0:1)).catch(()=>process.exit(1))"; then return 0; fi
    sleep 4
  done
  return 1
}

echo "→ Desplegando $NEW (anterior: $PREV)"
up "$NEW"
docker compose run --rm -e MONGODB_URI="$(grep ^MONGODB_MIGRATIONS_URI= .env | cut -d= -f2-)" api node -r @swc-node/register src/cli/bootstrap.ts
if healthy; then
  echo "$NEW" > .deployed-tag
  echo "✓ $NEW en línea"
else
  echo "✗ /health falló: vuelvo a $PREV" >&2
  up "$PREV"
  healthy && echo "✓ $PREV restaurada" >&2
  exit 1
fi
