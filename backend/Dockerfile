# syntax=docker/dockerfile:1.7
#
# One image recipe for every Rust service. Pick the binary with --build-arg BIN=...
#   docker build --build-arg BIN=crm-api -t gdm/crm-api backend

ARG RUST_VERSION=1.99

# ---- build -------------------------------------------------------------------
FROM rust:${RUST_VERSION}-bookworm AS builder
ARG BIN
# Parallel compile jobs; `default` = one per core (cargo reads this variable itself, and refuses an empty one). infra/scripts/build-images.sh sets it so a
# build leaves the machine usable.
ARG CARGO_BUILD_JOBS=default
WORKDIR /src
COPY . .
RUN test -n "$BIN" || (echo "pass --build-arg BIN=<binary>" && exit 1)
# sharing=locked: two image builds at once wait for each other on the crate cache instead
# of unpacking the same crate together ("File exists").
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,target=/src/target,sharing=locked \
    cargo build --release --locked ${CARGO_BUILD_JOBS:+-j "$CARGO_BUILD_JOBS"} --bin "$BIN" \
 && cp "target/release/$BIN" /usr/local/bin/app

# ---- runtime -----------------------------------------------------------------
FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --home /app app
WORKDIR /app
COPY --from=builder /usr/local/bin/app /usr/local/bin/app
ENV BIND_ADDR=0.0.0.0:8080 \
    RUST_LOG=info
USER app
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/app"]
CMD ["serve"]
