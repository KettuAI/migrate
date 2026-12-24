import { readdirSync } from 'node:fs'
import { basename, isAbsolute, join, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AdapterScanOptions,
  AdapterScanResult,
  MigratedBot,
  MigratedBotMemory,
  MigratedBotRoutine,
  MigratedProject,
  MigratedRepoInitScript,
  MigratedSession,
  MigratedTranscriptTurn,
  MigrationWarning,
  SkippedItem,
} from '../contract.js'
import {
  canonicalizePath,
  isDirectory,
  isFile,
  listColumns,
  listTables,
  makeSessionDedupeKey,
  normalizeHarnessId,
  openSqliteReadOnly,
  pathExists,
  resolveGitAttribution,
  safeReadJson,
  safeReadText,
  slugify,
} from '../fs-utils.js'
import { detectSecretInText, isCredentialPath, isSafeSubpath } from '../security.js'

interface OrcaRoots {
  appDataDir: string
  botsDir: string
  workspacesDir: string
  inspectedPaths: string[]
}

function resolveOrcaRoots(opts: AdapterScanOptions): OrcaRoots {
  if (opts.sourceDir) {
    const base = canonicalizePath(opts.sourceDir)
    const appDataDir = isDirectory(join(base, 'app-data')) ? join(base, 'app-data') : base
    const botsDir = join(base, 'bots')
    const workspacesDir = join(base, 'workspaces')
    return {
      appDataDir,
      botsDir,
      workspacesDir,
      inspectedPaths: [appDataDir, botsDir, workspacesDir],
    }
  }

  let appDataDir: string
  if (opts.platform === 'darwin') {
    appDataDir = join(opts.homeDir, 'Library', 'Application Support', 'orca')
  } else if (opts.platform === 'win32') {
    const appData = opts.env.APPDATA || join(opts.homeDir, 'AppData', 'Roaming')
    appDataDir = join(appData, 'orca')
  } else {
    const xdg = opts.env.XDG_CONFIG_HOME || join(opts.homeDir, '.config')
    appDataDir = join(xdg, 'orca')
  }

  const botsDir = join(opts.homeDir, '.orca', 'bots')
  const workspacesDir = join(opts.homeDir, 'orca', 'workspaces')
  return {
    appDataDir,
    botsDir,
    workspacesDir,
    inspectedPaths: [appDataDir, botsDir, workspacesDir],
  }
}

function pickStr(row: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = row[k]
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return null
}

function toIso(val: unknown): string | undefined {
  if (typeof val === 'string' && val.trim()) return val.trim()
  if (typeof val === 'number' && Number.isFinite(val)) {
    const ms = val > 1e12 ? val : val * 1000
    return new Date(ms).toISOString()
  }
  return undefined
}

function tryParseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function extractProjectPathsFromJson(node: unknown, out: Set<string>, skipped: SkippedItem[], depth = 0): void {
  if (depth > 8 || node == null) return
  if (Array.isArray(node)) {
    for (const item of node) extractProjectPathsFromJson(item, out, skipped, depth + 1)
    return
  }
  if (typeof node !== 'object') return

  const obj = node as Record<string, unknown>
  for (const [key, val] of Object.entries(obj)) {
    const lower = key.toLowerCase()
    if (
      (lower.includes('token') ||
        lower.includes('secret') ||
        lower.includes('apikey') ||
        lower.includes('api_key') ||
        lower.includes('password') ||
        lower.includes('cookie')) &&
      typeof val === 'string' &&
      val.trim().length > 0
    ) {
      skipped.push({
        source: 'orca',
        category: 'credential',
        label: `Orca integration field (${key})`,
        reason: 'Credentials and tokens are never migrated',
      })
      continue
    }

    if (
      (lower === 'path' ||
        lower === 'repopath' ||
        lower === 'repo_path' ||
        lower === 'rootpath' ||
        lower === 'root_path' ||
        lower === 'workspacepath' ||
        lower === 'workspace_path' ||
        lower === 'worktreepath' ||
        lower === 'worktree_path' ||
        lower === 'cwd') &&
      typeof val === 'string' &&
      (val.startsWith('/') || /^[A-Za-z]:[\\/]/.test(val))
    ) {
      if (!isCredentialPath(val)) {
        out.add(canonicalizePath(val))
      }
      continue
    }

    if (val && typeof val === 'object') {
      extractProjectPathsFromJson(val, out, skipped, depth + 1)
    }
  }
}

function addProjectPath(
  projectMap: Map<string, MigratedProject>,
  candidatePath: string,
  preferredName?: string,
): { projectRoot: string; isWorktree: boolean; branch?: string } {
  let attr = resolveGitAttribution(candidatePath)
  // A named project nested inside some other repository keeps its own folder.
  if (preferredName && !attr.isWorktree) {
    const own = canonicalizePath(candidatePath)
    if (attr.projectRoot !== own) attr = { projectRoot: own, isWorktree: false }
  }
  const root = attr.projectRoot
  let existing = projectMap.get(root)
  if (!existing) {
    existing = {
      id: `orca:${slugify(basename(root))}:${projectMap.size + 1}`,
      source: 'orca',
      name: preferredName?.trim() || basename(root) || root,
      path: root,
      worktreePaths: [],
      ...(attr.branch && !attr.isWorktree ? { defaultBranch: attr.branch } : {}),
    }
    projectMap.set(root, existing)
  }
  const canonicalCandidate = canonicalizePath(candidatePath)
  if (attr.isWorktree && canonicalCandidate !== root && !existing.worktreePaths.includes(canonicalCandidate)) {
    existing.worktreePaths.push(canonicalCandidate)
  }
  return attr
}

