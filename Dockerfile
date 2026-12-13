# syntax=docker/dockerfile:1
# One image: the API serves the built web app (viewer, admin, entrance display) from ./public.

FROM node:26.15.0-alpine3.25 AS base
# Bootstrap the package manager only; all project dependencies are installed with pnpm.
RUN npm install --global pnpm@12.29.0 && pnpm --version
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod --filter @roomcast/server

FROM node:26.15.0-alpine3.25
ENV NODE_ENV=production
# npm, npx, corepack and yarn are not used at run time; removing them keeps their CVEs out of the image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY --from=prod-deps /src/node_modules ./node_modules
COPY --from=prod-deps /src/apps/server/node_modules ./apps/server/node_modules
COPY --from=build /src/apps/server/package.json ./apps/server/package.json
COPY --from=build /src/apps/server/dist ./apps/server/dist
COPY --from=build /src/apps/server/migrations ./apps/server/migrations
COPY --from=build /src/apps/web/dist ./apps/server/public
WORKDIR /app/apps/server
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "--enable-source-maps", "dist/index.mjs"]
