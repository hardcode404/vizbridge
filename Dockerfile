FROM node:24-alpine

RUN apk upgrade --no-cache \
    && apk add --no-cache bash git curl ca-certificates \
    && rm -rf /usr/local/lib/node_modules/npm \
        /usr/local/lib/node_modules/corepack \
        /opt/yarn-* \
        /usr/local/bin/npm /usr/local/bin/npx \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/corepack \
    && mkdir -p /workspace /home/node/.vizbridge /home/node/.bridge \
    && chown node:node /workspace /home/node/.vizbridge /home/node/.bridge

WORKDIR /app
COPY package.json ./
COPY secure-folder-mcp/server.js secure-folder-mcp/context-compactor.js secure-folder-mcp/home-dir.js secure-folder-mcp/workspace-intel.js secure-folder-mcp/mcp-hub.js secure-folder-mcp/mcp-oauth.js secure-folder-mcp/browser-tools.js ./secure-folder-mcp/

ENV NODE_ENV=production \
    BRIDGE_HOST=0.0.0.0

USER node
WORKDIR /workspace
EXPOSE 3000

ENTRYPOINT ["node", "/app/secure-folder-mcp/server.js"]
CMD ["/workspace", "--http", "3000"]
