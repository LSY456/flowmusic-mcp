# syntax=docker/dockerfile:1
# Headless flowmusic-mcp container: Node 22 + FFmpeg (no Chrome/Chromium).
# Designed for official Gemini Interactions API (gemini-api / Lyria 3.5 & 4)
# plus zero-credit local FFmpeg tools (mix, score, beats, beat-cut, library).

# Run npm ci / tsc on the native $BUILDPLATFORM (zero native C++ deps) to avoid
# Node 22 + Alpine QEMU linux/arm64 user-mode deadlocks during multi-arch builds.
FROM --platform=$BUILDPLATFORM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src ./src
RUN npm run build

FROM --platform=$BUILDPLATFORM node:22-alpine AS prod-deps
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-alpine AS runtime
WORKDIR /app

# Install FFmpeg (>= 5.0 with ffprobe) for audio fitting, loudnorm, mix, score, beats & beat-cut
RUN apk add --no-cache ffmpeg

ENV NODE_ENV=production \
    FLOW_MUSIC_ALLOWED_OUTPUT_DIR=/workspace \
    FLOW_MUSIC_ALLOWED_INPUT_DIR=/workspace

COPY package.json package-lock.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY skills ./skills
COPY assets ./assets
COPY plugin.json mcp_config.json server.json LICENSE README.md ./

RUN mkdir -p /workspace /home/node/.flowmusic-mcp \
    && chown -R node:node /app /workspace /home/node/.flowmusic-mcp

USER node
VOLUME ["/workspace", "/home/node/.flowmusic-mcp"]
EXPOSE 3847

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3847/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["node", "dist/cli.js"]
# For non-loopback HTTP MCP, supply -e FLOW_MUSIC_MCP_TOKEN=<secret> (enforced by server).
# Override CMD with ["mcp"] for stdio MCP or ["doctor"] for environment diagnostics.
CMD ["mcp", "--http", "--host", "0.0.0.0", "--port", "3847"]
