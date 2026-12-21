#!/usr/bin/env bash
# Copia de seguridad manual ya (19.3), en el servidor: ./backup-now.sh "antes de actualizar"
# La hace el contenedor `backup` y queda en la lista de Configuración → Datos y sistema.
set -euo pipefail
cd "$(dirname "$0")"
docker compose exec -T backup node -r @swc-node/register src/cli/backup-worker.ts --now "${1:-Copia manual desde el servidor}"
