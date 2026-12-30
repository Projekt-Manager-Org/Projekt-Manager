# Stage 1: Build
FROM node:24.24.0-alpine@sha256:315dfd2667ee8871f17e3ff68ceb3712a85c42f50356853103d1d341e7b5fb70 AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# Build-time commit SHA, forwarded into `npm run build` so vite's
# `define` can bake it into the client bundle for the footer version
# chip. CI passes `--build-arg GIT_SHA=<sha>`; local `docker build`
# without the arg falls through to vite's git rev-parse, and if that
# also fails (no .git in the build context) vite emits an empty string
# and the chip stays hidden. The server reads it at run time (below).
ARG GIT_SHA=""
ENV GIT_SHA=$GIT_SHA

RUN npm run build
RUN npm prune --omit=dev

# Stage 2: Production
# Named so the build can exempt it from the layer cache (`no-cache-filters`
# in .github/actions/build-scan-smoke) — the `apk upgrade` below is only
# worth anything if it actually re-resolves.
FROM node:24.24.0-alpine@sha256:315dfd2667ee8871f17e3ff68ceb3712a85c42f50356853103d1d341e7b5fb70 AS runtime

WORKDIR /app

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/LICENSE ./LICENSE
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# Copy migration SQL files (read at runtime by Drizzle migrator)
COPY --from=build /app/src/server/db/migrations ./dist/server/db/migrations

# Copy EN 16931 XSD bundle (read at issuance time by InvoiceRenderer
# for per-render schema validation — defense-in-depth against builder
# regressions; see ARCHITECTURE.md § Invoices Module). After esbuild
# bundling, the validator code is inlined into start.js; its
# `import.meta.url` resolves to `dist/server/start.js`, so the
# computed `path.resolve(__dirname, './xsd/...')` lands at
# `dist/server/xsd/` — that's why the COPY destination flattens the
# source tree's `services/invoice/` segment (same pattern as the
# migrations COPY above).
COPY --from=build /app/src/server/services/invoice/xsd ./dist/server/xsd

# Invoice fonts, read at boot; the path is flattened like the XSD bundle's.
COPY --from=build /app/src/server/services/invoice/fonts ./dist/server/fonts

# `age` binary — required by KeyEnvelopeService at every download-url /
# bulk-fetch unwrap (ADR-0024). The boot probe reads age-keygen at
# startup; both must be on PATH before the process forks them.
# `findmnt` is used by load-binary-key.sh's tmpfs-invariant check;
# without it the script falls back to /proc/mounts parsing.
# `bash` is required by load-binary-key.sh's shebang. Alpine's BusyBox
# `ash` lacks the bash-isms the script relies on (`[[ ]]`, `$'\004'`,
# `read -d`, `set -o pipefail`); rather than rewrite to POSIX and lose
# byte-for-byte parity with load-backup-key.sh, install bash like the
# backup image does (Dockerfile.backup).
# `apk upgrade` before the add: the pinned base digest is whatever Docker
# Hub last built, so it lags Alpine's security repo by however long it
# takes upstream to rebuild the tag. That lag is not hypothetical — a
# pinned digest once shipped openssl 3.5.7-r0 while its Alpine branch
# had the patched 3.5.8-r0 (CVE-2026-14456, HIGH), failing the Trivy
# gate on every PR until upstream rebuilt. Upgrading at build time takes
# the fix from the branch the base image already pins, so a base-image
# CVE stops blocking merges without a .trivyignore.yaml waiver.
#
# Scope is bounded by that pinned branch, not the internet: typically a
# handful of packages. The tradeoff is that two builds of the same
# commit can differ if Alpine publishes in between — accepted, because a
# stale-but-identical image with a known-fixed HIGH is the worse of the
# two failure modes
# (ADR-0027 §Decision.2, refuse-or-block-never-downgrade).
#
# `age` also ships `age-inspect`, which nothing here runs: removed, so its
# Go stdlib stops being scan surface (GO-2026-7038; the only `age` binary
# linking encoding/json). No `-f`: if a package update drops or moves it,
# the build fails and this line goes.
RUN apk upgrade --no-cache \
 && apk add --no-cache age findmnt bash \
 && rm /usr/bin/age-inspect

# Remove npm + npx from the production image. The runtime invokes only
# `node dist/server/start.js` — npm is build-time tooling that, once
# baked into the production layer, becomes recurring CVE surface (e.g.
# CVE-2026-33671 in bundled picomatch). The node binary works without
# npm; nothing in the production code path shells out to `npm`/`npx`.
# Removing them shrinks the image and eliminates this CVE class
# permanently. Aligns with ADR-0027 §Decision.2 + the project's
# refuse-or-block-never-downgrade principle.
#
# Post-rm assertion (`! command -v`) catches regressions where a future
# base-image bump reintroduces npm through a different path (e.g. an
# alpine variant that puts npm under /usr/bin); the build fails loudly
# instead of silently re-surfacing the CVE class. Same RUN to keep the
# invariant atomic with the removal.
RUN rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/bin/npm \
           /usr/local/bin/npx \
 && ! command -v npm \
 && ! command -v npx

# Operator helper: load the binary `age` private identity into tmpfs
# (ADR-0024 §Operator workflow). Mirrors how Dockerfile.backup installs
# load-backup-key — script lives in repo as *.sh, container path drops
# the suffix so the runbook command stays short.
COPY scripts/binary-key/load-binary-key.sh /usr/local/bin/load-binary-key
RUN chmod +x /usr/local/bin/load-binary-key

# Pinned UID/GID 1001 so the `app` user has a stable, deterministic id
# across image rebuilds. The compose `app` service tmpfs at
# /run/binary-key matches `uid=1001,gid=1001` so the boot probe
# (running as `app`) can read the operator-loaded identity, and
# `load-binary-key` (also running as `app` via `docker exec`) can write
# it. UID 1000 is taken by the upstream node:alpine `node` user; 1001
# leaves room for that without a collision.
RUN addgroup -g 1001 -S app && adduser -u 1001 -S app -G app \
 && chown -R app:app /app

# Pre-create the takeout staging mountpoint owned by the app user so
# Docker initialises the named volume (takeout-staging in
# docker-compose.yml) with app:app ownership and mode 0700.  Docker only
# copies the image directory's ownership/perms into an EMPTY named volume
# on first creation; an already-populated volume keeps its existing state.
# Without this, the fresh volume is root:root and the app (running as uid
# 1001) cannot write to it.
RUN mkdir -p /var/lib/projekt-manager/takeout \
 && chown app:app /var/lib/projekt-manager/takeout \
 && chmod 0700 /var/lib/projekt-manager/takeout

USER app

# For the export's manifest (data-model.md §5.8). Last, so a new commit does
# not rebuild the layers above.
ARG GIT_SHA=""
ENV GIT_SHA=$GIT_SHA

EXPOSE 3000

CMD ["node", "dist/server/start.js"]
