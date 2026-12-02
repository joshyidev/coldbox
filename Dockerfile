# syntax=docker/dockerfile:1

# Build stage: compile the shared types, build the React frontend into static
# files, and compile the TypeScript server.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY tsconfig.base.json ./
COPY shared shared
COPY server server
COPY web web
RUN npm run build

# Runtime stage: Node.js runs the server, which serves the API and the built
# frontend. Only the server's production dependencies are installed.
FROM node:24-alpine
ENV NODE_ENV=production
RUN apk add --no-cache iptables ip6tables su-exec
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev --workspace=@coldbox/server && npm cache clean --force
COPY --from=build /app/shared/dist shared/dist
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/web/dist web/dist
# A new named volume copies this directory's ownership, so the app can write
# to /data without running as root.
RUN mkdir /data && chown node:node /data
# The entrypoint starts as root to block outbound traffic, then runs the
# server as the `node` user.
COPY --chmod=755 entrypoint.sh /usr/local/bin/coldbox-entrypoint
EXPOSE 8443
ENTRYPOINT ["coldbox-entrypoint"]
CMD ["node", "server/dist/index.js"]
