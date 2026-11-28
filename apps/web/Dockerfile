# Build context: repository root.
FROM node:20-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/service-kit/package.json packages/service-kit/
COPY services/workflow-service/package.json services/workflow-service/
COPY services/certificate-service/package.json services/certificate-service/
COPY services/verification-service/package.json services/verification-service/
COPY services/notification-service/package.json services/notification-service/
COPY apps/web/package.json apps/web/
RUN npm ci -w @skillpass/web --no-audit --no-fund
COPY apps/web apps/web
RUN npm run build -w @skillpass/web

FROM nginx:1.27-alpine
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
