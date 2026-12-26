FROM node:26-slim
ENV NODE_ENV=production PORT=8080 DATABASE_PATH=/data/youtube-codemode-mcp.db
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY migrations ./migrations
COPY src ./src

RUN mkdir /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8080
CMD ["node", "src/node/main.ts"]
