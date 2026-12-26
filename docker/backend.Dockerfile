# syntax=docker/dockerfile:1
#
# Chaox backend: the ASP.NET Core API.
#
#   docker build -f docker/backend.Dockerfile -t chaox-backend .
#
# Build from the repository root. The container listens on 8080.

# The digests come from the shared packages' shared/images.Dockerfile (its tools/repos.py writes them here).

# Use the same locked portable framework-dependent build for every runtime image.
# The target runtime selects the appropriate native assets.
FROM --platform=$BUILDPLATFORM mcr.microsoft.com/dotnet/sdk:10.0@sha256:75e4e163eab3277548a21815b44d3ac4aef3ecfd86150ab7543ba9074555dc2e AS build
# The repository's layout under /src: the projects embed files from outside
# backend/ by relative path (../../shared, ../../runtime).
WORKDIR /src/backend

# Restore in its own layer, so it is reused until a project file changes.
COPY backend/NuGet.Config ./
COPY backend/vendor/ vendor/
COPY backend/Chaox.Domain/*.csproj backend/Chaox.Domain/packages.lock.json Chaox.Domain/
COPY backend/Chaox.Application/*.csproj backend/Chaox.Application/packages.lock.json Chaox.Application/
COPY backend/Chaox.Infrastructure/*.csproj backend/Chaox.Infrastructure/packages.lock.json Chaox.Infrastructure/
COPY backend/Chaox.Api/*.csproj backend/Chaox.Api/packages.lock.json Chaox.Api/
RUN dotnet restore Chaox.Api/Chaox.Api.csproj --locked-mode

# What Chaox.Application embeds for agents (CONTRACTS C12, C13): the MCP tool
# contract, the runtime's guide, examples and version. Only these files, so
# other changes under runtime/ and shared/ don't invalidate the build layer.
COPY shared/mcp/tools.json /src/shared/mcp/
COPY runtime/src/chaox/guide.md runtime/src/chaox/_version.py /src/runtime/src/chaox/
COPY runtime/examples/*.py /src/runtime/examples/
COPY runtime/examples/data/ /src/runtime/examples/data/
COPY backend/Chaox.Domain/ Chaox.Domain/
COPY backend/Chaox.Application/ Chaox.Application/
COPY backend/Chaox.Infrastructure/ Chaox.Infrastructure/
COPY backend/Chaox.Api/ Chaox.Api/
# Declared here, not earlier: every RUN after an ARG depends on its value, so
# a new version would otherwise invalidate the cached restore.
ARG VERSION=0.0.0-dev
RUN dotnet publish Chaox.Api/Chaox.Api.csproj \
      --configuration Release \
      --self-contained false \
      --no-restore \
      --output /app \
      -p:UseAppHost=false \
      -p:Version="$VERSION" \
      -p:InformationalVersion="$VERSION" \
      -p:IncludeSourceRevisionInInformationalVersion=false


FROM mcr.microsoft.com/dotnet/aspnet:10.0@sha256:48d998547a4ababd526e52f9d11420393ca8671648025978813ec7f46feae8b4 AS runtime

ARG VERSION=0.0.0-dev
ARG REVISION=""
LABEL org.opencontainers.image.title="chaox-backend" \
      org.opencontainers.image.description="Chaox API" \
      org.opencontainers.image.source="https://github.com/jagveerllc/chaox" \
      org.opencontainers.image.url="https://github.com/jagveerllc/chaox" \
      org.opencontainers.image.documentation="https://github.com/jagveerllc/chaox/tree/main/docs" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

WORKDIR /app
COPY --from=build --link /app ./

# ASPNETCORE_HTTP_PORTS=8080 comes from the base image. Optional settings are
# read from /app/config/appsettings.extra.json (the Helm chart mounts it).

# Non-root user provided by the base image (uid 1654).
USER $APP_UID
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s --retries=3 \
  CMD ["dotnet", "Chaox.Api.dll", "--healthcheck"]

ENTRYPOINT ["dotnet", "Chaox.Api.dll"]
