# syntax=docker/dockerfile:1

ARG NODE_VERSION=24

# ---- Build: compile TypeScript, then drop dev dependencies ----
FROM node:${NODE_VERSION}-alpine AS builder

WORKDIR /app

# Dependency manifests first, so the install layer is cached until they change
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --no-audit --no-fund

COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build \
    && npm prune --omit=dev --ignore-scripts \
    # Tests and test helpers are compiled too; they are not needed at runtime
    && find target -name '*.spec.js' -delete \
    && rm -rf target/testing

# ---- Runtime ----
FROM node:${NODE_VERSION}-alpine AS production

ENV NODE_ENV=production \
    PORT=3000

# dumb-init forwards signals so the server (and the OpenTelemetry SDK) can
# flush and shut down cleanly on SIGTERM
RUN apk add --no-cache dumb-init

WORKDIR /app

# The image's built-in non-root `node` user owns the files: no extra chown layer
COPY --chown=node:node package.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/target ./target

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "target/server.js"]
