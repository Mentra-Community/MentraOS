# syntax=docker/dockerfile:1
#
# The Recorder backend's image (backend/). Build context: the monorepo root
# (porter.*.yaml: context ../../..), trimmed by its .dockerignore. The backend
# is its own Bun project linking @mentra/auth from source, laid out as in
# MentraOS, where this miniapp lives in miniapps/recorder.

FROM oven/bun:1.3.14 AS install
WORKDIR /repo/public/mentraos
COPY public/mentraos/cloud-v2/tsconfig.base.json cloud-v2/tsconfig.base.json
COPY public/mentraos/cloud-v2/packages/auth cloud-v2/packages/auth
WORKDIR /repo/public/mentraos/miniapps/recorder/backend
COPY miniapps/public/recorder/backend/package.json miniapps/public/recorder/backend/bun.lock ./
# postinstall builds @mentra/auth's dist/.
RUN bun install --frozen-lockfile

FROM oven/bun:1.3.14-slim AS runtime
WORKDIR /repo/public/mentraos/miniapps/recorder/backend
ENV NODE_ENV=production
ENV PORT=80
COPY --from=install /repo /repo
COPY miniapps/public/recorder/backend/tsconfig.json ./
COPY miniapps/public/recorder/backend/src ./src
EXPOSE 80
CMD ["bun", "src/index.ts"]
