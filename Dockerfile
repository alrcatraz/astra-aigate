# ── Common base with runtime deps ──────────────────────────────────────────
# openSUSE Leap 16.0 (2026-08 decision): zypper's mirrorbrain selects the
# fastest mirror automatically and retries — much friendlier to CN networks
# than Debian/Ubuntu apt mirrors (builder apt downloads were ~165 KB/s vs
# registry.opensuse.org pulls at 10 s). Leap is a fixed-release distro (like
# Debian stable): no rolling digest churn. Node is NOT available as an
# official openSUSE image, so we install the nodejs.org official binary
# tarball (glibc build — compatible with tls-client-node's prebuilt .so,
# unlike musl/Alpine).
FROM registry.opensuse.org/opensuse/leap:16.0 AS base
WORKDIR /app

# `zypper update` pulls the security-patched versions of the openSUSE Leap
# base-image packages at build time — clears the subset of container-scan CVEs
# (perl / util-linux / systemd / ncurses / zlib / tar / sqlite / shadow / pam …)
# that already have a fix published in Leap. CVEs without an upstream fix yet
# (local-only TOCTOU, etc.) remain until the distro patches them and the image
# is rebuilt; none are reachable from the proxy's request surface at runtime.
# zypper's mirrorbrain automatically picks the fastest mirror and retries —
# the reason this image moved off Debian (2026-08).
RUN zypper --non-interactive --gpg-auto-import-keys refresh \
  && zypper --non-interactive update -y \
  && zypper --non-interactive install -y --no-recommends \
       ca-certificates libsecret-1-0 libatomic1 findutils curl tar xz \
  && zypper clean -a

# Node.js 26 from the official binary tarball (matches the node:26 lineage of
# the previous Debian base). Pinned to an exact version for reproducibility.
ARG NODE_VERSION=26.7.0
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
    | tar -xJ -C /usr/local --strip-components=1 \
  && node --version \
  && npm --version

# Runtime user for the runner stages (the base image has no node user; the
# Debian node:26 image did). UID/GID 1000 keeps volumes compatible.
RUN useradd -m -u 1000 -U node

# Refresh the globally-installed npm so its *bundled* node_modules (undici, tar)
# ship the patched versions. These are npm's own internals — not application
# dependencies (our app already resolves undici@8.5.0 / tar@7.5.16, both fixed) —
# but the container scanner flags the stale copies under
# /usr/local/lib/node_modules/npm/node_modules. npm is not invoked at runtime in
# the runner stages, so this is hygiene, not an exploitable runtime path.
# PINNED (was npm@latest): the package manager itself is part of the
# declarative-reproducibility contract — an unpinned manager means neither its
# own version nor the environment it lays down is reproducible. 12.2.0 is the
# latest-as-of 2026-10-02 snapshot; bump deliberately (with NPM versions in
# .github/actions/node-dist/action.yml's case block kept out of scope — that
# one tracks the tarball's BUNDLED npm, this refreshes the image's global npm).
ARG NPM_VERSION=12.2.0
RUN npm install -g "npm@${NPM_VERSION}" \
  && npm cache clean --force \
  && npm --version | grep -qx "${NPM_VERSION}"

# ── Builder ────────────────────────────────────────────────────────────────
FROM base AS builder

# Build tools for native module compilation
# (openSUSE: gcc-c++ provides g++; zypper clean -a clears the package cache)
# `--no-refresh` reuses the metadata refreshed by the `base` stage instead of
# re-running `zypper refresh`, whose rpm-preloading walks *every* package in
# repo-oss — a run that intermittently 404s on freshly published rpm versions
# not yet synced to all mirrors (mirrorbrain retries do not help when most
# mirrors lack the file). `base` refreshes once; `builder` inherits that cache.
RUN zypper --non-interactive --gpg-auto-import-keys --no-refresh install -y --no-recommends python3 make gcc-c++ \
  && zypper clean -a

