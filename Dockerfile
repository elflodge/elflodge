# syntax=docker/dockerfile:1

# Vite+'s Docker guide, "Production: SSR / Node.js server app", for the hub (ADR 0014) and a Runner.
# Base images are pinned by digest for reproducible builds; Dependabot keeps them current.

# --- build stage: the official Vite+ toolchain image ---
FROM ghcr.io/voidzero-dev/vite-plus:1.12.0@sha256:3f8cc3c3c4e1ae9f506a369ac9552774e8bb51c32546f35a5dd2d41f6a49be2a AS build
WORKDIR /app

# Install dependencies first so this layer is cached across source changes. The manifest of each
# workspace package the images need is copied first, as pnpm's `fetch` docs describe, since the
# install resolves those packages from them. No lifecycle script runs: no build here needs one, and
# the root's `prepare` sets up Git hooks (`vp config`).
COPY --chown=vp:vp package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=vp:vp apps/dashboard/package.json apps/dashboard/
COPY --chown=vp:vp apps/hub/package.json apps/hub/
COPY --chown=vp:vp apps/runner/package.json apps/runner/
COPY --chown=vp:vp packages/cli/package.json packages/cli/
COPY --chown=vp:vp packages/contract/package.json packages/contract/
COPY --chown=vp:vp packages/pi-durable-extension-adapter/package.json packages/pi-durable-extension-adapter/
# pnpm applies the workspace's patches as it installs.
COPY --chown=vp:vp patches/ patches/
RUN vp install --frozen-lockfile --ignore-scripts
COPY --chown=vp:vp . .

# --- the hub's build, in a stage of its own as the Runner's is, so building one image skips the
# other's build (Docker's multi-stage builds). It builds the dashboard first, whose files it copies
# beside the hub, with the notices of the packages its browser bundle carries, copies the third-party
# files the hub loads into `dist/node_modules`, in place of a production-dependencies stage, and
# writes the notices of every package the hub ships. Vite Task's cache is off, as Docker caches the
# layers ---
FROM build AS hub-build
RUN vp run --no-cache hub#build && vp run hub#notices && mkdir /tmp/data

# --- the hub's runtime: distroless's Node image, which brings the libraries Node needs, libatomic1
# among them. The hub runs distroless's Node, which Dependabot keeps current, rather than the
# workspace's exact one ---
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661 AS hub
WORKDIR /app
ENV NODE_ENV=production

COPY --from=hub-build /app/apps/hub/dist/main.mjs /app/apps/hub/dist/THIRD_PARTY_NOTICES.txt ./dist/
COPY --from=hub-build /app/apps/hub/dist/node_modules ./node_modules
# The dashboard's files, which the hub's build copies beside it and the hub serves (ADR 0043).
COPY --from=hub-build /app/apps/hub/dist/dashboard ./dist/dashboard
# Applied as the hub starts (ADR 0015); the manifest makes Node load them as modules.
COPY --from=hub-build /app/apps/hub/migrations ./migrations
COPY --from=hub-build /app/apps/hub/package.json ./
COPY --from=hub-build /app/apps/hub/scripts/healthcheck.ts ./healthcheck.ts
COPY --from=hub-build /app/LICENSE ./LICENSE
# For files, where `FILE_STORE` is `/data`: a new volume mounted here takes the folder's owner, the user
# the hub runs as. The image sets no `FILE_STORE`, as files in a container without a volume are lost
# with it.
COPY --from=hub-build --chown=nonroot:nonroot /tmp/data /data

EXPOSE 8787
# Healthy once the hub answers its health route, after migrating and setting up. For its first
# minute, until it first answers, Docker checks each second and counts no failure; after that, every
# 30 seconds. The image probes the hub on IPv4 loopback.
HEALTHCHECK --start-period=60s --start-interval=1s \
  CMD ["/nodejs/bin/node", "healthcheck.ts"]
CMD ["dist/main.mjs"]

# --- the Runner's build, its notices and its deployment: `pnpm deploy`, pnpm's way to build an image
# of one workspace package, copies the Runner's files (`files` in its manifest) with a fresh
# production install of its dependencies, whole, as the Runner loads some of their files by path,
# pi-env's daemon and sandbox-runtime's seccomp helpers among them. Vite+ runs it through a script
# (voidzero-dev/vite-plus#1038). The build is transitive, so the extension adapter, whose build the
# Runner loads and the deployment copies, is built first. Then the exact Node the Runner runs on, as
# the guide exports it, with its licence, and the npm of the same Node distribution, with which the
# Runner installs its extensions as it starts ---
FROM build AS runner-build
RUN vp run -t runner#build && vp run runner#notices \
  && vp run runner#pnpm-deploy /tmp/runner \
  && node="$(vp env which node | head -1)" \
  && cp "$node" /tmp/node && cp "$(dirname "$node")/../LICENSE" /tmp/node-LICENSE \
  && cp -R "$(dirname "$node")/../lib/node_modules/npm" /tmp/npm

# --- the Runner's runtime: Debian's current stable, slim, as the hub's distroless base is, with the
# programs each job's sandbox needs (ADR 0027), poppler-utils for jobs that read PDFs, with the
# encoding data libpoppler recommends for CJK and Cyrillic text (poppler-data), curl, through which
# pi-web-access sends its requests to jobs' proxy (ADR 0041), with the CA certificates curl
# recommends, and libatomic1,
# which Node's official Linux builds link from Node 25 on (nodejs/node#60790,
# voidzero-dev/vite-plus#3219). It runs as a named user with a home and the data directory, as
# Node's official image runs as its `node` user, uid 1000; `nobody` has neither. The container needs
# `--security-opt seccomp=unconfined --security-opt systempaths=unconfined`, and
# `apparmor=unconfined` where the host has AppArmor, as BuildKit's rootless image does; on Ubuntu,
# the profile in /app/apparmor instead (ADR 0027) ---
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS runner
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap socat ripgrep poppler-utils poppler-data curl ca-certificates libatomic1 \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --uid 1000 --create-home runner \
  && install -d -o runner -g runner /data
COPY --from=runner-build /tmp/node /usr/local/bin/node
COPY --from=runner-build /tmp/node-LICENSE /usr/local/share/doc/node/LICENSE
# Where Node's own distribution keeps npm, and its command, as there.
COPY --from=runner-build /tmp/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
COPY --from=runner-build /tmp/runner /app
COPY --from=runner-build /app/LICENSE /app/LICENSE
# The extensions the image ships, which Compose and `elflodge stack` name (ADR 0039), copied as they
# are: a package's files would leave out their lockfile and `.npmrc`, as npm never packs them.
COPY --from=runner-build /app/apps/runner/extensions /app/extensions
# npm installs the Runner's extensions; its notice of a newer npm is for the image's maintainers.
ENV NODE_ENV=production RUNNER_DATA_DIR=/data NPM_CONFIG_UPDATE_NOTIFIER=false
USER runner
WORKDIR /app
# Healthy once the Runner has finished starting: its sandbox checked, registered, and synced with
# the hub. `--healthcheck` opens a listener on the container's 127.0.0.1:8790 at that
# point, owned by the process, so a restarted Runner is unhealthy until it starts again. Docker checks
# each second for the first minute, as for the hub, with Node connecting, as the hub's image does.
HEALTHCHECK --timeout=2s --start-period=60s --start-interval=1s \
  CMD ["node", "-e", "require('node:net').connect(8790, '127.0.0.1').on('connect', function () { this.end(); }).on('error', () => process.exit(1))"]
CMD ["node", "dist/main.mjs", "--healthcheck"]
