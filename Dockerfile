# axe server image: `axe server` with the dashboard (web/out) embedded.
# Built and published by .github/workflows/release.yml on a `v*` tag; the
# release binary tarball is copied out of this image, so both are one build.

# The root npm workspace: the shared UI package (packages/ui) and the portal.
FROM node:24-bookworm-slim AS web
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/ui/package.json packages/ui/
COPY packages/sealed-form/package.json packages/sealed-form/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY packages/ ./packages/
COPY web/ ./web/
RUN npm -w web run build

FROM rust:1.90-bookworm AS build
ARG CARGO_BUILD_JOBS=1
ENV CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS} CARGO_TERM_COLOR=never
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY telemetry ./telemetry
# The form page's sealed.js (crates/axe-server/form) links to the shared module.
COPY packages/sealed-form ./packages/sealed-form
# Embedded in the binary (`axe skill install`, crates/axe/build.rs).
COPY skills/axe ./skills/axe
COPY --from=web /src/web/out ./web/out
# The commit `axe --version` reports (build.rs); the context has no `.git`.
ARG GIT_COMMIT
# The release a node fetches this build as (build.rs); empty: sha-<commit>.
ARG AXE_ARTIFACT
RUN AXE_GIT_COMMIT="$GIT_COMMIT" AXE_ARTIFACT="$AXE_ARTIFACT" cargo build --release --locked -p axe-os

FROM debian:bookworm-slim
# python3 serves maintenance pods that reuse this image (database copies);
# git packs the doc store (`doc::Store::maintain`).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/axe /usr/local/bin/axe
ARG GIT_COMMIT
RUN test -n "$GIT_COMMIT" && echo "$GIT_COMMIT" > /etc/axe-revision
USER 10000:10000
ENV AXE_DB=/data/axe.db AXE_CONFIG=/data/config.toml
EXPOSE 8790
ENTRYPOINT ["axe"]
CMD ["server", "--listen", "0.0.0.0:8790"]