/**
 * Orca keeps `profile-state.db` under `profiles/<activeProfileId>/`; older installs kept it at the
 * top of the app data folder.
 */
function resolveProfileDir(appDataDir: string, skipped: SkippedItem[]): string {
  const index = safeReadJson<{ activeProfileId?: unknown; profiles?: unknown }>(
    join(appDataDir, 'orca-profile-index.json'),
  )
  const id = index?.activeProfileId
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) return appDataDir
  const dir = join(appDataDir, 'profiles', id)
  if (!isFile(join(dir, 'profile-state.db'))) return appDataDir
  if (Array.isArray(index?.profiles) && index.profiles.length > 1) {
    skipped.push({
      source: 'orca',
      category: 'unsupported',
      label: 'Inactive Orca profiles',
      reason: 'Only the active Orca profile is scanned',
    })
  }
  return dir
}

/**
 * Registers the projects listed in Orca's `repos` document. Returns the paths of hidden ones, which
 * are only kept if a session still needs them.
 */
function addRepoProjects(
  repos: unknown[],
  projectMap: Map<string, MigratedProject>,
  skipped: SkippedItem[],
): Set<string> {
  const hidden = new Set<string>()
  for (const item of repos) {
    if (!item || typeof item !== 'object') continue
    const repo = item as Record<string, unknown>
    const path = pickStr(repo, ['path'])
    if (!path || !isAbsolute(path) || isCredentialPath(path)) continue
    const name = pickStr(repo, ['displayName']) ?? basename(path)
    const skip = (reason: string): void => {
      skipped.push({ source: 'orca', category: 'unsupported', label: `Project ${name}`, reason, path })
    }
    if (pickStr(repo, ['connectionId'])) {
      skip('Projects on SSH hosts are not migrated')
    } else if (typeof repo.hiddenAt === 'number') {
      hidden.add(canonicalizePath(path))
      skip('Project is hidden in Orca')
    } else if (!isDirectory(path)) {
      skip('Project folder no longer exists')
    } else {
      addProjectPath(projectMap, path, name)
    }
  }
  return hidden
}

function scanProfileStateDb(
  dbPath: string,
  projectMap: Map<string, MigratedProject>,
  skipped: SkippedItem[],
  warnings: MigrationWarning[],
  index: OrcaWorkspaceIndex,
  automationState: OrcaAutomationState,
): Set<string> {
  let handle: ReturnType<typeof openSqliteReadOnly> | null = null
  let hidden = new Set<string>()
  try {
    handle = openSqliteReadOnly(dbPath)
    const tables = listTables(handle.db)
    let repos: unknown[] | null = null
    const discoveredPaths = new Set<string>()

    if (tables.has('profile_state_documents')) {
      const cols = listColumns(handle.db, 'profile_state_documents')
      const rows = handle.db.prepare('SELECT * FROM profile_state_documents').all() as Array<
        Record<string, unknown>
      >

      // Optional chunked parts table
      const partsByDoc = new Map<string, Array<{ idx: number; text: string }>>()
      if (tables.has('profile_state_document_parts')) {
        const partRows = handle.db
          .prepare('SELECT * FROM profile_state_document_parts')
          .all() as Array<Record<string, unknown>>
        for (const p of partRows) {
          const key = pickStr(p, ['document_key', 'doc_key', 'document_id', 'key', 'id'])
          const text = pickStr(p, ['payload', 'content', 'chunk', 'data', 'part_data', 'json'])
          const idxRaw = p.part_index ?? p.seq ?? p.idx ?? p.position ?? 0
          const idx = typeof idxRaw === 'number' ? idxRaw : Number(idxRaw) || 0
          if (key && text != null) {
            const arr = partsByDoc.get(key) ?? []
            arr.push({ idx, text })
            partsByDoc.set(key, arr)
          }
        }
      }

      for (const row of rows) {
        const key = pickStr(row, ['document_key', 'key', 'id', 'name']) ?? ''
        let rawPayload: unknown = null
        for (const col of ['payload', 'data', 'json', 'content', 'value', 'state']) {
          if (cols.has(col) && row[col] != null) {
            rawPayload = row[col]
            break
          }
        }

        if (rawPayload == null && key && partsByDoc.has(key)) {
          const parts = partsByDoc.get(key)!
          parts.sort((a, b) => a.idx - b.idx)
          rawPayload = parts.map((p) => p.text).join('')
        }

        const parsed = tryParseJson(rawPayload)
        if (row.domain === 'repos' && Array.isArray(parsed)) repos = parsed
        if (row.domain === 'bots' && Array.isArray(parsed)) automationState.bots = parsed
        if (row.domain === 'automations' && Array.isArray(parsed)) automationState.automations = parsed
        if ((row.domain === 'repos' || row.domain === 'folderWorkspaces') && Array.isArray(parsed)) {
          const isRepo = row.domain === 'repos'
          for (const item of parsed as Array<Record<string, unknown> | null>) {
            const id = item ? pickStr(item, ['id']) : null
            const path = item ? pickStr(item, [isRepo ? 'path' : 'folderPath']) : null
            if (id && path) (isRepo ? index.repoPaths : index.folderPaths).set(id, path)
            const name = item ? pickStr(item, ['displayName']) : null
            if (isRepo && path && name) index.repoNames.set(canonicalizePath(path), name)
          }
        }
        if (parsed != null) {
          extractProjectPathsFromJson(parsed, discoveredPaths, skipped)
        }
      }
    }

    // The `repos` document is Orca's project list; other paths in the state are UI leftovers.
    if (repos) {
      hidden = addRepoProjects(repos, projectMap, skipped)
    } else {
      for (const p of discoveredPaths) {
        addProjectPath(projectMap, p)
      }
    }
  } catch (err) {
    warnings.push({
      source: 'orca',
      code: 'profile-state-read-error',
      message: err instanceof Error ? err.message : String(err),
      path: dbPath,
    })
  } finally {
    handle?.cleanup()
  }
  return hidden
}

