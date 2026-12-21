# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately through GitHub Security Advisories for `KettuAI/migrate`. Do not open a public issue or pull request containing exploit details or sensitive local data.

## Security Guarantees

`kettu-migrate` is designed to inspect local workbench files safely:

1. **Read-only source access**: source SQLite databases are opened read-only (falling back to an isolated temporary copy when WAL-locked) and source directories are never modified.
2. **No command execution**: adapters never execute external binaries, git hooks, or repository setup scripts (`orca.yaml`, `t3.json`, etc.).
3. **No credential migration**: authentication databases, OAuth/API tokens, cookies, and isolated auth home directories are always skipped.
4. **Secret scanning**: free-form markdown memories are scanned for common secret patterns before inclusion; flagged items are skipped rather than exported.
5. **Path safety**: relative paths are checked against traversal (`..`) and symlinks escaping the inspected source root are rejected.
