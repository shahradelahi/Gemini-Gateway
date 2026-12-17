# Base stage
FROM --platform=$BUILDPLATFORM node:26-alpine AS base

WORKDIR /app

# Enable corepack for pnpm
RUN npm i -g corepack@latest && corepack enable && corepack prepare pnpm@12.29.0 --activate

FROM base AS builder

WORKDIR /build

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsup.config.ts ./
COPY src ./src
RUN pnpm build

FROM base AS prod-deps

WORKDIR /deps

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM node:26-alpine

WORKDIR /app
ENV NODE_ENV=production \
  NODE_USE_ENV_PROXY=1 \
  NO_PROXY=localhost,127.0.0.1,::1 \
  GEMINI_GATEWAY_HOME=/data \
  GEMINI_GATEWAY_HOST=0.0.0.0 \
  GEMINI_GATEWAY_PORT=8317

RUN mkdir -p /data && chown node:node /data

COPY --from=prod-deps --chown=node:node /deps/node_modules ./node_modules
COPY --from=builder --chown=node:node /build/package.json ./package.json
COPY --from=builder --chown=node:node /build/dist ./dist

USER node
VOLUME ["/data"]
EXPOSE 8317

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.GEMINI_GATEWAY_PORT || 8317) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["serve"]
