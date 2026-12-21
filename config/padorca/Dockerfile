FROM node:24.24.0-bookworm-slim

ENV NODE_ENV=production \
    PADORCA_PUBLIC_URL=https://orca.paddockai.dev \
    PADORCA_HOST=0.0.0.0 \
    PORT=8080 \
    PADORCA_DB_PATH=/data/padorca.sqlite

WORKDIR /app
RUN install -d -m 0700 -o node -g node /data
COPY out/padorca/server.mjs out/padorca/
COPY out/web/ out/web/
USER node
RUN test -s out/web/web-index.html && test -s out/padorca/server.mjs
EXPOSE 8080
CMD ["node", "out/padorca/server.mjs"]
