# Kettu Migrate

[简体中文](./README.zh-CN.md)

On-demand, read-only pure-JS migrator for bringing projects, worktrees, sessions, and bots from external coding workbenches into [Kettu](https://kettu.sh).

## Why a standalone package?

Migration is typically a one-time step. Keeping third-party workbench parsers outside Kettu's main installer avoids shipping unused adapter code to every user while letting adapters evolve rapidly as external storage formats change.

- **Zero runtime dependencies**: compiles to a single cross-platform ESM script (`dist/kettu-migrate.mjs`, ~30 KB) using only Node.js built-ins (including `node:sqlite`).
- **Strictly read-only**: never modifies source application data, never spawns shell commands, and never exports account credentials, OAuth tokens, API keys, or isolated auth homes.
- **Universal Import Contract (`schemaVersion: 1`)**: emits a structured JSON migration plan that Kettu validates and previews before writing anything—or exports a portable directory bundle you can inspect and import offline.

## Supported sources

| Source | Projects & worktrees | Sessions | Bots & memories | Repo init scripts |
| --- | --- | --- | --- | --- |
| **Orca** | `profile-state.db`, `~/orca/workspaces/` | `agent-session-domain.db` (older: `agent-session-journal.db`) + native CLI links | `~/.orca/bots/*` (`SOUL.md` → `ROLE.md`, `MEMORY.md`, `memory/*.md`, skills, paused schedules) | `orca.yaml`, `.worktreeinclude` (opt-in) |
| **T3 Code** | `statev2.sqlite` / `state.sqlite`, `~/.t3/worktrees/` | `orchestration_v2_projection_threads` + messages | — | `t3.json` (opt-in) |
| **Paseo** | `~/.paseo/projects/projects.json`, `workspaces.json` | `~/.paseo/agents/<group>/*.json` | — | — |

## Usage

Requires Node.js 24+ (or Node.js 22.5+ with `node:sqlite`).

```bash
# Detect installed external workbenches on this machine
node dist/kettu-migrate.mjs detect --json

# Read-only scan producing a MigrationPlanV1 JSON document
node dist/kettu-migrate.mjs scan --source orca --json
node dist/kettu-migrate.mjs scan --source t3 --json
node dist/kettu-migrate.mjs scan --source paseo --json
node dist/kettu-migrate.mjs scan --source all --json

# Export a portable standard migration bundle folder (offline import into Kettu)
node dist/kettu-migrate.mjs export --source orca --out ./kettu-migration-bundle
```

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). All pull requests target `dev` and require the [KettuAI CLA](https://github.com/KettuAI/.github/blob/main/CLA.md).

## License

[MIT](./LICENSE)
