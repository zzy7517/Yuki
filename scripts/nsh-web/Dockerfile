ARG RUST_IMAGE
FROM ${RUST_IMAGE}
RUN rustup target add wasm32-unknown-unknown
RUN apt-get update && apt-get install -y --no-install-recommends clang llvm && rm -rf /var/lib/apt/lists/*
