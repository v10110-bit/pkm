FROM node:24-bookworm-slim AS frontend-build
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM rust:1.100.1-bookworm AS backend-build
WORKDIR /src/backend
COPY backend/Cargo.toml backend/Cargo.lock ./
COPY backend/src ./src
RUN cargo build --locked --release --bin pkm

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git openssh-client ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 pkm \
    && useradd --system --uid 10001 --gid pkm --home-dir /home/pkm --create-home pkm \
    && install -d -o pkm -g pkm /data/application /home/pkm/.ssh

COPY --from=backend-build /src/backend/target/release/pkm /usr/local/bin/pkm
COPY --from=frontend-build --chown=pkm:pkm /src/frontend/dist /opt/pkm/assets

ENV HOME=/home/pkm \
    PKM_ASSETS=/opt/pkm/assets \
    PKM_DATA=/data/application \
    PKM_LISTEN=0.0.0.0:8080
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/pkm"]
