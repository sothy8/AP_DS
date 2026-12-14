# ---- Web: build the TypeScript app, then serve it with nginx ----

# Stage 1: build (Node + TypeScript + Vite). Thrown away after the build.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Stage 2: serve. Only the built files go into the final, small image.
FROM nginx:stable-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
