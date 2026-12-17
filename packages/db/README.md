# @withvibe/db

Prisma schema and generated client shared between [`apps/web`](../../apps/web)
and [`apps/api`](../../apps/api).

## Layout

```
packages/db/
├── prisma/
│   ├── schema.prisma   # data model
│   └── seed.ts         # initial data
├── src/                # re-exports + helper utilities
└── generated/          # generated Prisma client (gitignored)
```

## Scripts

```bash
pnpm --filter @withvibe/db generate   # prisma generate
pnpm --filter @withvibe/db build      # tsc compile of src/
pnpm --filter @withvibe/db db:push    # apply schema to DATABASE_URL
pnpm --filter @withvibe/db db:seed    # run prisma/seed.ts
pnpm --filter @withvibe/db studio     # open Prisma Studio
pnpm --filter @withvibe/db check:upgrade  # prove an upgrade preserves data
```

`generate` runs automatically before `build` (via `prebuild`).

## Before a release: check the upgrade, not just the diff

There is no `migrations/` directory. `db:push` reconciles the database to
`schema.prisma` *without asking*, and `apps/api/docker-entrypoint.sh` runs it
at container start — so a field deleted here is a column dropped from a
self-hoster's live database, and a rename is a drop plus an add.

`check:upgrade` is the executable version of that worry. It builds a throwaway
Postgres cluster from local binaries (never `DATABASE_URL`, never an existing
server), applies the schema from the last release tag, seeds one of each core
row, runs `prisma db push` with the working-tree schema exactly as the
container would, and then asserts: no column or enum member that existed at the
baseline is gone, the seeded rows and their payloads survived, and every new
column defaults to the *pre-change* behaviour.

```bash
pnpm --filter @withvibe/db check:upgrade          # vs last release tag
node scripts/check-schema-upgrade.mjs v0.4.8      # vs an explicit baseline
```

Two notes worth keeping in mind. `db push` only warns about data loss when the
column it is dropping actually holds data, so a dropped column can pass push
silently and is caught here by the column-set comparison instead — do not read
a quiet push as proof. And the baseline is a clean application of a release
schema, whereas installs in the field accreted through many pushes (the
entrypoint treats `already exists`/`P3005` as success-with-warning), so this
proves the *schema* transition, not any particular install's drift.

## Environment

Reads `DATABASE_URL` from the environment. The web and API apps share a
single Postgres instance.

## Public exports

| Module | Contents |
| --- | --- |
| `@withvibe/db` | Prisma client + commonly used types |
| `@withvibe/db/profile-constants` | Profile enum/lookup constants |
| `@withvibe/db/user-display` | User display-name helpers |

## Links

- Website / docs: <https://withvibe.dev>

## License

Elastic License 2.0 — see the [root LICENSE](../../LICENSE).
