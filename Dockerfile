# syntax=docker/dockerfile:1

# ---------- Build stage ----------
# Exakt die Go-Version, gegen die CI testet (go.mod toolchain, setup-go in allen
# Workflows). Das offizielle Image setzt GOTOOLCHAIN=local, ein schwebendes
# "1.27-alpine" baute also mit einem Compiler, gegen den kein Test lief.
# scripts/check-go-version.cjs hält alle Stellen gleich; ein Update ändert sie
# gemeinsam in einem Commit.
FROM golang:1.27.5-alpine3.25@sha256:116c17d8c68fa18fe4d06e6701246279c4640780f2b45d91282fa33b3bc8e3b1 AS build

WORKDIR /src

# Build tools for module resolution.
RUN apk add --no-cache git ca-certificates

# Resolve dependencies first for better layer caching. No `|| true`: a failed
# module download must fail the build, not silently proceed with an incomplete
# graph (finding CONT-02).
COPY go.mod ./
COPY go.sum* ./
RUN go mod download

# Copy the rest of the source. The build uses the committed go.mod/go.sum as-is —
# no `go mod tidy` here: it would mutate dependency resolution at build time and
# make the image non-reproducible. An inconsistent module graph should fail the
# build (and CI) rather than be silently rewritten (finding CONT-02).
COPY . .

# Build a static binary. Version can be injected at build time.
ARG VERSION=dev
RUN CGO_ENABLED=0 GOOS=linux go build \
    -trimpath \
    -ldflags="-s -w -X github.com/preining/parkrr/internal/server.Version=${VERSION}" \
    -o /out/parkrr ./cmd/parkrr

# ---------- Runtime stage ----------
# Alpine (not distroless) so pg_dump/pg_restore are available for the encrypted
# backup feature. The tools match the PostgreSQL 18 server.
# Runs as a dedicated non-root user.
FROM alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc AS runtime

# `apk upgrade` first: `apk add` never lifts an already-satisfied base-image
# package, so libcrypto3/libssl3, busybox etc. would otherwise stay on the
# base tag's (older) -rN even when the repo has a patched build. Upgrading all
# base packages before adding the extras keeps the runtime image patch-fresh.
RUN apk upgrade --no-cache \
    && apk add --no-cache postgresql18-client ca-certificates tzdata \
    && adduser -D -H -u 10001 parkrr \
    # Default backup directory, owned by the app user so a named volume mounted
    # here (docker-compose) inherits writable ownership for the non-root process.
    && mkdir -p /backups && chown parkrr /backups \
    # Parkrr never downloads with busybox wget; without the applet a flaw in it
    # (CVE-2026-124747) has no way in. scripts/check-alpine-fixes.sh keeps it out.
    && rm -f /usr/bin/wget

WORKDIR /app
COPY --from=build /out/parkrr /app/parkrr

# Ties a running container to its source (docker inspect). CI passes the commit
# and overrides both labels with docker/metadata-action; a local build gets the
# commit through PARKRR_VERSION (see .env.example).
ARG VERSION=dev
LABEL org.opencontainers.image.revision="${VERSION}" \
      org.opencontainers.image.version="${VERSION}"

EXPOSE 8080
USER parkrr

# The binary probes itself (no curl needed).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["/app/parkrr", "healthcheck"]

ENTRYPOINT ["/app/parkrr"]
