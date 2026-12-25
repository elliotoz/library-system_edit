FROM node:24-bookworm-slim AS development
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci --no-audit --no-fund
COPY apps/api apps/api
RUN npm --workspace api run prisma:generate
WORKDIR /app/apps/api
EXPOSE 3001
CMD ["npm", "run", "start:dev"]
