FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git make ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src ./src
COPY scripts ./scripts
COPY fixtures ./fixtures
COPY Makefile sundown.targets.yml ./
RUN chown -R node:node /app
USER node
CMD ["make", "plug-test"]
