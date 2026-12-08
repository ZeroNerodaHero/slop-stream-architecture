FROM rust:1-bookworm AS build
ARG CARGO_BUILD_JOBS=2
ENV CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS} \
    CARGO_INCREMENTAL=0
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo build --release --locked && rm -rf src
COPY src src
RUN touch src/main.rs && cargo build --release --locked

FROM debian:bookworm-slim
RUN useradd -r -u 10001 -s /usr/sbin/nologin app && mkdir -p /var/lib/admin-audit && chown app:app /var/lib/admin-audit
COPY --from=build /src/target/release/admin-api /usr/local/bin/admin-api
USER app
EXPOSE 4700
CMD ["admin-api"]
