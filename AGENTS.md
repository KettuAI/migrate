# AGENTS.md

Guidelines for coding agents working in `KettuAI/migrate`.

## Architecture & Invariants

- **Single-file pure-JS output**: `npm run build` bundles `src/cli.ts` into `dist/kettu-migrate.mjs` using only Node.js built-ins (`node:*`). Never add runtime dependencies (`dependencies` in `package.json` stays empty).
- **Strictly read-only**: adapters read source databases and files without modifying them. When a SQLite file is locked or uses WAL, read safely via `{ readOnly: true }` or a temporary copy cleaned up in `finally`. Never invoke `child_process` from adapters.
- **Zero credentials**: never export tokens, API keys, cookies, or isolated auth directories (`codex-accounts`, `claude-accounts`, etc.). Scan free-form text (such as Bot memories) with `src/security.ts` and skip flagged items.
- **Universal Contract (`schemaVersion: 1`)**: keep `MigrationPlanV1` backwards-compatible once released; validate outputs with strict TypeScript types and unit tests in `test/`.
- **Only from real formats**: read the tables and fields the source app really writes, never guessed names. A database in an unknown shape is a warning, not an empty result.
- **Nothing left behind**: open databases only through `openSqliteReadOnly`, which leaves no file in the source folder, not even `-wal` or `-shm`.
- **Releases are signed**: see Releases in `README.md`. Nothing but the Release workflow signs.
- **Branch workflow**: branch from `origin/dev` and open pull requests targeting `--base dev`. Never open feature PRs against `main`.

## Commands

```bash
npm run typecheck
npm run build
npm test
```
