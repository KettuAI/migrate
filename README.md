# Kettu Migrate

[简体中文](./README.zh-CN.md)

On-demand, read-only pure-JS migrator for bringing projects, worktrees, sessions, and bots from external coding workbenches into [Kettu](https://kettu.sh).

## Why a standalone package?

Migration is typically a one-time step. Keeping third-party workbench parsers outside Kettu's main installer avoids shipping unused adapter code to every user while letting adapters evolve rapidly as external storage formats change.

- **Zero runtime dependencies**: compiles to a single cross-platform ESM script (`dist/kettu-migrate.mjs`, ~65 KB) using only Node.js built-ins (including `node:sqlite`).
- **Strictly read-only**: never modifies source application data, never spawns shell commands, and never exports account credentials, OAuth tokens, API keys, or isolated auth homes.
- **Nothing is lost silently**: a session whose original record is still there can be resumed; the others come with their text. What cannot be brought along is listed with the reason.
- **Universal Import Contract (`schemaVersion: 1`)**: emits a structured JSON migration plan that Kettu validates and previews before writing anything—or exports a portable directory bundle you can inspect and import offline.

## Supported sources

| Source | Projects & worktrees | Sessions | Bots & memories | Repo init scripts |
| --- | --- | --- | --- | --- |
| **Orca** | `profile-state.db` of the active profile, `~/orca/workspaces/` | `agent-session-domain.db` (older: `agent-session-journal.db`) + native CLI links | `~/.orca/bots/*` (`SOUL.md` → `ROLE.md`, `MEMORY.md`, `memory/*.md`, skills, paused schedules) | `orca.yaml`, `.worktreeinclude` (opt-in) |
| **T3 Code** | `statev2.sqlite` / `state.sqlite`, `~/.t3/worktrees/` | `orchestration_v2_projection_*` / `projection_thread*` + native CLI links | — | `t3.json` (opt-in) |
| **Paseo** | `~/.paseo/projects/projects.json`, `workspaces.v2.json` | `~/.paseo/agents/<group>/*.json` or `paseo.db` + native CLI links | — | — |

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

## Releases

Kettu downloads the newest release when someone starts a migration, so a fix here reaches users without a new version of Kettu. It runs the script only when `manifest.json` carries a valid signature (`manifest.json.sig`, Ed25519) of a key built into Kettu and the script matches that manifest.

1. Set `version` in `package.json` on `dev`, then promote `dev` to `main`.
2. Push the tag `v<version>` on that commit of `main`. The Release workflow tests, signs and publishes it.

Every release must keep working with the versions of Kettu already out there: `manifest.json` and the plan stay on `schemaVersion: 1`. A breaking change needs a manifest under another name.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). All pull requests target `dev` and require the [KettuAI CLA](https://github.com/KettuAI/.github/blob/main/CLA.md).

## License

[MIT](./LICENSE)
