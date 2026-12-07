FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    UPROCK_HOME=/data \
    UPROCK_UPDATE_ROOT=/opt/uprock-cli \
    UPROCK_BASE_PREFIX=/opt/uprock-cli/base \
    UPROCK_ACTIVE_PREFIX_LINK=/opt/uprock-cli/current
WORKDIR /app

RUN apt-get update \
    && apt-get install --no-install-recommends -y ca-certificates chromium-headless-shell fonts-liberation unzip \
    && ln -s /usr/bin/chromium-headless-shell /usr/bin/chromium \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data /opt/uprock-cli/base/lib /opt/uprock-cli/versions /home/node/.uprock-build-home \
    && chown -R node:node /data /opt/uprock-cli /home/node/.uprock-build-home

USER node
RUN HOME=/home/node/.uprock-build-home UPROCK_HOME=/home/node/.uprock-build-home \
    npm install --global --prefix /opt/uprock-cli/base --omit=dev uprock@latest \
    && rm -rf /home/node/.uprock-build-home

COPY --chown=node:node app.sh health-server.js version-check.js /usr/local/bin/
RUN chmod 0755 /usr/local/bin/app.sh

USER node
VOLUME ["/data"]
ENTRYPOINT ["/usr/local/bin/app.sh"]
CMD ["supervisor"]
