# syntax=docker/dockerfile:1.7
# Paperclip Foundry Runner (:8088 universal Hosted Agents & BYO-AKS runtime)
#
# Build for Azure Foundry (linux/amd64):
#   docker buildx build --platform linux/amd64 -t <acr>.azurecr.io/paperclip-foundry-runner:latest .
#
# Fast local verification build (skips optional npm harness CLI downloads):
#   docker build --build-arg INSTALL_AGENT_CLIS=0 -t paperclip-foundry-runner:test .

FROM golang:1.23-bookworm AS launcher-build
WORKDIR /src
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
ARG TARGETOS=linux
ARG TARGETARCH
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w" -o /out/paperclip-foundry-launcher ./cmd/launcher

FROM node:24-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      gh \
      git \
      jq \
      openssh-client \
      python3 \
      python3-venv \
      ripgrep \
      tar \
      tini \
      zstd \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable && corepack prepare pnpm@9.15.4 --activate

# Optional: install GitHub CLI (gh) and Paperclip Runner harness CLIs into /usr/local
# so they are always baked into the image even across Foundry rootfs resets.
ARG INSTALL_AGENT_CLIS=1
RUN if [ "$INSTALL_AGENT_CLIS" = "1" ]; then \
      npm install -g --no-fund --no-audit \
        @openai/codex \
        @anthropic-ai/claude-code \
        acpx \
        opencode-ai \
      && npm cache clean --force; \
    fi

# Configure global npmrc & pip.conf AFTER baking base harness CLIs into /usr/local
# so runtime `npm install -g` and `pip install` inside paperclip-runnerd (which
# runs child harnesses under env_clear() and an isolated workspace $HOME) still
# install user tools into persistent /home/session/.npm-global & /home/session/.local
# and survive Foundry microVM rootfs resets across scale-to-zero shutdowns.
RUN mkdir -p /usr/local/etc /etc \
    && printf 'prefix=/home/session/.npm-global\n' > /usr/local/etc/npmrc \
    && printf '[global]\nuser = true\n' > /etc/pip.conf

# Create non-root workload user `session` (UID 1000 / GID 1000) owning /home/session.
# Base image node:24-bookworm-slim pre-creates `node` at UID/GID 1000; rename or
# create `session` deterministically so Executor drops untrusted child workloads
# from PID-1 root down to UID/GID 1000.
RUN if getent passwd 1000 >/dev/null 2>&1; then \
      existing_user="$(getent passwd 1000 | cut -d: -f1)"; \
      existing_group="$(getent group 1000 | cut -d: -f1 || true)"; \
      if [ -n "$existing_group" ] && [ "$existing_group" != "session" ]; then groupmod -n session "$existing_group"; fi; \
      if [ "$existing_user" != "session" ]; then usermod -l session -d /home/session -s /bin/bash "$existing_user"; fi; \
    else \
      groupadd -g 1000 session && useradd -m -d /home/session -u 1000 -g 1000 -s /bin/bash session; \
    fi

COPY --from=launcher-build /out/paperclip-foundry-launcher /usr/local/bin/paperclip-foundry-launcher
RUN chmod 0755 /usr/local/bin/paperclip-foundry-launcher

WORKDIR /home/session

# Default persistent $HOME package-manager redirects (also dynamically recomputed
# from runtime $HOME inside paperclip-foundry-launcher for every child process).
ENV HOME=/home/session \
    NPM_CONFIG_PREFIX=/home/session/.npm-global \
    UV_TOOL_DIR=/home/session/.local/share/uv/tools \
    UV_TOOL_BIN_DIR=/home/session/.local/bin \
    UV_CACHE_DIR=/home/session/.cache/uv \
    PIP_USER=1 \
    PYTHONUSERBASE=/home/session/.local \
    CARGO_HOME=/home/session/.cargo \
    GOPATH=/home/session/.go \
    MISE_DATA_DIR=/home/session/.local/share/mise \
    XDG_CONFIG_HOME=/home/session/.config \
    XDG_DATA_HOME=/home/session/.local/share \
    XDG_CACHE_HOME=/home/session/.cache \
    PATH=/home/session/.local/bin:/home/session/.npm-global/bin:/home/session/.cargo/bin:/home/session/.go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    PAPERCLIP_LAUNCHER_ADDR=0.0.0.0:8088

RUN mkdir -p \
      /home/session/.local/bin \
      /home/session/.local/share/uv/tools \
      /home/session/.local/share/mise \
      /home/session/.cache/uv \
      /home/session/.config \
      /home/session/.npm-global/bin \
      /home/session/.cargo/bin \
      /home/session/.go/bin \
      /home/session/workspaces \
      /home/session/.paperclip \
    && chown -R 1000:1000 /home/session

EXPOSE 8088

ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/usr/local/bin/paperclip-foundry-launcher"]
