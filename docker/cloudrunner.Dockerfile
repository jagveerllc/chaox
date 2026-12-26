# syntax=docker/dockerfile:1
#
# CloudRunner service. Build from the repository root:
#
#   docker build -f docker/cloudrunner.Dockerfile .
#
# Distroless, EXECUTOR=kubernetes: checks and runs are Kubernetes Jobs from the
# runtime image (docker/runtime.Dockerfile, which also builds
# cloudrunner-standalone for docker compose).

# The digests come from the shared packages' shared/images.Dockerfile (its tools/repos.py writes them here).

FROM --platform=$BUILDPLATFORM golang:1.27-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS cloudrunner-build
ARG TARGETOS TARGETARCH
WORKDIR /src/cloudrunner
COPY shared/go/ /src/shared/go/
COPY cloudrunner/go.mod cloudrunner/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY cloudrunner/ ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w" -o /out/cloudrunner ./cmd/cloudrunner

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab AS cloudrunner
COPY --from=cloudrunner-build /out/cloudrunner /cloudrunner
ARG VERSION=0.0.0-dev
ARG REVISION=""
LABEL org.opencontainers.image.title="chaox-cloudrunner" \
      org.opencontainers.image.description="Chaox cloudrunner service (runs checks and simulations as Kubernetes Jobs)" \
      org.opencontainers.image.source="https://github.com/jagveerllc/chaox" \
      org.opencontainers.image.url="https://github.com/jagveerllc/chaox" \
      org.opencontainers.image.documentation="https://github.com/jagveerllc/chaox/tree/main/cloudrunner" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
ENV PORT=8080 \
    VERSION=${VERSION}
# Numeric, so Kubernetes can verify runAsNonRoot.
USER 65532:65532
# 8080: the API (requests signed by the backend). 8081: run workers (task tokens).
EXPOSE 8080 8081
ENTRYPOINT ["/cloudrunner"]
