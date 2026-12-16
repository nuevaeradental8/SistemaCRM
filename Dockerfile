# Imágenes de producción (sección 18.2). Dos destinos:
#   docker build --target api -t ned-api .   → API NestJS (también corre la cola de Agenda)
#   docker build --target web -t ned-web .   → Caddy con el build de la web (HTTPS y proxy a la API)
#   docker build --target backup -t ned-backup . → contenedor de respaldos (API + mongodump, age y rclone, sección 19)

FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && corepack prepare pnpm@11.15.1 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/

# --- API ---
FROM base AS api-deps
RUN pnpm install --frozen-lockfile --prod --filter @ned/api...

FROM node:22-bookworm-slim AS api
ENV NODE_ENV=production UPLOADS_DIR=/data/uploads
WORKDIR /app
COPY --from=api-deps /app ./
COPY packages/shared/src packages/shared/src
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
RUN mkdir -p /data/uploads && chown -R node:node /data
USER node
WORKDIR /app/apps/api
EXPOSE 3000
# ponytail: la API corre con @swc-node/register (el mismo runtime que desarrollo y los tests; compila al arrancar,
# ~2 s). Si el arranque llega a importar, precompilar con @swc/core a dist.
CMD ["node", "-r", "@swc-node/register", "src/main.ts"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# --- Respaldos (19.1): el mismo código que la API más las herramientas. Solo este contenedor las tiene. ---
FROM api AS backup
USER root
# mongodump/mongorestore de la imagen oficial de Mongo 7 (la misma versión que la base, amd64 y arm64).
COPY --from=mongo:7 /usr/bin/mongodump /usr/bin/mongorestore /usr/bin/
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates libgssapi-krb5-2 age rclone \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /backups && chown node:node /backups
USER node
HEALTHCHECK NONE
CMD ["node", "-r", "@swc-node/register", "src/cli/backup-worker.ts"]

# --- Web ---
FROM base AS web-build
RUN pnpm install --frozen-lockfile --filter @ned/web...
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN pnpm --filter @ned/web build

FROM caddy:2 AS web
COPY --from=web-build /app/apps/web/dist /srv
COPY deploy/Caddyfile /etc/caddy/Caddyfile
