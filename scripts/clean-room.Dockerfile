FROM docker:29.4.0-cli@sha256:2efe7c8e806b35050def6ba1ba0ddad67b521a0a6d37f4910b3d88f11b495d03 AS docker-cli
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    postgresql python3 git ca-certificates fonts-liberation \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 \
    libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 \
    libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
    libxfixes3 libxkbcommon0 libxrandr2 \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@10.33.0 \
    && mkdir /work && chown node:node /work
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
USER node
WORKDIR /work/project
COPY --chown=node:node . .
ENV CI=1 AI_NOTES_ENABLE_MODEL=0 LANG=C.UTF-8 LC_ALL=C.UTF-8
CMD ["bash", "scripts/container-check.sh"]