function scanSessionJournalDb(
  dbPath: string,
  projectMap: Map<string, MigratedProject>,
  sessions: MigratedSession[],
  skipped: SkippedItem[],
  warnings: MigrationWarning[],
): void {
  let handle: ReturnType<typeof openSqliteReadOnly> | null = null
  try {
    handle = openSqliteReadOnly(dbPath)
    const tables = listTables(handle.db)
    const turnsBySession = new Map<string, MigratedTranscriptTurn[]>()

    if (tables.has('journal_items')) {
      const itemRows = handle.db.prepare('SELECT * FROM journal_items').all() as Array<
        Record<string, unknown>
      >
      for (const row of itemRows) {
        const sid = pickStr(row, ['session_id', 'record_id', 'chat_id', 'thread_id'])
        if (!sid) continue
        const payloadObj = tryParseJson(row.payload ?? row.data ?? row.content) as
          | Record<string, unknown>
          | null
        const roleRaw =
          pickStr(row, ['role', 'kind', 'type', 'author']) ??
          (payloadObj ? pickStr(payloadObj, ['role', 'kind', 'type']) : null) ??
          ''
        const lowerRole = roleRaw.toLowerCase()
        const role: 'user' | 'assistant' | null =
          lowerRole.includes('user') || lowerRole === 'human'
            ? 'user'
            : lowerRole.includes('assistant') || lowerRole.includes('agent') || lowerRole === 'model'
              ? 'assistant'
              : null
        if (!role) continue

        const text =
          pickStr(row, ['text', 'message', 'body']) ??
          (typeof row.content === 'string' && !payloadObj ? row.content.trim() : null) ??
          (payloadObj ? pickStr(payloadObj, ['text', 'content', 'message', 'body']) : null)
        if (!text) continue

        if (detectSecretInText(text)) {
          skipped.push({
            source: 'orca',
            category: 'credential',
            label: `Journal entry in session ${sid}`,
            reason: 'Transcript item matched a secret pattern and was omitted',
          })
          continue
        }

        const list = turnsBySession.get(sid) ?? []
        list.push({
          role,
          text: text.slice(0, 8000),
          timestamp: toIso(row.created_at ?? row.timestamp),
        })
        turnsBySession.set(sid, list)
      }
    }

    const metaBySession = new Map<string, Record<string, unknown>>()
    if (tables.has('journal_chat_state')) {
      const stateRows = handle.db.prepare('SELECT * FROM journal_chat_state').all() as Array<
        Record<string, unknown>
      >
      for (const row of stateRows) {
        const sid = pickStr(row, ['session_id', 'record_id', 'id'])
        if (sid) metaBySession.set(sid, row)
      }
    }

    if (tables.has('agent_session_records')) {
      const rows = handle.db.prepare('SELECT * FROM agent_session_records').all() as Array<
        Record<string, unknown>
      >
      for (const row of rows) {
        const recId = pickStr(row, ['session_id', 'id', 'record_id']) ?? `rec-${sessions.length + 1}`
        const chatState = metaBySession.get(recId)
        const payload = tryParseJson(row.payload ?? row.metadata ?? row.meta) as
          | Record<string, unknown>
          | null
        const chatPayload = chatState
          ? (tryParseJson(chatState.payload ?? chatState.state ?? chatState.data) as Record<
              string,
              unknown
            > | null)
          : null

        const cwd =
          pickStr(row, ['cwd', 'workdir', 'workspace_path', 'worktree_path', 'project_path']) ??
          (payload ? pickStr(payload, ['cwd', 'workdir', 'workspacePath', 'worktreePath']) : null) ??
          (chatPayload ? pickStr(chatPayload, ['cwd', 'workspacePath']) : null)
        if (!cwd || isCredentialPath(cwd)) continue

        const attr = addProjectPath(projectMap, cwd)
        const harnessId = normalizeHarnessId(
          pickStr(row, ['harness', 'agent', 'provider', 'backend', 'tool']) ??
            (payload ? pickStr(payload, ['harness', 'agent', 'provider']) : null),
        )
        const nativeSessionId =
          pickStr(row, [
            'native_session_id',
            'provider_session_id',
            'external_session_id',
            'cli_session_id',
            'vendor_session_id',
          ]) ??
          (payload
            ? pickStr(payload, ['nativeSessionId', 'providerSessionId', 'cliSessionId'])
            : null)
        const configDirRaw =
          pickStr(row, ['config_dir', 'config_home']) ??
          (payload ? pickStr(payload, ['configDir', 'configHome']) : null)
        const canonicalConfigDir =
          configDirRaw && !isCredentialPath(configDirRaw) ? canonicalizePath(configDirRaw) : null
        const title =
          pickStr(row, ['title', 'summary', 'name']) ??
          (chatState ? pickStr(chatState, ['title', 'summary']) : null) ??
          (payload ? pickStr(payload, ['title', 'summary']) : null) ??
          turnsBySession.get(recId)?.find((t) => t.role === 'user')?.text.slice(0, 80) ??
          `Orca session (${basename(cwd)})`
        const model =
          pickStr(row, ['model', 'model_id']) ??
          (payload ? pickStr(payload, ['model', 'modelId']) : null) ??
          undefined
        const turns = turnsBySession.get(recId)
        const tier = nativeSessionId ? 'A' : 'C'

        sessions.push({
          dedupeKey: makeSessionDedupeKey(harnessId, canonicalConfigDir, nativeSessionId, `orca:${recId}`),
          source: 'orca',
          harnessId,
          canonicalConfigDir,
          nativeSessionId,
          title,
          cwd: canonicalizePath(cwd),
          projectRoot: attr.projectRoot,
          externalWorktree: attr.isWorktree,
          ...(attr.branch ? { branch: attr.branch } : {}),
          tier,
          ...(model ? { model } : {}),
          createdAt: toIso(row.created_at),
          updatedAt: toIso(row.updated_at ?? row.last_active_at ?? row.created_at),
          turnCount: turns ? turns.length : undefined,
          ...(tier === 'C' && turns && turns.length > 0 ? { transcript: turns.slice(0, 200) } : {}),
        })
      }
    }
  } catch (err) {
    warnings.push({
      source: 'orca',
      code: 'session-journal-read-error',
      message: err instanceof Error ? err.message : String(err),
      path: dbPath,
    })
  } finally {
    handle?.cleanup()
  }
}

