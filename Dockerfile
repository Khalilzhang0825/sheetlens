# syntax=docker/dockerfile:1.7

# ---------------------------------------------------------------------------
# Stage 1: Build React 19 + Vite + Tailwind Workbench SPA (`web/dist/`)
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS web-builder
WORKDIR /build

COPY package.json package-lock.json ./
COPY web/package.json web/package-lock.json ./web/
RUN npm --prefix web ci

COPY web ./web
RUN npm run web:build

# ---------------------------------------------------------------------------
# Stage 2: Production Single-Container Runtime
#   - Node 22+ TS App-Server serving built `web/dist/`
#   - Python 3.12 (`uv` + `.venv`) deterministic dirty-spreadsheet engine
#   - LibreOffice Calc Headless (`soffice`) for full formula recalculation
#   - `fonts-noto-cjk` + `fontconfig` (`fc-cache -fv`) for accurate CJK metrics
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    SHEETLENS_SESSIONS_DIR=/data/sessions \
    SHEETLENS_ALLOW_PRIVATE_BASE_URL=false \
    UV_PYTHON_INSTALL_DIR=/opt/uv-python \
    UV_LINK_MODE=copy \
    HOME=/tmp

# Install LibreOffice Calc headless, Noto CJK fonts, and fontconfig
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      fontconfig \
      fonts-noto-cjk \
      libreoffice-calc \
    && fc-cache -fv \
    && soffice --version \
    && fc-list :lang=zh | grep -i noto \
    && rm -rf /var/lib/apt/lists/*

# Install `uv` binary for reproducible Python 3.12 virtual environment
COPY --from=ghcr.io/astral-sh/uv:0.6.14 /uv /uvx /usr/local/bin/

WORKDIR /app

# Install Python 3.12 + locked engine dependencies into `/app/.venv`
COPY pyproject.toml uv.lock ./
RUN uv python install 3.12 \
    && uv sync --frozen --no-dev --python 3.12 \
    && chmod -R a+rX /opt/uv-python /app/.venv

# Install Node dependencies (include devDependencies for `tsx` runtime; fail-fast verify binary)
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --include=dev && ./node_modules/.bin/tsx --version && rm -rf /tmp/.npm /tmp/.cache

# Copy application source, built-in Domain Playbooks, Python engine, and built SPA
COPY src ./src
COPY python ./python
COPY playbooks ./playbooks
COPY scripts ./scripts
COPY --from=web-builder /build/web/dist ./web/dist

# Create non-root runtime user and writable session storage directory
# (0777 ensures compatibility both with uid `sheetlens` and arbitrary-UID PaaS runtimes)
RUN groupadd --system sheetlens \
    && useradd --system --gid sheetlens --home-dir /tmp --shell /usr/sbin/nologin sheetlens \
    && mkdir -p /data/sessions /tmp/.config/libreoffice \
    && chown -R sheetlens:sheetlens /data/sessions /tmp/.config \
    && chmod -R 0777 /data/sessions /tmp/.config

USER sheetlens

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-3000}/api/health" | grep -q '"status":"ok"' || exit 1

CMD ["./node_modules/.bin/tsx", "src/web/server.ts"]
