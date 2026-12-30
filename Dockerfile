FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /app
RUN apk add --no-cache python3 make g++ sqlite-dev
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npx tsc -p tsconfig.json

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080
# apk upgrade picks up Alpine security fixes published since the node base
# image was built.
# The proxy keeps uid 100 and gid 101, the ids every released image has used
# and existing /data volumes belong to. busybox 1.38.0-r13 and later give them
# to klogd, a user nothing here runs as, so that one goes first. The build
# fails if anything else holds one of the two ids.
RUN apk upgrade --no-cache \
 && apk add --no-cache sqlite-libs tini \
 && if getent passwd klogd >/dev/null; then deluser klogd; fi \
 && if getent group klogd >/dev/null; then delgroup klogd; fi \
 && addgroup -S -g 101 proxy \
 && adduser -S -D -H -u 100 -G proxy proxy \
 && mkdir -p /data /run/legacy-proxy \
 && chown -R proxy:proxy /data /run/legacy-proxy
COPY package.json package-lock.json ./
# npm/corepack/yarn are dropped once the deps are installed: the runtime
# only needs node, and they carry their own vulnerable bundled deps.
RUN apk add --no-cache --virtual .build python3 make g++ sqlite-dev \
 && npm ci --omit=dev --no-audit --no-fund \
 && apk del .build \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v* /root/.npm
COPY --from=build /app/dist ./dist
COPY web ./web
USER proxy
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