const MAX_TRANSCRIPT_TURNS = 200
const MAX_TRANSCRIPT_CHARS = 200_000

interface OrcaAutomationState {
  bots: unknown[]
  automations: unknown[]
}

interface OrcaWorkspaceIndex {
  repoPaths: Map<string, string>
  repoNames: Map<string, string>
  folderPaths: Map<string, string>
}

/** Claude and Codex file names for the sessions found under one config folder. */
function listNativeSessionFiles(harnessId: string, configDir: string): string[] {
  const root = join(configDir, harnessId === 'codex' ? 'sessions' : 'projects')
  try {
    return readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl'))
  } catch {
    return []
  }
}

function transcriptOf(
  db: DatabaseSync,
  sessionId: string,
  epoch: string | null,
): { turns: MigratedTranscriptTurn[]; count: number; omitted: number } {
  const where =
    "session_id = ? AND (? IS NULL OR epoch = ?) AND kind = 'message' " +
    "AND message_role IN ('user', 'assistant') AND hidden = 0 AND root = 1"
  const args = [sessionId, epoch, epoch]
  const count = Number(
    (db.prepare(`SELECT COUNT(*) AS n FROM journal_items WHERE ${where}`).get(...args) as { n: number }).n,
  )
  const rows = db
    .prepare(
      `SELECT message_role, payload_json FROM journal_items WHERE ${where} ` +
        'ORDER BY sequence DESC, sequence_index DESC, ordinal DESC LIMIT ?',
    )
    .all(...args, MAX_TRANSCRIPT_TURNS) as Array<{ message_role: string; payload_json: string | null }>

  // Newest first, so a long conversation keeps its latest turns.
  const turns: MigratedTranscriptTurn[] = []
  let chars = 0
  let omitted = 0
  for (const row of rows) {
    const item = tryParseJson(row.payload_json) as {
      body?: { blocks?: Array<{ type?: string; text?: unknown }> }
      observedAt?: unknown
    } | null
    const text = (item?.body?.blocks ?? [])
      .map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : ''))
      .join('\n')
      .trim()
    if (!text) continue
    if (detectSecretInText(text)) {
      omitted++
      continue
    }
    const clipped = text.slice(0, 8000)
    if (chars + clipped.length > MAX_TRANSCRIPT_CHARS) break
    chars += clipped.length
    const timestamp = toIso(item?.observedAt)
    turns.push({
      role: row.message_role === 'user' ? 'user' : 'assistant',
      text: clipped,
      ...(timestamp ? { timestamp } : {}),
    })
  }
  return { turns: turns.reverse(), count, omitted }
}

