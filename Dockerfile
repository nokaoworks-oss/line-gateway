# Node 同梱の SQLite（node:sqlite）を使うので 24 以上。
FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:24-slim AS run
WORKDIR /app
ENV NODE_ENV=production
ENV DATA_DIR=/data
ENV DEFS_DIR=/defs
# 宣言を Git に残すため（無くても動く。残らないだけ）
RUN apt-get update && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY package.json next.config.ts ./
# 持ち物は外に出す。ここを消しても失われるのは「入力途中の人の続き」だけ
VOLUME ["/data", "/defs"]
EXPOSE 3000
USER node
CMD ["npm", "run", "start"]
