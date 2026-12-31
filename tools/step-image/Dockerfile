# syntax=docker/dockerfile:1
# The image of `test` and `test-fast` on the factory's step host (project.yaml `steps.<name>.dockerfile`): Ubuntu 24.04 as CI's
# `ubuntu-latest`, with what the suite runs that the factory's own image lacks: ffmpeg and ffprobe (packages/audio exercises
# the real boundary), Node (`brain.write` runs the vault's lint with it) and zsh (the script tests run the real interpreter; with `CI` set, which a step has, a missing zsh fails
# the file). Plus what the factory's image carries and a repo's own image must: git, jq, make, the pinned bun and the
# PostgreSQL 18 server binaries from PGDG (`initdb` and `pg_ctl` on PATH, PG_BIN_DIR set): scripts/test-env.sh starts a private
# cluster in the step's container, as it does on the mini. The step host builds this once per
# content, from stdin: there is no build context, so nothing here is COPYed.
FROM ubuntu:24.04
# The factory passes BUN: the version of package.json's `packageManager`.
ARG BUN

# The package's default cluster would be created at build time: no step reads it.
RUN mkdir -p /etc/postgresql-common && echo "create_main_cluster = false" > /etc/postgresql-common/createcluster.conf
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg ffmpeg git jq libatomic1 make poppler-utils unzip zsh \
 && rm -rf /var/lib/apt/lists/*

# PostgreSQL 18 from the PGDG apt repository (Ubuntu 24.04 ships 16 only). The repository's signing key is pinned by its
# sha256: a key that changes fails the build, it is never trusted on arrival.
RUN curl -fsSL -o /tmp/pgdg.asc "https://www.postgresql.org/media/keys/ACCC4CF8.asc" \
 && echo "0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76  /tmp/pgdg.asc" | sha256sum -c - \
 && gpg --dearmor -o /usr/share/keyrings/pgdg.gpg /tmp/pgdg.asc && rm /tmp/pgdg.asc \
 && echo "deb [signed-by=/usr/share/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt noble-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-18 \
 && rm -rf /var/lib/apt/lists/*
ENV PG_BIN_DIR=/usr/lib/postgresql/18/bin
ENV PATH=/usr/lib/postgresql/18/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# The mini's Node, pinned with its digest as in the factory's own step image.
RUN curl -fsSL -o /tmp/node.tar.gz "https://nodejs.org/dist/v26.14.0/node-v26.14.0-linux-x64.tar.gz" \
 && echo "a7fa9204c3f21869de0e3e6658ad8fbd119ade99de373d5791c3b72a7f34341c  /tmp/node.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/node.tar.gz -C /usr/local/bin --strip-components=2 node-v26.14.0-linux-x64/bin/node \
 && rm /tmp/node.tar.gz && node --version

RUN curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN/bun-linux-x64.zip" \
 && unzip -q /tmp/bun.zip -d /tmp && mv /tmp/bun-linux-x64/bun /usr/local/bin/bun && ln -s bun /usr/local/bin/bunx \
 && rm -rf /tmp/bun.zip /tmp/bun-linux-x64