/** Reads `agent-session-domain.db`, where current Orca keeps its sessions and their messages. */
function scanSessionDomainDb(
  dbPath: string,
  roots: OrcaRoots,
  homeDir: string,
  index: OrcaWorkspaceIndex,
  projectMap: Map<string, MigratedProject>,
  sessions: MigratedSession[],
  skipped: SkippedItem[],
  warnings: MigrationWarning[],
): void {
  let handle: ReturnType<typeof openSqliteReadOnly> | null = null
  try {
    handle = openSqliteReadOnly(dbPath)
    const { db } = handle
    const tables = listTables(db)
    const chats = new Map<string, { epoch: string | null; lastActivityAt: unknown }>()
    if (tables.has('journal_chat_state')) {
      for (const row of db.prepare('SELECT * FROM journal_chat_state').all() as Array<
        Record<string, unknown>
      >) {
        chats.set(String(row.session_id), {
          epoch: row.epoch == null ? null : String(row.epoch),
          lastActivityAt: row.last_activity_at,
        })
      }
    }

    const nativeFiles = new Map<string, string[]>()
    const seenNativeIds = new Set<string>()
    let empty = 0
    const rows = db.prepare('SELECT session_id, record_json FROM agent_session_records').all() as Array<{
      session_id: string
      record_json: string
    }>
    for (const row of rows) {
      const record = tryParseJson(row.record_json) as {
        provider?: string
        location?: { workspaceId?: string; executionHostId?: string }
        accountHome?: { path?: string }
        providerHandleChain?: Array<{ handle?: Record<string, unknown> }>
        conversationName?: string
        options?: { model?: string }
        createdAt?: unknown
        updatedAt?: unknown
      } | null
      const label = `Orca session ${row.session_id}`
      const skip = (reason: string): void => {
        skipped.push({ source: 'orca', category: 'unsupported', label, reason })
      }
      if (!record) {
        skip('Session record is unreadable')
        continue
      }
      const host = record.location?.executionHostId
      if (host && host !== 'local') {
        skip('Sessions on other hosts are not migrated')
        continue
      }

      const workspaceId = record.location?.workspaceId ?? ''
      const separator = workspaceId.indexOf('::')
      const repoPath = separator > 0 ? index.repoPaths.get(workspaceId.slice(0, separator)) : undefined
      const rawCwd =
        separator > 0
          ? workspaceId.slice(separator + 2)
          : index.folderPaths.get(workspaceId.replace(/^folder:/, ''))
      if (!rawCwd || !isAbsolute(rawCwd) || isCredentialPath(rawCwd)) {
        skip('Session folder is no longer known to Orca')
        continue
      }
      const cwd = canonicalizePath(rawCwd)

      const harnessId = normalizeHarnessId(record.provider)
      const home = record.accountHome?.path
      // Homes inside Orca's own data folder are isolated account homes and are never exported.
      const canonicalConfigDir =
        home &&
        !isCredentialPath(home) &&
        !/[\\/]claude-profiles[\\/]/.test(home) &&
        !canonicalizePath(home).startsWith(roots.appDataDir + sep)
          ? canonicalizePath(home)
          : null

      const nativeIds = (record.providerHandleChain ?? [])
        .map((link) => link.handle?.sessionId ?? link.handle?.threadId ?? link.handle?.nativeId)
        .filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9._-]+$/.test(id))
        .reverse()
      // Kettu resumes a session from the harness's own file, so only offer that when it is there.
      let resumableId: string | undefined
      if (harnessId === 'claude-code' || harnessId === 'codex') {
        const configDir =
          canonicalConfigDir ?? join(homeDir, harnessId === 'codex' ? '.codex' : '.claude')
        const key = `${harnessId}:${configDir}`
        let files = nativeFiles.get(key)
        if (!files) nativeFiles.set(key, (files = listNativeSessionFiles(harnessId, configDir)))
        resumableId = nativeIds.find((id) =>
          files.some((f) =>
            harnessId === 'codex' ? f.endsWith(`-${id}.jsonl`) : basename(f) === `${id}.jsonl`,
          ),
        )
      }
      let nativeSessionId: string | null = resumableId ?? nativeIds[0] ?? null
      if (nativeSessionId && seenNativeIds.has(`${harnessId}:${nativeSessionId}`)) {
        nativeSessionId = null
        resumableId = undefined
      }
      const tier = resumableId ? 'A' : 'C'

      const chat = chats.get(row.session_id)
      const { turns, count, omitted } = tables.has('journal_items')
        ? transcriptOf(db, row.session_id, chat?.epoch ?? null)
        : { turns: [], count: 0, omitted: 0 }
      if (tier === 'C' && turns.length === 0) {
        empty++
        continue
      }
      if (tier === 'C' && omitted > 0) {
        skipped.push({
          source: 'orca',
          category: 'credential',
          label,
          reason: `${omitted} messages matched a secret pattern and were omitted`,
        })
      }
      if (nativeSessionId) seenNativeIds.add(`${harnessId}:${nativeSessionId}`)

      const exists = isDirectory(cwd)
      const attr = exists ? resolveGitAttribution(cwd) : null
      const projectRoot = repoPath ? canonicalizePath(repoPath) : (attr?.projectRoot ?? cwd)
      // Bot home folders belong to the Bot, not to the project list.
      if (isDirectory(projectRoot) && !projectRoot.startsWith(roots.botsDir + sep)) {
        addProjectPath(projectMap, projectRoot, index.repoNames.get(projectRoot))
        const project = projectMap.get(projectRoot)
        if (project && exists && cwd !== projectRoot && !project.worktreePaths.includes(cwd)) {
          project.worktreePaths.push(cwd)
        }
      }

      const name = record.conversationName?.trim()
      const title =
        (name && !detectSecretInText(name) ? name : undefined) ||
        turns.find((t) => t.role === 'user')?.text.slice(0, 80) ||
        `Orca session (${basename(cwd)})`
      const model = record.options?.model
      sessions.push({
        dedupeKey: makeSessionDedupeKey(
          harnessId,
          canonicalConfigDir,
          nativeSessionId,
          `orca:${row.session_id}`,
        ),
        source: 'orca',
        harnessId,
        canonicalConfigDir,
        nativeSessionId,
        title,
        cwd,
        projectRoot,
        externalWorktree: cwd !== projectRoot,
        ...(attr?.branch ? { branch: attr.branch } : {}),
        tier,
        ...(model ? { model } : {}),
        createdAt: toIso(record.createdAt),
        updatedAt: toIso(chat?.lastActivityAt ?? record.updatedAt),
        turnCount: count,
        ...(tier === 'C' ? { transcript: turns } : {}),
      })
    }
    if (empty > 0) {
      skipped.push({
        source: 'orca',
        category: 'unsupported',
        label: `${empty} empty sessions`,
        reason: 'Sessions with no messages and no resumable history are not migrated',
      })
    }
  } catch (err) {
    warnings.push({
      source: 'orca',
      code: 'session-domain-read-error',
      message: err instanceof Error ? err.message : String(err),
      path: dbPath,
    })
  } finally {
    handle?.cleanup()
  }
}

