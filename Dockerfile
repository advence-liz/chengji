FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@10.33.0
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY . .
RUN pnpm build

FROM node:24-bookworm-slim
ENV NODE_ENV=production AI_NOTES_HOST=0.0.0.0 AI_NOTES_PORT=4317 AI_NOTES_WEB_DIR=/app/apps/web/dist AI_NOTES_DATA_DIR=/app/.data
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
COPY --from=build --chown=node:node /app /app
RUN mkdir -p /app/.data && chown node:node /app/.data
USER node
EXPOSE 4317
CMD ["node", "--import", "tsx", "apps/api/src/main.ts"]
