# ============================================================
# Lupos — Dockerfile (multi-stage)
# ============================================================
# Discord bot with voice support, Playwright browser automation,
# and an Express health API. Uses boot.ts to fetch secrets from
# Vault at startup.
# ============================================================

# ── Stage 1: Install ALL dependencies (incl. devDeps for tsc) ─
FROM node:26-slim AS deps

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ git openssh-client \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN npm install -g pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN --mount=type=ssh \
    --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

# ── Stage 2: Compile TypeScript ───────────────────────────────
FROM deps AS build
COPY . .
RUN pnpm run typecheck

# ── Stage 3: Production dependencies only ─────────────────────
FROM node:26-slim AS prod-deps

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ git openssh-client \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN npm install -g pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN --mount=type=ssh \
    --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod

# ── Stage 4: Runtime ──────────────────────────────────────────
FROM node:26-slim

# Chromium (Playwright), FFmpeg (voice/audio), wget (healthcheck). The Noto
# fonts draw what members write in other scripts in the word cloud.
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    ffmpeg \
    fonts-liberation \
    fonts-noto-core \
    fonts-noto-cjk \
    ca-certificates \
    wget \
    && rm -rf /var/lib/apt/lists/*

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
ENV TZ=America/Los_Angeles

WORKDIR /app

# Non-root user for security. Every COPY below hands its files over as it
# writes them: a chown -R afterwards would store all of /app a second time.
RUN groupadd --system --gid 1001 lupos && \
    useradd --system --uid 1001 --gid lupos lupos && \
    chown lupos:lupos /app

# Copy production-only node_modules (no devDeps)
COPY --chown=lupos:lupos --from=prod-deps /app/node_modules ./node_modules

# Copy TypeScript source (run directly via Node 26 type stripping)
COPY --chown=lupos:lupos --from=build /app/src ./src

# Copy package.json (needed for "imports" and "type": "module")
COPY --chown=lupos:lupos package.json ./

# Copy static assets needed at runtime
COPY --chown=lupos:lupos images ./images
COPY --chown=lupos:lupos voices ./voices

USER lupos

EXPOSE 1337

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget --no-verbose --tries=1 -O /dev/null http://127.0.0.1:1337/health || exit 1

CMD ["node", "src/boot.ts"]