function scanOrcaWorkspaces(workspacesDir: string, projectMap: Map<string, MigratedProject>): void {
  if (!isDirectory(workspacesDir)) return
  let repoDirs: string[]
  try {
    repoDirs = readdirSync(workspacesDir)
  } catch {
    return
  }

  for (const repoEntry of repoDirs) {
    const repoFolder = join(workspacesDir, repoEntry)
    if (!isSafeSubpath(workspacesDir, repoFolder) || !isDirectory(repoFolder)) continue
    // Check if the first level itself is a worktree
    if (pathExists(join(repoFolder, '.git'))) {
      addProjectPath(projectMap, repoFolder)
      continue
    }
    let worktrees: string[]
    try {
      worktrees = readdirSync(repoFolder)
    } catch {
      continue
    }
    for (const wt of worktrees) {
      const wtPath = join(repoFolder, wt)
      if (!isSafeSubpath(workspacesDir, wtPath) || !isDirectory(wtPath)) continue
      if (pathExists(join(wtPath, '.git'))) {
        addProjectPath(projectMap, wtPath)
      }
    }
  }
}

function scanOrcaBots(
  botsDir: string,
  bots: MigratedBot[],
  skipped: SkippedItem[],
  warnings: MigrationWarning[],
): void {
  if (!isDirectory(botsDir)) return
  let entries: string[]
  try {
    entries = readdirSync(botsDir)
  } catch {
    return
  }

  for (const entry of entries) {
    if (entry.startsWith('.')) continue
    const botDir = join(botsDir, entry)
    if (!isSafeSubpath(botsDir, botDir)) {
      skipped.push({
        source: 'orca',
        category: 'symlink-escape',
        label: `Bot directory ${entry}`,
        reason: 'Symlink escapes the Orca bots directory',
        path: botDir,
      })
      continue
    }
    if (!isDirectory(botDir)) continue

    const soulPath = join(botDir, 'SOUL.md')
    const rolePath = join(botDir, 'ROLE.md')
    let roleMarkdown = ''
    if (isFile(soulPath) && isSafeSubpath(botDir, soulPath)) {
      roleMarkdown = safeReadText(soulPath) ?? ''
    } else if (isFile(rolePath) && isSafeSubpath(botDir, rolePath)) {
      roleMarkdown = safeReadText(rolePath) ?? ''
    }

    const secretInRole = roleMarkdown ? detectSecretInText(roleMarkdown) : null
    if (secretInRole) {
      skipped.push({
        source: 'orca',
        category: 'secret-memory',
        label: `${entry}/SOUL.md`,
        reason: `Skipped role prompt containing suspected secret (${secretInRole})`,
        path: soulPath,
      })
      roleMarkdown = ''
    }

    const memories: MigratedBotMemory[] = []
    const rootMemory = join(botDir, 'MEMORY.md')
    if (isFile(rootMemory) && isSafeSubpath(botDir, rootMemory)) {
      const content = safeReadText(rootMemory)
      if (content != null) {
        const hit = detectSecretInText(content)
        if (hit) {
          skipped.push({
            source: 'orca',
            category: 'secret-memory',
            label: `${entry}/MEMORY.md`,
            reason: `Skipped memory file containing suspected secret (${hit})`,
            path: rootMemory,
          })
        } else if (content.trim().length > 0) {
          memories.push({ filename: 'MEMORY.md', content })
        }
      }
    }

    const memoryDir = join(botDir, 'memory')
    if (isDirectory(memoryDir) && isSafeSubpath(botDir, memoryDir)) {
      try {
        for (const mf of readdirSync(memoryDir).sort()) {
          if (!mf.endsWith('.md')) continue
          const full = join(memoryDir, mf)
          if (!isSafeSubpath(botDir, full)) {
            skipped.push({
              source: 'orca',
              category: 'symlink-escape',
              label: `${entry}/memory/${mf}`,
              reason: 'Memory symlink escapes bot directory',
              path: full,
            })
            continue
          }
          const content = safeReadText(full)
          if (content == null) continue
          const hit = detectSecretInText(content)
          if (hit) {
            skipped.push({
              source: 'orca',
              category: 'secret-memory',
              label: `${entry}/memory/${mf}`,
              reason: `Skipped memory file containing suspected secret (${hit})`,
              path: full,
            })
          } else if (content.trim().length > 0) {
            memories.push({ filename: `memory/${mf}`, content })
          }
        }
      } catch (err) {
        warnings.push({
          source: 'orca',
          code: 'bot-memory-read-error',
          message: err instanceof Error ? err.message : String(err),
          path: memoryDir,
        })
      }
    }

    const skillRefs: string[] = []
    const skillsDir = join(botDir, '.agents', 'skills')
    if (isDirectory(skillsDir) && isSafeSubpath(botDir, skillsDir)) {
      try {
        for (const sk of readdirSync(skillsDir).sort()) {
          if (sk.startsWith('.')) continue
          const skPath = join(skillsDir, sk)
          if (isSafeSubpath(botDir, skPath)) {
            skillRefs.push(sk)
          }
        }
      } catch {
        // ignore unreadable skills dir
      }
    }

    const routines: MigratedBotRoutine[] = []
    for (const schedFile of ['schedules.json', 'routines.json', 'cron.json']) {
      const schedPath = join(botDir, schedFile)
      if (!isFile(schedPath) || !isSafeSubpath(botDir, schedPath)) continue
      const parsed = safeReadJson<unknown>(schedPath)
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).schedules)
          ? ((parsed as Record<string, unknown>).schedules as unknown[])
          : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const schedule = pickStr(rec, ['cron', 'schedule', 'expression'])
        if (!schedule) continue
        const name = pickStr(rec, ['name', 'title', 'id']) ?? `Schedule ${routines.length + 1}`
        const prompt = pickStr(rec, ['prompt', 'instruction', 'task']) ?? undefined
        if (prompt && detectSecretInText(prompt)) {
          skipped.push({
            source: 'orca',
            category: 'secret-memory',
            label: `${entry}/${schedFile} (${name})`,
            reason: 'Skipped routine prompt containing suspected secret',
          })
          continue
        }
        routines.push({ name, schedule, ...(prompt ? { prompt } : {}), enabled: false })
      }
    }

    // Skip empty folders that contain neither role nor memories nor skills
    if (!roleMarkdown && memories.length === 0 && skillRefs.length === 0 && routines.length === 0) {
      continue
    }

    const firstHeading = roleMarkdown.match(/^#\s+(.+)$/m)?.[1]?.trim()
    const descLine = roleMarkdown
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('#'))

    bots.push({
      id: `orca-bot:${slugify(entry)}`,
      source: 'orca',
      name: firstHeading || entry,
      handle: `@${slugify(entry)}`,
      ...(descLine ? { description: descLine.slice(0, 140) } : {}),
      roleMarkdown,
      memories,
      skillRefs,
      routines,
      sourcePath: botDir,
    })
  }
}

