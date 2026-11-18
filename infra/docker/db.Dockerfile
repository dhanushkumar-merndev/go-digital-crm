# Postgres for the VPS: the same build as local (pgvector on Postgres 17) plus WAL-G, which
# ships every finished WAL segment and a daily base backup to object storage
# (infra/scripts/backup.sh). Build context: infra/docker.
FROM pgvector/pgvector:0.8.7-pg17

ARG WALG_VERSION=v3.0.9
ARG WALG_SHA256=4f03ee4679db7f660bfd1b2b8291ac5df247cd2ec48074b60c112f4897299f24

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    curl -fsSL -o /tmp/wal-g.tar.gz \
      "https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/wal-g-pg-22.04-amd64.tar.gz"; \
    echo "${WALG_SHA256}  /tmp/wal-g.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/wal-g.tar.gz -C /tmp; \
    install -m 0755 /tmp/wal-g-pg-22.04-amd64 /usr/local/bin/wal-g; \
    rm -rf /tmp/wal-g*; \
    apt-get purge -y curl; apt-get autoremove -y; rm -rf /var/lib/apt/lists/*; \
    wal-g --version

# Runs as postgres via archive_command; reads WALG_* and AWS_* from the environment.
COPY --chmod=0755 walg-archive.sh /usr/local/bin/walg-archive