COPY package*.json ./
# Workspace package manifests MUST be present before `npm ci` so npm materializes
# the workspace and installs its *workspace-only* deps (e.g. safe-regex,
# @toon-format/toon — declared in open-sse/package.json, not hoisted to root).
# Without this, `npm ci` skips them and the application build fails with "Module not
# found" (root cause of the v3.8.39 Docker build break). workspaces = ["open-sse"].
COPY open-sse/package.json ./open-sse/package.json
COPY scripts/build/postinstall.mjs ./scripts/build/postinstall.mjs
COPY scripts/build/postinstallSupport.mjs ./scripts/build/postinstallSupport.mjs
COPY scripts/build/native-binary-compat.mjs ./scripts/build/native-binary-compat.mjs
ENV NPM_CONFIG_LEGACY_PEER_DEPS=true
# --ignore-scripts blocks broad dependency install/postinstall hooks, closing
# the supply-chain attack surface where a transitive dep can run arbitrary code
# at install time. better-sqlite3 still needs a native binding for the target
# platform, so rebuild and smoke-test only that known runtime dependency below.
#
# We REQUIRE a committed package-lock.json so resolved dependency versions
# are reproducible.
RUN test -f package-lock.json \
  || (echo "package-lock.json is required for reproducible Docker builds" >&2 && exit 1)
# `npm rebuild <pkg>` re-runs the package's own install script, so under npm 11 +
# `--ignore-scripts` on the parent `npm ci` it depends on npm's script-allowlist
# machinery correctly re-enabling that one package's script. Some self-hosted build
# environments (e.g. Dokploy) hit a broken/incomplete better-sqlite3 native binding
# from that indirection. Invoking `node-gyp rebuild` directly inside the package
# directory bypasses npm's script-running layer entirely and is deterministic
# regardless of npm version or ignore-scripts allowlist behavior.
# node-gyp comes from npm's own bundled copy (deterministic, already in the image)
# instead of `npx --yes`, which would install an arbitrary registry version
# on-demand and run its lifecycle scripts (Sonar docker:S6505).
#
# tls-client-node (chatgpt-web/claude-web/grok-web/lmarena/perplexity-web TLS
# impersonation) hits the same --ignore-scripts wall: its own postinstall.js
# fetches a platform .so/.dylib/.dll from the bogdanfinn/tls-client GitHub
# Releases API and is never invoked when npm ci skips lifecycle scripts. Unlike
# better-sqlite3 above, that script never throws on failure — it only
# `console.warn`s and exits 0 — so a rate-limited or offline build would
# otherwise succeed silently with an empty bin/ and only fail at first request
# in production (TlsClientUnavailableError, #7802). Run it explicitly here so
# a broken/rate-limited fetch fails the BUILD loudly instead of shipping a
# broken image.
# #7802 - the tls-client fallback below reads vendor/, but the full tree only
# arrives at COPY . ./ (after this RUN). Inject vendor/ into the build context
# here so an offline / rate-limited fetch can still install the native binary.
COPY vendor/ ./vendor/

# #7802 - fetch the tls-client native binary through a proxy when the build
# host cannot reach GitHub directly. Node >=22 undici ignores HTTPS_PROXY
# unless NODE_USE_ENV_PROXY=1. Empty ARG = direct connection (previous
# behaviour); vendor/ below still backstops a failed/offline fetch.
ARG BUILD_HTTPS_PROXY=""

RUN --mount=type=cache,id=npm-cache,target=/root/.npm \
  npm ci --no-audit --no-fund --legacy-peer-deps --ignore-scripts \
  && (cd node_modules/better-sqlite3 \
      && node /usr/local/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild) \
  && node -e "require('better-sqlite3')(':memory:').close()" \
  && NODE_USE_ENV_PROXY=1 HTTP_PROXY="$BUILD_HTTPS_PROXY" HTTPS_PROXY="$BUILD_HTTPS_PROXY" node node_modules/tls-client-node/scripts/postinstall.js \
  && (test -n "$(ls -A node_modules/tls-client-node/bin 2>/dev/null)" || (for f in vendor/tls-client-linux-ubuntu-amd64-*.so; do test -f "$f" && install -D -m755 "$f" "node_modules/tls-client-node/bin/$(basename "$f")" && break; done)) \
  && (test -n "$(ls -A node_modules/tls-client-node/bin 2>/dev/null)" \
      || (echo "tls-client-node native binary missing after postinstall — GitHub API fetch likely rate-limited or failed (#7802)" >&2 && exit 1))

# Build with Turbopack (stable in Next 16, the repo default). The v3.8.27-era
# TurbopackInternalError panic ("entered unreachable code: there must be a path to a
# root" in ImportTracer::get_traces) no longer reproduces on Next 16.2.9 — validated
# 2026-07-05 with clean amd64 (12min14s, image smoke-tested: /api/monitoring/health
# 200) and arm64 (qemu, exit 0, zero panic strings) builds. Turbopack cut the bare
# build from 17min to 9min on the same 32-core box. Webpack stays available as the
# escape hatch: `--build-arg`/-e AIGATE_USE_TURBOPACK=0.
# See docs/ops/QUALITY_GATE_PLAYBOOK.md Parte 6.
# This repo forces webpack (AIGATE_USE_TURBOPACK=0 below): Turbopack (Rust)
# bypasses V8 --max-old-space-size and can OOM the builder (#6283). The
# Turbopack comment above is upstream's; do NOT flip this back to 1.
ENV AIGATE_USE_TURBOPACK=0