/** Current Orca keeps schedules in the profile state; a Bot's own are attached to that Bot. */
function addOrcaAutomations(
  state: OrcaAutomationState,
  bots: MigratedBot[],
  skipped: SkippedItem[],
): void {
  for (const item of state.automations) {
    if (!item || typeof item !== 'object') continue
    const automation = item as Record<string, unknown>
    const name = pickStr(automation, ['name', 'id']) ?? 'Unnamed'
    const skip = (category: SkippedItem['category'], reason: string): void => {
      skipped.push({ source: 'orca', category, label: `Automation ${name}`, reason })
    }
    const botId = (automation.bot as { botId?: unknown } | null | undefined)?.botId
    const record = state.bots.find(
      (b): b is Record<string, unknown> =>
        !!b && typeof b === 'object' && (b as Record<string, unknown>).id === botId,
    )
    const folder = record ? pickStr(record, ['folder']) : null
    const bot = folder ? bots.find((b) => basename(b.sourcePath) === folder) : undefined
    if (!bot) {
      skip('unsupported', 'Only schedules that belong to a migrated Bot are carried over')
      continue
    }
    const schedule = pickStr(automation, ['rrule'])
    // Orca stores either a cron expression or an RRULE here; Kettu only takes cron.
    if (!schedule || schedule.trim().split(/\s+/).length !== 5) {
      skip('unsupported', 'This schedule is not a cron expression')
      continue
    }
    const prompt = pickStr(automation, ['prompt']) ?? undefined
    if (detectSecretInText(`${name}\n${prompt ?? ''}`)) {
      skip('secret-memory', 'Skipped routine prompt containing suspected secret')
      continue
    }
    bot.routines.push({ name, schedule, ...(prompt ? { prompt } : {}), enabled: false })
  }
}

