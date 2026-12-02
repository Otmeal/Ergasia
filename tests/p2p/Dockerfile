FROM node:22-bookworm AS node
FROM ubuntu:24.04 AS tooling
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl libwebkit2gtk-4.1-dev libappindicator3-dev \
    librsvg2-dev patchelf libssl-dev pkg-config webkit2gtk-driver xvfb xauth dbus-x11 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/ /usr/local/
RUN corepack enable pnpm && corepack prepare pnpm@10.33.0 --activate && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
ENV PATH=/root/.cargo/bin:$PATH
RUN cargo install tauri-driver --version 2.2.0 --locked && install /root/.cargo/bin/tauri-driver /usr/local/bin/tauri-driver
FROM tooling AS application
WORKDIR /source
COPY . .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    --mount=type=cache,target=/root/.cargo/registry \
    --mount=type=cache,target=/source/apps/web/src-tauri/target \
    pnpm install --frozen-lockfile && pnpm --filter web exec tauri build --no-bundle && \
    install -D apps/web/src-tauri/target/release/app /usr/local/bin/ergasia
RUN useradd --create-home --uid 1001 tester && mkdir -p /home/tester/.local/share && chown -R tester:tester /home/tester
USER tester
ENV HOME=/home/tester WEBKIT_DISABLE_COMPOSITING_MODE=1
WORKDIR /home/tester
CMD ["xvfb-run", "-a", "tauri-driver"]
