# ==============================================================================
# fx-sentinel-engine — Multi-stage Production Dockerfile
# ==============================================================================
# Stage 1 (verifier): Ejecuta la suite de pruebas nativa antes de empaquetar.
# Stage 2 (runtime):  Imagen mínima node:22-alpine con usuario no-root (`sentinel`),
#                     cero devDependencies y HEALTHCHECK nativo.
# ==============================================================================

FROM node:22-alpine AS verifier
WORKDIR /app

COPY package.json jsconfig.json ./
COPY src ./src
COPY bin ./bin
COPY tests ./tests

# Puerta de calidad en build: ninguna imagen defectuosa llega a producción
RUN npm test

# ------------------------------------------------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3100 \
    STORAGE_DRIVER=sqlite \
    DB_PATH=/app/data/fx-sentinel.db \
    JSON_FALLBACK_PATH=/app/data/fx-sentinel.json \
    LOG_LEVEL=info

# Usuario no-root de privilegios mínimos (principio de menor privilegio)
RUN addgroup -S sentinel && adduser -S sentinel -G sentinel \
    && mkdir -p /app/data \
    && chown -R sentinel:sentinel /app

COPY --from=verifier --chown=sentinel:sentinel /app/package.json ./
COPY --from=verifier --chown=sentinel:sentinel /app/src ./src
COPY --from=verifier --chown=sentinel:sentinel /app/bin ./bin

RUN chmod +x /app/bin/sentinel.js

USER sentinel

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3100) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Usar formato exec para recibir SIGTERM/SIGINT directamente (Graceful Shutdown)
CMD ["node", "src/server.js"]