function scanOrcaRepoScripts(
  projectMap: Map<string, MigratedProject>,
  repoInitScripts: MigratedRepoInitScript[],
): void {
  for (const project of projectMap.values()) {
    for (const filename of ['orca.yaml', '.worktreeinclude']) {
      const filePath = join(project.path, filename)
      if (!isFile(filePath)) continue
      const content = safeReadText(filePath, 64 * 1024)
      if (!content) continue
      const preview = content
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#'))
        .slice(0, 4)
        .join(' · ')
        .slice(0, 240)
      repoInitScripts.push({
        source: 'orca',
        projectPath: project.path,
        filename,
        filePath,
        preview: preview || filename,
        defaultSelected: false,
      })
    }
  }
}

export function detectOrca(opts: AdapterScanOptions): AdapterScanResult['detected'] {
  const roots = resolveOrcaRoots(opts)
  const foundPaths = roots.inspectedPaths.filter((p) => pathExists(p))
  return {
    source: 'orca',
    label: 'Orca',
    detected: foundPaths.length > 0,
    inspectedPaths: roots.inspectedPaths,
    foundPaths,
    summaryHint: foundPaths.length > 0 ? 'Projects, worktree sessions, bots & memories' : undefined,
  }
}

export function scanOrca(opts: AdapterScanOptions): AdapterScanResult {
  const roots = resolveOrcaRoots(opts)
  const detected = detectOrca(opts)
  const projectMap = new Map<string, MigratedProject>()
  const sessions: MigratedSession[] = []
  const bots: MigratedBot[] = []
  const repoInitScripts: MigratedRepoInitScript[] = []
  const skipped: SkippedItem[] = []
  const warnings: MigrationWarning[] = []

  if (!detected.detected) {
    return { detected, projects: [], sessions, bots, repoInitScripts, skipped, warnings }
  }

  // Flag isolated credential homes explicitly so users see they were intentionally excluded
  for (const authDirName of ['codex-accounts', 'claude-accounts']) {
    const authPath = join(roots.appDataDir, authDirName)
    if (pathExists(authPath)) {
      skipped.push({
        source: 'orca',
        category: 'auth-home',
        label: `Isolated auth directory (${authDirName})`,
        reason: 'Account credentials and isolated CLI auth homes are never migrated',
        path: authPath,
      })
    }
  }

  const profileDb = join(resolveProfileDir(roots.appDataDir, skipped), 'profile-state.db')
  const index: OrcaWorkspaceIndex = { repoPaths: new Map(), repoNames: new Map(), folderPaths: new Map() }
  const automationState: OrcaAutomationState = { bots: [], automations: [] }
  const hiddenPaths = isFile(profileDb)
    ? scanProfileStateDb(profileDb, projectMap, skipped, warnings, index, automationState)
    : new Set<string>()

  const domainDb = join(roots.appDataDir, 'agent-session-domain.db')
  const journalDb = join(roots.appDataDir, 'agent-session-journal.db')
  if (isFile(domainDb)) {
    scanSessionDomainDb(
      domainDb,
      roots,
      opts.homeDir,
      index,
      projectMap,
      sessions,
      skipped,
      warnings,
    )
  } else if (isFile(journalDb)) {
    scanSessionJournalDb(journalDb, projectMap, sessions, skipped, warnings)
  }

  scanOrcaWorkspaces(roots.workspacesDir, projectMap)
  for (const path of hiddenPaths) {
    if (!sessions.some((s) => s.projectRoot === path)) projectMap.delete(path)
  }
  // Kettu adds a session's folder as a project, so a hidden one with history is not skipped.
  const listed = skipped.filter((s) => !s.label.startsWith('Project ') || !projectMap.has(s.path ?? ''))
  skipped.splice(0, skipped.length, ...listed)
  scanOrcaBots(roots.botsDir, bots, skipped, warnings)
  addOrcaAutomations(automationState, bots, skipped)
  scanOrcaRepoScripts(projectMap, repoInitScripts)

  return {
    detected,
    projects: [...projectMap.values()],
    sessions,
    bots,
    repoInitScripts,
    skipped,
    warnings,
  }
}