# Next.js basePath is fixed at build time; pass AIGATE_BASE_PATH here when the
# image should serve under a reverse-proxy subpath without a runtime patch.
ARG AIGATE_BASE_PATH=""
ENV AIGATE_BASE_PATH=$AIGATE_BASE_PATH

# Docker containers cannot run the MITM/Agent-Bridge stack (no host DNS/cert
# access), so keep @/mitm/manager on the graceful stub (#3390). This flag is
# Docker-only: npm/Electron/VPS builds must bundle the REAL manager (#6344).
ENV AIGATE_MITM_STUB=1

# Raise the V8 heap ceiling for the build. The webpack production optimization
# pass needs more than V8's default ceiling (~2 GB) for a codebase this size; a
# memory-constrained Docker build otherwise dies with "FATAL ERROR: ... JavaScript
# heap out of memory" during the builder stage (#4076). Turbopack's compile is
# native (Rust) and less V8-heap-bound, but the prerender/export phase still runs
# on V8, so keep the ceiling. NODE_OPTIONS propagates to the spawned `next build`
# child (build-next-isolated.mjs → resolveNextBuildEnv spreads process.env).
# Build-only; the runtime heap is set separately on the runner stage
# (AIGATE_MEMORY_MB). Override: `--build-arg AIGATE_BUILD_MEMORY_MB=6144`.
ARG AIGATE_BUILD_MEMORY_MB=4096
ENV NODE_OPTIONS="--max-old-space-size=${AIGATE_BUILD_MEMORY_MB}"
# Force webpack — Turbopack (Rust) bypasses V8 --max-old-space-size and can OOM
# the builder (#6283). Webpack respects the V8 ceiling set above.
ENV AIGATE_USE_TURBOPACK=0

COPY . ./
RUN --mount=type=cache,id=next-cache,target=/app/.build/next/cache \
  mkdir -p /app/data && npm run build

# ── Runner base ────────────────────────────────────────────────────────────
FROM base AS runner-base

LABEL org.opencontainers.image.title="astra-aigate" \
  org.opencontainers.image.description="Unified AI proxy — route any LLM through one endpoint" \
  org.opencontainers.image.url="https://github.com/alrcatraz/astra-aigate" \
  org.opencontainers.image.source="https://github.com/alrcatraz/astra-aigate" \
  org.opencontainers.image.licenses="MIT" \
  org.opencontainers.image.version="${BUILD_VERSION}"
ENV NODE_ENV=production
ENV PORT=20128
ENV HOSTNAME=0.0.0.0
# Runtime heap ceiling. 1024MB is enough for normal traffic but can be tight
# for large fusion-combo panels (many models fanned out in parallel, each
# response buffered in full — see open-sse/services/fusion.ts::FUSION_DEFAULTS
# .maxPanel, issue #1905). Override at `docker run` time with
# `-e AIGATE_MEMORY_MB=2048` (or higher) if you raise fusionTuning.maxPanel
# above the default cap.
ENV AIGATE_MEMORY_MB=1024
ENV NODE_OPTIONS="--max-old-space-size=${AIGATE_MEMORY_MB}"

# Data directory inside Docker — must match the volume mount in docker-compose.yml
ENV DATA_DIR=/app/data
RUN mkdir -p /app/data

# `npm run build` (build-next-isolated → assembleStandalone) bundles ALL runtime
# files into .build/next/standalone/ — .next, node_modules, migrations, scripts,
# docs, and the previously hand-COPY'd modules below (@swc/helpers, pino-*, split2,
# migrations). assembleStandalone copies them straight from the builder's
# node_modules, so they are present regardless of NFT/Turbopack trace behaviour.
# The old per-module overrides were therefore pure duplication and were removed
# (build-output-isolation cleanup). See scripts/build/assembleStandalone.mjs
# (EXTRA_MODULE_ENTRIES) for the single source of truth.
COPY --from=builder /app/.build/next/standalone ./
# better-sqlite3 is the one exception still copied explicitly: assembleStandalone
# only syncs its native build/ dir; the JS wrapper (lib/, package.json) is left to
# Next.js tracing. bootstrap-env requires SQLite BEFORE the standalone server
# starts, so guarantee the complete package independent of trace behaviour.
COPY --from=builder /app/node_modules/better-sqlite3 ./node_modules/better-sqlite3
# migrations land at <standalone>/migrations via assembleStandalone; point the runtime at them.
ENV AIGATE_MIGRATIONS_DIR=/app/migrations

