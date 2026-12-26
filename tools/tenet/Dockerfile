FROM rust:1.99-trixie AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock build.rs ./
COPY core ./core
COPY src ./src
COPY editors ./editors
RUN cargo build --locked --release

FROM node:24-trixie-slim
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates git libssl3t64 && \
    rm -rf /var/lib/apt/lists/*
COPY --from=builder /build/target/release/tenet /usr/local/bin/tenet
RUN tenet --version

USER node
WORKDIR /workspace
ENTRYPOINT ["tenet"]
