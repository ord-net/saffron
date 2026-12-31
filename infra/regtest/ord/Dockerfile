# Official ord release binary. Upstream ships no aarch64-linux build, so this
# image is linux/amd64 only (emulated on Apple Silicon). The binary needs
# glibc >= 2.39, hence trixie.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979

ARG ORD_VERSION=0.29.1
ARG ORD_SHA256=9c25c1cf4ab508c0b80648611827448737a09b5b39c39413b097136b22ba31ce

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl jq \
  && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL -o /tmp/ord.tar.gz \
    "https://github.com/ordinals/ord/releases/download/${ORD_VERSION}/ord-${ORD_VERSION}-x86_64-unknown-linux-gnu.tar.gz" \
  && echo "${ORD_SHA256}  /tmp/ord.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/ord.tar.gz -C /tmp \
  && install -m 0755 "/tmp/ord-${ORD_VERSION}/ord" /usr/local/bin/ord \
  && rm -rf /tmp/ord.tar.gz "/tmp/ord-${ORD_VERSION}" \
  && ord --version

RUN useradd --create-home --uid 1000 ord \
  && mkdir -p /data \
  && chown ord:ord /data

USER ord
WORKDIR /home/ord
VOLUME /data
EXPOSE 8080

ENTRYPOINT ["ord"]
CMD ["server", "--http-port", "8080"]
