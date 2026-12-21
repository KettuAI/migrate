# Contributing to Kettu Migrate

[简体中文](./CONTRIBUTING.zh-CN.md)

Thanks for helping improve Kettu Migrate.

## How to contribute

This repository welcomes community pull requests alongside bug reports and adapter improvements. Every pull request is reviewed and approved by the maintainer (`@Amigoer`) before merge.

- **Bugs and ideas**: open an [issue](https://github.com/KettuAI/migrate/issues) in any language.
- **Security problems**: report vulnerabilities privately through GitHub Security Advisories; never post them in a public issue or pull request.
- **Code of conduct**: all community spaces follow the [KettuAI Code of Conduct](https://github.com/KettuAI/.github/blob/main/CODE_OF_CONDUCT.md).

### What pull requests are welcome

- **Bug fixes, schema updates, and documentation improvements**: welcome directly, linked to an issue when one exists.
- **New workbench adapters, contract changes, or new dependencies**: **open or join an issue first** and wait for maintainer confirmation before writing code.

### Pull request workflow

1. Fork this repository and branch from **`dev`** (never from `main`).
2. Keep changes focused on one issue.
3. Run checks before marking the PR ready for review:

   ```bash
   npm run typecheck
   npm run build
   npm test
   ```
4. Open a pull request targeting **`dev`** (never `main`; `main` only receives release promotions from `dev`). Use an English Conventional Commits 1.0.0 PR title (e.g. `fix: handle legacy sqlite schema`).
5. **Sign the CLA**: first-time contributors will receive a comment linking to the [KettuAI Contributor License Agreement (CLA)](https://github.com/KettuAI/.github/blob/main/CLA.md). Reply with the exact confirmation sentence shown in the comment to sign electronically once per repository.
6. **Maintainer review**: external fork CI runs after maintainer approval, and every pull request requires approval from `@Amigoer` plus green required checks before squash merge into `dev`.

### Mandatory security & build invariants

- **Zero runtime dependencies**: the built output (`dist/kettu-migrate.mjs`) must import only Node.js built-in (`node:*`) modules.
- **Strictly read-only**: adapters must never write to or lock source application directories, and must never spawn child processes.
- **Zero credentials**: never export tokens, cookies, API keys, passwords, or isolated CLI auth home directories. Secret-like strings found in free-form text (such as bot memories) must be skipped and recorded in `skipped`.

### Licensing, dependencies, and trademarks

- **License & CLA**: this repository is licensed under [MIT](./LICENSE). Contributors retain copyright to their work and grant the rights described in the [KettuAI CLA](https://github.com/KettuAI/.github/blob/main/CLA.md).
- **Third-party code & dependencies**: never add a third-party dependency without maintainer approval in an issue first. Only permissive commercial-compatible licenses (MIT, Apache-2.0, BSD, ISC) are accepted.
