import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export interface ReadOnlySqliteHandle {
  db: DatabaseSync
  cleanup: () => void
}

export interface GitAttribution {
  projectRoot: string
  isWorktree: boolean
  branch?: string
}

export function pathExists(p: string): boolean {
  try {
    return existsSync(p)
  } catch {
    return false
  }
}

export function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

export function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

export function safeReadText(filePath: string, maxBytes = 2 * 1024 * 1024): string | null {
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size > maxBytes) return null
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

export function safeReadJson<T = unknown>(filePath: string): T | null {
  const raw = safeReadText(filePath, 10 * 1024 * 1024)
  if (raw == null) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export function canonicalizePath(inputPath: string): string {
  return normalize(resolve(inputPath)).replace(/[\\/]+$/, '') || '/'
}

function probe(db: DatabaseSync): DatabaseSync {
  try {
    // A locked or unreadable file fails here rather than halfway through a scan.
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

function openInPlace(dbPath: string): DatabaseSync {
  if (isFile(`${dbPath}-journal`)) throw new Error('An unfinished write has to be rolled back first')
  if (!isFile(`${dbPath}-wal`)) {
    // Nobody has it open. Reading a WAL database the usual way would leave `-wal` and `-shm` files
    // beside it, which `immutable` does not.
    const url = pathToFileURL(dbPath)
    url.searchParams.set('immutable', '1')
    return probe(new DatabaseSync(url, { readOnly: true }))
  }
  if (!isFile(`${dbPath}-shm`)) throw new Error('Reading it in place would create a file beside it')
  return probe(new DatabaseSync(dbPath, { readOnly: true }))
}

/**
 * Opens a SQLite database without writing anything to its folder. When it cannot be read in place,
 * reads a private copy, which `cleanup` removes.
 */
export function openSqliteReadOnly(dbPath: string): ReadOnlySqliteHandle {
  const close = (db: DatabaseSync): void => {
    try {
      db.close()
    } catch {
      // Already closed.
    }
  }
  try {
    const db = openInPlace(dbPath)
    return { db, cleanup: () => close(db) }
  } catch {
    const tempDir = mkdtempSync(join(tmpdir(), 'kettu-migrate-db-'))
    const removeCopy = (): void => rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 })
    const copyPath = join(tempDir, basename(dbPath))
    try {
      for (const suffix of ['', '-wal', '-journal']) {
        if (suffix === '' || isFile(dbPath + suffix)) copyFileSync(dbPath + suffix, copyPath + suffix)
      }
      const db = probe(new DatabaseSync(copyPath))
      return {
        db,
        cleanup: () => {
          close(db)
          removeCopy()
        },
      }
    } catch (err) {
      removeCopy()
      throw err
    }
  }
}

export function listTables(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

export function listColumns(db: DatabaseSync, tableName: string): Set<string> {
  if (!/^[A-Za-z0-9_]+$/.test(tableName)) return new Set()
  const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

function readBranchFromGitDir(gitDir: string): string | undefined {
  const headText = safeReadText(join(gitDir, 'HEAD'), 4096)
  if (!headText) return undefined
  const trimmed = headText.trim()
  const refPrefix = 'ref: refs/heads/'
  if (trimmed.startsWith(refPrefix)) {
    return trimmed.slice(refPrefix.length).trim() || undefined
  }
  return undefined
}

/**
 * Pure-JS read-only Git worktree attribution.
 * Walks upward from `dirPath` looking for `.git`:
 * - If `.git` is a file (`gitdir: ...`), resolves `commondir` (or strips `/worktrees/<name>`)
 *   back to the main repository root and marks `isWorktree: true`.
 * - If `.git` is a directory, returns that folder as the main repository root.
 * Never spawns `git` or writes to disk.
 */
export function resolveGitAttribution(dirPath: string): GitAttribution {
  const canonical = canonicalizePath(dirPath)
  let current = canonical

  for (let depth = 0; depth < 16; depth++) {
    const dotGit = join(current, '.git')
    if (isDirectory(dotGit)) {
      return {
        projectRoot: current,
        isWorktree: false,
        branch: readBranchFromGitDir(dotGit),
      }
    }
    if (isFile(dotGit)) {
      const content = safeReadText(dotGit, 8192)
      const match = content?.match(/^gitdir:\s*(.+)$/m)
      if (match?.[1]) {
        const rawGitDir = match[1].trim()
        const gitDir = isAbsolute(rawGitDir)
          ? canonicalizePath(rawGitDir)
          : canonicalizePath(resolve(current, rawGitDir))
        const branch = readBranchFromGitDir(gitDir)

        // Check standard worktree `commondir` pointer first
        const commonDirRaw = safeReadText(join(gitDir, 'commondir'), 4096)?.trim()
        if (commonDirRaw) {
          const commonGitDir = isAbsolute(commonDirRaw)
            ? canonicalizePath(commonDirRaw)
            : canonicalizePath(resolve(gitDir, commonDirRaw))
          const mainRoot = basename(commonGitDir) === '.git' ? dirname(commonGitDir) : commonGitDir
          return {
            projectRoot: canonicalizePath(mainRoot),
            isWorktree: true,
            branch,
          }
        }

        // Fallback: `<main>/.git/worktrees/<name>`
        const normalizedGitDir = gitDir.replace(/\\/g, '/')
        const wtIdx = normalizedGitDir.lastIndexOf('/.git/worktrees/')
        if (wtIdx > 0) {
          return {
            projectRoot: canonicalizePath(normalizedGitDir.slice(0, wtIdx)),
            isWorktree: true,
            branch,
          }
        }

        return {
          projectRoot: current,
          isWorktree: true,
          branch,
        }
      }
    }

    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }

  return {
    projectRoot: canonical,
    isWorktree: false,
  }
}

export function normalizeHarnessId(raw: string | null | undefined): string {
  const val = (raw ?? '').trim().toLowerCase()
  if (!val) return 'unknown'
  if (['claude', 'claude-code', 'claudecode', 'claude_code', 'claudeagent'].includes(val)) {
    return 'claude-code'
  }
  if (val === 'codex' || val === 'openai-codex' || val === 'codex-cli') {
    return 'codex'
  }
  if (val === 'opencode' || val === 'open-code') {
    return 'opencode'
  }
  if (val === 'pi' || val === 'pi-coding-agent') {
    return 'pi'
  }
  if (val === 'zcode' || val === 'z-code') {
    return 'zcode'
  }
  if (val === 'cursor' || val === 'cursor-agent') {
    return 'cursor'
  }
  if (val === 'cline') {
    return 'cline'
  }
  if (val === 'gemini' || val === 'gemini-cli') {
    return 'gemini-cli'
  }
  if (val === 'githubcopilot' || val === 'github-copilot') {
    return 'copilot'
  }
  if (val === 'antigravity' || val === 'agy') {
    return 'antigravity'
  }
  return val.replace(/[^a-z0-9._-]+/g, '-')
}

export function makeSessionDedupeKey(
  harnessId: string,
  canonicalConfigDir: string | null,
  nativeSessionId: string | null,
  fallbackId: string,
): string {
  if (nativeSessionId) {
    return `${harnessId}::${canonicalConfigDir ?? 'default'}::${nativeSessionId}`
  }
  return `source::${fallbackId}`
}

export function slugify(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'bot'
}
