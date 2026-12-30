# Contributing to Kettu Migrate

[简体中文](./CONTRIBUTING.zh-CN.md)

Thanks for helping improve Kettu Migrate.

## How to contribute

This repository welcomes community pull requests alongside bug reports and adapter improvements. [How pull requests are reviewed](#how-pull-requests-are-reviewed) says what each one needs to merge.

- **Bugs and ideas**: open an [issue](https://github.com/KettuAI/migrate/issues) in any language.
- **Security problems**: report vulnerabilities privately through GitHub Security Advisories; never post them in a public issue or pull request.
- **Code of conduct**: all community spaces follow the [KettuAI Code of Conduct](https://github.com/KettuAI/.github/blob/main/CODE_OF_CONDUCT.md).

### What pull requests are welcome

- **Small fixes (up to 100 non-test changed lines) and documentation**: welcome directly, linked to an issue when one exists.
- **Anything larger, and every new feature, UI change, architecture change, or new dependency**: **open or join an issue first** and write the code once the issue is labeled `ready`, `good first issue`, or `help wanted`. Pull requests without an approved issue do not pass the checks, and unsolicited refactors may be closed.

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
5. **Sign the CLA**: every author of the pull request must sign the [KettuAI Contributor License Agreement (CLA)](https://github.com/KettuAI/.github/blob/main/CLA.md) before it can merge. Read it, then post this exact sentence as a comment on your pull request: `I have read the CLA Document and I hereby sign the CLA`. Once per repository is enough until a new version of the CLA is published.
6. **Review and merge**: CI runs from forks start once the maintainer allows them. After the review described [below](#how-pull-requests-are-reviewed), the pull request is squash-merged into `dev`. New commits are reviewed again.

### How pull requests are reviewed

1. **Automatic checks**: the CLA, the target branch and title, the description, the linked issue, and CI.
2. **Two reviews that agree**: each one reads the whole change, and one approval is never enough. For now both are automated reviews run by the project; reviewers from the community take this over as they join. Fix or answer each comment.
3. **Who decides**:
   - **Workflows, dependencies, signing and updates, permissions, remote access, and licenses** are also approved by the maintainer (`@Amigoer`).
   - **Everything else**, such as a bug fix or an approved feature, merges once both reviews agree and CI is green.

A pull request merges only when the CLA is signed, every check is green, and every review conversation is resolved. Pull requests merge into `dev`; only the maintainer merges into `main` and releases.

- **At most 5 open pull requests per person** in this repository. Finish or close one before opening the next.
- **14 days without an answer** to a review closes the pull request. You can reopen it when you are ready to go on.
- **Becoming a reviewer**: after about 10 good merged pull requests the maintainer may invite you. A reviewer's approval counts as one of the two reviews, except on their own pull requests, and a new commit needs new approvals.

### Mandatory security & build invariants

- **Zero runtime dependencies**: the built output (`dist/kettu-migrate.mjs`) must import only Node.js built-in (`node:*`) modules.
- **Strictly read-only**: adapters must never write to or lock source application directories, and must never spawn child processes.
- **Zero credentials**: never export tokens, cookies, API keys, passwords, or isolated CLI auth home directories. Secret-like strings found in free-form text (such as bot memories) must be skipped and recorded in `skipped`.

### Licensing, dependencies, and trademarks

- **License & CLA**: this repository is licensed under [MIT](./LICENSE). Contributors retain copyright to their work and grant the rights described in the [KettuAI CLA](https://github.com/KettuAI/.github/blob/main/CLA.md).
- **Third-party code & dependencies**: never add a third-party dependency without maintainer approval in an issue first. Only permissive commercial-compatible licenses (MIT, Apache-2.0, BSD, ISC) are accepted.
