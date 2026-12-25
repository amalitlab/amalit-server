FROM node:22.22.0-bookworm-slim
# No compiler here: no dependency builds native code from source. One that does needs python3, make and g++ (#3769).
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates postgresql-client && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor ./vendor
RUN pnpm install --frozen-lockfile
COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json ./
COPY src ./src
COPY scripts/e2e ./scripts/e2e
# #4577: the entrypoint runs the one platform-action upsert the normal boot runs.
COPY scripts/db/upsert-actions.ts ./scripts/db/upsert-actions.ts
RUN DATABASE_URL=postgresql://e2e:e2e@db:5432/e2e pnpm prisma generate
CMD ["sh", "scripts/e2e/entrypoint.sh"]
