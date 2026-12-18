# Imagen para Google Cloud Run (o cualquier runtime de contenedores).
# Build en dos etapas: compila TypeScript y deja solo dependencias de producción.

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# Sin secretos en la imagen: las credenciales de Xray llegan por OAuth en cada request.
USER node
# Cloud Run inyecta PORT (8080 por defecto); el servidor ya lo lee.
EXPOSE 8080
CMD ["node", "dist/index.js"]
