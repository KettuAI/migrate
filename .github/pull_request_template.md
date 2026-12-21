## Summary & How It Works

<!-- Required for logic / behavior changes:
1. What changed and why (root cause or goal).
2. How it is implemented (key design / approach).
3. End-to-end verification result (what you ran or observed). -->

<!-- Link the issue: Closes #123, or Refs #123 if the issue stays open. -->

Closes #

## Checklist

- [ ] Base branch is `dev` (not `main`)
- [ ] PR title follows Conventional Commits 1.0.0 in English (e.g. `feat: ...`, `fix: ...`)
- [ ] Logic / behavior changes clearly explain **how it works** and **end-to-end verification results**
- [ ] Local checks pass (`npm run typecheck`, `npm run build`, and `npm test`)
- [ ] Read-only invariant preserved (adapters never write to source app directories or export credentials)
- [ ] Zero runtime dependencies in the bundled output (`dist/kettu-migrate.mjs`)
- [ ] I have read, understood, and tested every line of this diff myself
