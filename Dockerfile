# sealdrop: Node 24 の型除去(tsx 不要)でそのまま動かす。ビルド工程なし。
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src/ src/
COPY public/ public/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
EXPOSE 8080
# ビルド時に入れるソースの版(/healthz の X-Sealdrop-Revision)。変わるのはこの層から後だけ
ARG SEALDROP_REVISION=
ENV SEALDROP_REVISION=$SEALDROP_REVISION
USER node
CMD ["node", "src/server.ts"]
