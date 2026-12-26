# `tidysum host` in a container (decision 0045). Build from the repository's root:
#   docker build -f deploy/hosted/Dockerfile -t tidysum-host .
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
RUN npm install --global pnpm@10.28.0
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY tsconfig.json ./
COPY catalog catalog
COPY drizzle drizzle
COPY src src
USER node
EXPOSE 8080
CMD ["sh", "-c", "node_modules/.bin/tsx src/cli.ts migrate && exec node_modules/.bin/tsx src/cli.ts host"]