# Docker healthcheck script — not traced by Next.js standalone output, so copy
# it explicitly. The HEALTHCHECK CMD references it as `node healthcheck.mjs`.
COPY --from=builder /app/scripts/dev/healthcheck.mjs ./healthcheck.mjs

# Hand /app over to the baked-in `node` non-root user (UID/GID 1000) so the
# runtime process never holds root privileges. The chown happens after all
# COPYs so it covers files originally owned by root in the builder stage.
RUN chown -R node:node /app

EXPOSE 20128

# Drop to non-root before ENTRYPOINT/CMD so every derived stage (runner-cli,
# runner-web) also runs as a non-root user unless they explicitly switch back.
USER node

# Warns if the mounted data volume has wrong ownership
COPY --chmod=755 scripts/check-permissions.sh /tmp/check-permissions.sh
ENTRYPOINT ["/tmp/check-permissions.sh"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "healthcheck.mjs"]

CMD ["node", "dev/run-standalone.mjs"]

# ── Runner Web (web-cookie providers: Gemini Web, Claude Turnstile) ───────────
#
#  Two image flavors:
#    runner-base  →  astra-aigate:VERSION        Lean base (~500 MB). No browsers.
#    runner-web   →  astra-aigate:VERSION-web    +Chromium/Playwright (~800 MB).
#
#  Use runner-web when you need web-cookie providers (gemini-web, claude-web,
#  claude-turnstile). For all other providers runner-base is sufficient.
#
#  Build:
#    docker build --target runner-web -t astra-aigate:web .
#  Compose:
#    build:
#      context: .
#      target: runner-web
FROM runner-base AS runner-web

USER root

# Copy playwright and playwright-core from the builder stage.
# The slim runtime image does not have playwright in node_modules, so npx falls
# back to a registry download — unreliable on CI runners (exits 127 on failure).
# Copying from the builder avoids any network access at image-build time and also
# ensures the same playwright version is available at runtime for web-session providers.
COPY --from=builder /app/node_modules/playwright-core ./node_modules/playwright-core
COPY --from=builder /app/node_modules/playwright ./node_modules/playwright

# Install Playwright browser binaries + OS dependencies under root, then hand
# ownership of the browsers cache to the node user.
# `playwright install --with-deps` is NOT usable here: since ~1.5x Playwright's
# install-deps only knows apt (Debian/Ubuntu) — no zypper branch — so on
# openSUSE it would fail with "apt-get: command not found". The Chromium OS
# deps below are the openSUSE names for playwright's Debian dependency list
# (nativeDeps.ts, chromium block, verified against Leap 16.0 repos).
# PLAYWRIGHT_BROWSERS_PATH overrides the default ~/.cache/ms-playwright so the
# browsers land under /home/node which persists across image layers and is
# accessible to the non-root runtime user.
ENV PLAYWRIGHT_BROWSERS_PATH=/home/node/.cache/ms-playwright
RUN zypper --non-interactive --gpg-auto-import-keys refresh \
  && zypper --non-interactive install -y --no-recommends \
       liberation-fonts libasound2 libatk-bridge-2_0-0 libatk-1_0-0 \
       libatspi0 libcairo2 libcups2 libdbus-1-3 libdrm2 Mesa-libEGL1 libgbm1 \
       libglib-2_0-0 libgtk-3-0 mozilla-nspr mozilla-nss libpango-1_0-0 libX11-6 \
       libX11-xcb1 libxcb1 libXcomposite1 libXdamage1 libXext6 libXfixes3 \
       libXrandr2 libxshmfence1 \
  && zypper clean -a \
  && node node_modules/playwright/cli.js install chromium \
  && chown -R node:node /home/node/.cache

USER node

FROM runner-base AS runner-cli

# Default build target: existing build commands without `--target` keep
# producing the lean image (this stage is otherwise identical to runner-base).
# Pre-bundled agent CLIs (codex, claude-code, droid, openclaw — ~1.3 GB) were
# removed 2026-08 for a lighter image; they were never runtime dependencies,
# only surfaced by the dashboard's cli-code page, whose detection is
# runtime-dynamic (missing CLIs simply report "not installed"). Install your
# own agent CLIs at runtime (docker exec / bind-mount) if the panel is used.

USER node
