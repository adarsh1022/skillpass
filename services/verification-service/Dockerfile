# Build context: repository root (see docker-compose.yml).
# Single stage on purpose for the hackathon: the Prisma CLI is needed at start-up to run
# `prisma migrate deploy`. Split into build/runtime stages before production (ADR-013).
FROM node:20-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
WORKDIR /repo

# 1) manifests only -> cached dependency layer. All workspace manifests are copied so
#    package-lock.json validates; only this service's dependency graph is installed.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/service-kit/package.json packages/service-kit/
COPY services/workflow-service/package.json services/workflow-service/
COPY services/certificate-service/package.json services/certificate-service/
COPY services/verification-service/package.json services/verification-service/
COPY services/notification-service/package.json services/notification-service/
COPY apps/web/package.json apps/web/
RUN npm ci -w @skillpass/contracts -w @skillpass/service-kit -w @skillpass/verification-service --no-audit --no-fund

# 2) sources -> build shared packages, generate this service's Prisma client, compile
COPY packages packages
COPY services/verification-service services/verification-service
RUN npm run build -w @skillpass/contracts -w @skillpass/service-kit  && npm run prisma:generate -w @skillpass/verification-service  && npm run build -w @skillpass/verification-service

WORKDIR /repo/services/verification-service
ENV NODE_ENV=production
EXPOSE 4003
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5   CMD node -e "fetch('http://127.0.0.1:4003/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/main.js"]
