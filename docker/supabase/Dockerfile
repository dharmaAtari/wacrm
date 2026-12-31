# Launcher for the local Supabase stack. It runs the Supabase CLI, which
# creates the real service containers on the host's Docker engine.
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# The CLI calls the docker command to inspect the containers it creates.
COPY --from=docker:28-cli /usr/local/bin/docker /usr/local/bin/docker

# Keep in step with .github/workflows/migrations.yml
ARG SUPABASE_VERSION=2.113.0
WORKDIR /opt/cli
RUN npm install --no-audit --no-fund supabase@${SUPABASE_VERSION}

WORKDIR /project
ENTRYPOINT ["/opt/cli/node_modules/.bin/supabase"]
