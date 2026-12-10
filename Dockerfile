# syntax=docker/dockerfile:1

# Pinned by digest so that two builds of the same commit use the same base;
# Renovate keeps the tag and the digest up to date
ARG NODE_IMAGE=node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4

# ---- Build: compile TypeScript, then drop dev dependencies ----
FROM ${NODE_IMAGE} AS builder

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
FROM ${NODE_IMAGE} AS production

# The release workflow adds version, revision and created
LABEL org.opencontainers.image.title="zally-mcp-server" \
      org.opencontainers.image.description="MCP server that validates OpenAPI specifications with the Zally API linter" \
      org.opencontainers.image.source="https://github.com/jbovet/zally-mcp-server" \
      org.opencontainers.image.url="https://github.com/jbovet/zally-mcp-server" \
      org.opencontainers.image.documentation="https://github.com/jbovet/zally-mcp-server#docker-image" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    PORT=3000

# dumb-init forwards signals so the server (and the OpenTelemetry SDK) can
# flush and shut down cleanly on SIGTERM.
# The server never runs npm, yarn or corepack: removing them leaves out their
# bundled dependencies, which carry most of the CVEs scanners report on the
# Node.js base image.
RUN apk add --no-cache dumb-init \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*

WORKDIR /app

# The image's built-in non-root `node` user owns the files: no extra chown layer
COPY --chown=node:node package.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/target ./target

USER node

EXPOSE 3000

# Checks /health, which also reports whether Zally answers. Over stdio there is
# no HTTP server: run with --no-healthcheck (see the README)
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "target/server.js"]
