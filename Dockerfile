# Single image: builds the React dashboard and the API, then serves both from one Node process.
FROM node:22-alpine AS frontend
WORKDIR /fe
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM node:22-alpine AS backend
WORKDIR /be
COPY backend/package*.json ./
RUN npm ci
COPY backend/ ./
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=backend /be/node_modules ./node_modules
COPY --from=backend /be/dist ./dist
COPY --from=backend /be/migrations ./migrations
COPY --from=backend /be/package.json ./
COPY --from=frontend /fe/dist ./public
EXPOSE 8080
CMD ["node", "dist/index.js"]
