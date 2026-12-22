# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# Base images are pinned by digest (multi-arch indexes). To update one:
#   docker buildx imagetools inspect <image:tag>

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /repo
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# Pin pnpm to the version in package.json's "packageManager".
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN corepack enable && corepack install
COPY packages/api/package.json packages/api/
COPY packages/mcp/package.json packages/mcp/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store
COPY tsconfig.base.json ./
COPY packages packages
RUN pnpm -r build
# Self-contained, production-only trees: package.json + dist + node_modules (pnpm 10 needs inject-workspace-packages
# or --legacy for `deploy`; there are no workspace deps here, so --legacy is the plain behaviour).
RUN pnpm --filter @stcp-mcp/api deploy --legacy --prod /out/api \
 && pnpm --filter @stcp-mcp/mcp deploy --legacy --prod /out/mcp \
 && mkdir /out/data

FROM gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e AS api
LABEL org.opencontainers.image.title="stcp-mcp-api" \
      org.opencontainers.image.description="REST API over the STCP GTFS timetable (backend of stcp-mcp)" \
      org.opencontainers.image.source="https://github.com/randrade23/stcp-mcp" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
COPY --from=build --chown=nonroot:nonroot /out/api/package.json ./
COPY --from=build --chown=nonroot:nonroot /out/api/node_modules ./node_modules
COPY --from=build --chown=nonroot:nonroot /out/api/dist ./dist
# Empty, for STCP_DATA_DIR: a named volume mounted here starts with this ownership, so nonroot can write to it. The
# feeds saved there have no stated licence: they stay in the volume, never in an image.
COPY --from=build --chown=nonroot:nonroot /out/data /data
# The dataset is tiny (about 64k stop_times: some 4.4 MB of heap per loaded feed), so a 256 MiB container is plenty (see
# "Memory" in the README); the heap is kept well below that to leave room for buffers and the runtime.
# Override with NODE_OPTIONS for a different limit.
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8790 NODE_OPTIONS=--max-old-space-size=160
EXPOSE 8790
CMD ["dist/server.js"]

FROM gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e AS server
LABEL org.opencontainers.image.title="stcp-mcp-server" \
      org.opencontainers.image.description="MCP server (Streamable HTTP) for STCP; needs STCP_API_URL" \
      org.opencontainers.image.source="https://github.com/randrade23/stcp-mcp" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
COPY --from=build --chown=nonroot:nonroot /out/mcp/package.json ./
COPY --from=build --chown=nonroot:nonroot /out/mcp/node_modules ./node_modules
COPY --from=build --chown=nonroot:nonroot /out/mcp/dist ./dist
# For a 128 to 192 MiB container.
ENV NODE_ENV=production MCP_TRANSPORT=http MCP_HTTP_HOST=0.0.0.0 MCP_HTTP_PORT=8795 MCP_READONLY=1 NODE_OPTIONS=--max-old-space-size=80
EXPOSE 8795
CMD ["dist/index.js"]
