# syntax=docker/dockerfile:1
#
# Chaox frontend: the Angular SPA and the player page (/player/, built from
# sandbox/ with Pyodide and the supported packages), served by unprivileged
# nginx on port 8080.
#
#   docker build -f docker/frontend.Dockerfile -t chaox-frontend .
#
# Build from the repository root. Building the player page downloads the
# pinned Pyodide release and wheels (sandbox/runtime-lock.json checks every
# file); the image needs no network at run time. The SPA has no build-time
# configuration; it reads GET /api/config at startup. Runtime settings
# (environment variables):
#
#   API_UPSTREAM     Backend base URL (scheme://host:port). When set, nginx
#                    proxies /api/ and /health/ to it. Leave empty when an
#                    Ingress or HTTPRoute routes /api to the backend.
#   PAGE_HEAD_UPSTREAM  Where the heads of public pages, robots.txt and the
#                    sitemap come from. Empty uses API_UPSTREAM.
#   PLAYER_ORIGIN    The player page's own origin (App:PlayerOrigin). When
#                    set, that host serves only /player/ and /health, and
#                    other hosts answer 404 for /player/. Empty serves the
#                    player page at /player/ on every host.
#   CSP_CONNECT_SRC  Extra sources for the Content-Security-Policy, separated
#   CSP_FRAME_SRC    by spaces, such as the OIDC provider's origin in
#   CSP_SCRIPT_SRC   CSP_CONNECT_SRC. The player page has its own,
#                    sandboxing policy (docker/nginx/snippets).
#   CSP_EMBED_FRAME_ANCESTORS
#                    Who may frame the embed page (/embed/{id}, public
#                    simulations): * (default) any site, a list of sources
#                    those sites, 'self' (or empty) only the app. Every other
#                    page has frame-ancestors 'self'.

# The digests come from the shared packages' shared/images.Dockerfile (its tools/repos.py writes them here).

# The SPA build output is platform independent, so build it natively. Its
# Export menu bundles @chaox/player (file:../../player), built here first.
FROM --platform=$BUILDPLATFORM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS build
WORKDIR /src

COPY player/package.json player/package-lock.json player/
RUN --mount=type=cache,target=/root/.npm \
    cd player && npm ci --ignore-scripts --no-audit --no-fund
COPY spa/chaox/package.json spa/chaox/package-lock.json spa/chaox/
# The npmrc secret is the login for the private registry of the shared packages (cloudbuild/packages.py).
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=secret,id=npmrc,target=/root/.npmrc \
    cd spa/chaox && npm ci --ignore-scripts --no-audit --no-fund

COPY player/ player/
RUN cd player && npm run build
COPY spa/chaox/ spa/chaox/
RUN cd spa/chaox && npm run build -- --configuration=production


# The player page (sandbox/): @chaox/player (player/) bundled with the page,
# the chaox package (runtime/) as a wheel, and the vendored Pyodide runtime.
# Platform independent too.
FROM --platform=$BUILDPLATFORM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS player-page
WORKDIR /src

COPY player/package.json player/package-lock.json player/
RUN --mount=type=cache,target=/root/.npm \
    cd player && npm ci --ignore-scripts --no-audit --no-fund
COPY sandbox/package.json sandbox/package-lock.json sandbox/
RUN --mount=type=cache,target=/root/.npm \
    cd sandbox && npm ci --ignore-scripts --no-audit --no-fund

# Pyodide and the wheels (about 37 MB), cached until the lock changes.
COPY runtime/packages.json runtime/
COPY sandbox/runtime-lock.json sandbox/
COPY sandbox/scripts/vendor-runtime.mjs sandbox/scripts/
RUN cd sandbox && node scripts/vendor-runtime.mjs

COPY player/ player/
RUN cd player && npm run build
COPY runtime/ runtime/
COPY sandbox/ sandbox/
RUN cd sandbox && node scripts/build.mjs


FROM nginxinc/nginx-unprivileged:1.31.7-alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e AS runtime
# The base image can be weeks old: Alpine's fixes since then are installed here.
USER root
RUN apk upgrade --no-cache
USER 101

# The stock server block is replaced by templates/default.conf.template, which
# the image entrypoint renders into /etc/nginx/conf.d/ at startup.
RUN rm -f /etc/nginx/conf.d/default.conf

ARG VERSION=0.0.0-dev
ARG REVISION=""
LABEL org.opencontainers.image.title="chaox-frontend" \
      org.opencontainers.image.description="Chaox web app (Angular SPA and the player page, served by nginx)" \
      org.opencontainers.image.source="https://github.com/jagveerllc/chaox" \
      org.opencontainers.image.url="https://github.com/jagveerllc/chaox" \
      org.opencontainers.image.documentation="https://github.com/jagveerllc/chaox/tree/main/docs" \
      org.opencontainers.image.licenses="AGPL-3.0-only AND Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

COPY --link docker/nginx/templates/ /etc/nginx/templates/
COPY --link docker/nginx/snippets/ /etc/nginx/snippets/
COPY --link --chmod=0755 docker/nginx/entrypoint/ /docker-entrypoint.d/
COPY --link --from=build /src/spa/chaox/dist/chaox/browser/ /usr/share/nginx/html/
# The licenses of the web app's npm dependencies (NOTICE), which Angular writes next to browser/.
COPY --link --from=build /src/spa/chaox/dist/chaox/3rdpartylicenses.txt /usr/share/nginx/html/
COPY --link --from=player-page /src/sandbox/dist/ /usr/share/nginx/player/

# Defaults keep envsubst from leaving literal ${...} in the config when a
# variable is unset. The filter limits substitution to these variables, so
# nginx's own $variables are never touched. NGINX_LOCAL_RESOLVERS is exported
# by the entrypoint from /etc/resolv.conf for the proxies' resolver.
ENV API_UPSTREAM="" \
    PAGE_HEAD_UPSTREAM="" \
    CSP_CONNECT_SRC="" \
    CSP_FRAME_SRC="" \
    CSP_SCRIPT_SRC="" \
    CSP_EMBED_FRAME_ANCESTORS="*" \
    PLAYER_ORIGIN="" \
    NGINX_ENTRYPOINT_LOCAL_RESOLVERS="1" \
    NGINX_ENVSUBST_FILTER="^(API_UPSTREAM|PAGE_HEAD_UPSTREAM|CSP_[A-Z_]+|PLAYER_ORIGIN|NGINX_LOCAL_RESOLVERS)$"

# The base image already runs as the unprivileged nginx user (uid 101).
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/health"]
