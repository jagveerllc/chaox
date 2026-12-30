# syntax=docker/dockerfile:1
#
# objstore: creates the bucket of the bundled MinIO, for docker compose and the
# Helm chart ('objstore mb --retry-for 10m s3://chaox').
#
#   docker build -f docker/objstore.Dockerfile -t chaox-objstore .

# The digests come from the shared packages' shared/images.Dockerfile (its tools/repos.py writes them here).

FROM --platform=$BUILDPLATFORM golang:1.27-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS objstore-build
ARG TARGETOS TARGETARCH
WORKDIR /src/shared/go
COPY shared/go/go.mod shared/go/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY shared/go/ ./
ARG VERSION=0.0.0-dev
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/objstore ./cmd/objstore

FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5 AS objstore
COPY --from=objstore-build /out/objstore /objstore
ARG VERSION=0.0.0-dev
ARG REVISION=""
LABEL org.opencontainers.image.title="chaox-objstore" \
      org.opencontainers.image.description="Creates the bucket of the bundled object storage" \
      org.opencontainers.image.source="https://github.com/jagveerllc/chaox" \
      org.opencontainers.image.url="https://github.com/jagveerllc/chaox" \
      org.opencontainers.image.documentation="https://github.com/jagveerllc/chaox/tree/main/shared/go" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
# Numeric, so Kubernetes can verify runAsNonRoot.
USER 65532:65532
ENTRYPOINT ["/objstore"]
