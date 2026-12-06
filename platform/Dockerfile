# Multi-stage Dockerfile for quality SaaS services (api, worker, indexer, web)
FROM golang:1.26-bookworm AS go-builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY scripts ./scripts
RUN CGO_ENABLED=0 go build -o /out/quality ./cmd/opencodereview

FROM node:22-bookworm-slim AS node-builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
COPY platform/package.json platform/package-lock.json platform/tsconfig.base.json ./platform/
COPY platform/shared/package.json ./platform/shared/
COPY platform/api/package.json ./platform/api/
COPY platform/worker/package.json ./platform/worker/
COPY platform/indexer/package.json ./platform/indexer/
COPY platform/web/package.json ./platform/web/
RUN cd platform && npm ci
COPY platform ./platform
COPY scripts/github-actions/post-review-comments.js ./scripts/github-actions/post-review-comments.js
RUN cd platform && npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=go-builder /out/quality /usr/local/bin/quality
COPY --from=node-builder /app/platform ./platform
COPY --from=node-builder /app/scripts/github-actions/post-review-comments.js ./scripts/github-actions/post-review-comments.js
ENV QUALITY_BINARY_PATH=/usr/local/bin/quality
