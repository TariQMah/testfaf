FROM docker.io/cloudflare/sandbox:0.3.3

# Pre-install Bun + Python pytest + Go so shards execute immediately with zero cold install
RUN curl -fsSL https://bun.sh/install | bash && \
    ln -s /root/.bun/bin/bun /usr/local/bin/bun && \
    apt-get update && apt-get install -y --no-install-recommends python3 python3-pytest git && \
    rm -rf /var/lib/apt/lists/*
