# Kevbot production image for the always-on MacBook Pro running Ubuntu.
#
# Two stages so the runtime image carries no TypeScript toolchain: the build
# stage compiles, the runtime stage installs production deps only.
FROM node:22-alpine AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Re-resolve to production-only deps for the runtime stage.
RUN npm ci --omit=dev

FROM node:22-alpine AS runtime

# The commit this image was built from, stamped in by deploy/setup-vm.sh
# (`--build-arg KEVBOT_COMMIT=$(git rev-parse --short HEAD)`). /status reads it
# so "which build is running?" is answerable from Discord instead of by SSHing
# to the host, where the checked-out ref can differ from the built image if the
# service was never restarted. Unset for local and CI builds, which show
# "unknown"; an ARG is used rather than a COPY so the build context still does
# not need .git (see .dockerignore).
ARG KEVBOT_COMMIT=unknown
ENV KEVBOT_COMMIT=${KEVBOT_COMMIT}

# dumb-init reaps zombies and, critically, forwards SIGTERM to node so
# systemd's stop/restart shuts the gateway down cleanly instead of killing it.
RUN apk add --no-cache dumb-init

WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
# counter.json is the only tracked file in data/; the whitelist and blacklist
# are gitignored on purpose and arrive via the /app/data volume mount. Copy the
# one file we need rather than the whole dir, so the build cannot break if data/
# is ever empty in the clone context.
COPY data/counter.json ./data/counter.json

# The counter SQLite database (data/kevbot.db, holding both the death counters
# and the Oopsie counter) is created at runtime by the unprivileged `node` user.
# COPY above leaves /app/data owned by root, so make it writable even when
# /app/data is NOT a volume (local docker run, CI). In production the bind mount
# overrides this with the host dir that systemd chowns to 1000:1000.
RUN chown node:node /app/data

# Run unprivileged. The node image already provides this user.
USER node

# data/ is a volume so the counter, whitelist, and blacklist survive a
# container rebuild.
VOLUME ["/app/data"]
VOLUME ["/app/logs"]

CMD ["dumb-init", "node", "dist/index.js"]
