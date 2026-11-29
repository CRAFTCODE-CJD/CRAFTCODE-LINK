# Build from the repository root. The companion ignore file excludes local data.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
FROM ${NODE_IMAGE}
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force
COPY src ./src
USER 10001:10001
ENV NODE_ENV=production
CMD ["node", "src/relay/serve.cjs"]
