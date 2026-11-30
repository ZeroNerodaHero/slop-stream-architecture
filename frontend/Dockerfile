FROM rust:1-alpine AS inochi
RUN apk add --no-cache musl-dev nodejs
RUN rustup target add wasm32-unknown-unknown
RUN cargo install wasm-bindgen-cli --version 0.2.130 --locked
WORKDIR /app
COPY inochi/Cargo.toml inochi/Cargo.lock ./inochi/
COPY inochi/src ./inochi/src
COPY scripts/inochi.mjs ./scripts/
RUN node scripts/inochi.mjs

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.mts tsconfig.json tailwind.config.ts postcss.config.mjs ./
COPY scripts ./scripts
COPY src ./src
COPY public ./public
COPY inochi/Cargo.toml inochi/Cargo.lock ./inochi/
COPY inochi/src ./inochi/src
COPY --from=inochi /app/inochi/pkg ./inochi/pkg
ARG BUILD=dev
ENV BUILD=${BUILD}
RUN npm run build

FROM alpine:3.20
COPY --from=build /app/dist /dist
COPY publish-pages.sh /publish-pages.sh
CMD ["/bin/sh", "/publish-pages.sh"]
