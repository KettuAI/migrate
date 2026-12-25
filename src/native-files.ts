import { readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { canonicalizePath } from './fs-utils.js'

/** Codex compresses older rollouts in place, and still resumes them. */
const CODEX_ROLLOUT = /-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[A-Za-z0-9._]+)\.jsonl(?:\.zst)?$/i

/** The folder a harness keeps its sessions in when nothing else is configured. */
export function defaultConfigDir(harnessId: string, homeDir: string): string | null {
  if (harnessId === 'claude-code') return join(homeDir, '.claude')
  if (harnessId === 'codex') return join(homeDir, '.codex')
  return null
}

function listSessionIds(harnessId: string, configDir: string): Set<string> {
  const root = join(configDir, harnessId === 'codex' ? 'sessions' : 'projects')
  const ids = new Set<string>()
  let files: string[]
  try {
    files = readdirSync(root, { recursive: true, encoding: 'utf8' })
  } catch {
    return ids
  }
  for (const file of files) {
    const name = basename(file)
    if (harnessId === 'codex') {
      const id = CODEX_ROLLOUT.exec(name)?.[1]
      if (id) ids.add(id)
    } else if (name.endsWith('.jsonl')) {
      ids.add(name.slice(0, -'.jsonl'.length))
    }
  }
  return ids
}

/**
 * Tells whether a harness still has its own record of a session. Kettu resumes a session from that
 * record, so a session without one needs a transcript. `null` means this harness is not known here.
 */
export class NativeSessions {
  private readonly known = new Map<string, Set<string>>()

  constructor(private readonly homeDir: string) {}

  has(harnessId: string, configDir: string | null, sessionId: string): boolean | null {
    const dir = configDir ?? defaultConfigDir(harnessId, this.homeDir)
    if (!dir || !defaultConfigDir(harnessId, this.homeDir)) return null
    const key = `${harnessId}:${canonicalizePath(dir)}`
    let ids = this.known.get(key)
    if (!ids) this.known.set(key, (ids = listSessionIds(harnessId, dir)))
    return ids.has(sessionId)
  }
}
