import { readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AdapterScanOptions,
  AdapterScanResult,
  MigratedProject,
  MigratedSession,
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
  slugify,
} from '../fs-utils.js'
import { NativeSessions } from '../native-files.js'
import { detectSecretInText, isCredentialPath, isSafeSubpath } from '../security.js'
import { counted, TranscriptBuilder } from '../transcript.js'

interface PaseoRoots {
  rootDir: string
  projectsDir: string
  agentsDir: string
  inspectedPaths: string[]
}

function resolvePaseoRoots(opts: AdapterScanOptions): PaseoRoots {
  const rootDir = opts.sourceDir ? canonicalizePath(opts.sourceDir) : join(opts.homeDir, '.paseo')
  const projectsDir = join(rootDir, 'projects')
  const agentsDir = join(rootDir, 'agents')
  return {
    rootDir,
    projectsDir,
    agentsDir,
    inspectedPaths: [projectsDir, agentsDir],
  }
}

function pickStr(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return null
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function isArchivedOrDeleted(rec: Record<string, unknown>): boolean {
  return (
    pickStr(rec, ['archivedAt', 'deletedAt']) !== null ||
    rec.archived === true ||
    rec.deleted === true
  )
}

function unwrapPluginSessionId(raw: string): string {
  if (!raw.startsWith('plugin:')) return raw
  try {
    const parsed = asRecord(JSON.parse(raw.slice('plugin:'.length)))
    if (!parsed) return raw
    const data = asRecord(parsed.data)
    const nested = (data && pickStr(data, ['sessionId', 'threadId', 'id'])) ?? pickStr(parsed, ['sessionId', 'threadId'])
    return nested ?? raw
  } catch {
    return raw
  }
}

function extractNativeSessionId(rec: Record<string, unknown>): string | null {
  const direct = pickStr(rec, [
    'nativeSessionId',
    'providerSessionId',
    'externalSessionId',
    'cliSessionId',
    'sessionId',
  ])
  if (direct) return unwrapPluginSessionId(direct)

  const persistence = asRecord(rec.persistence)
  const persMeta = persistence ? asRecord(persistence.metadata) : null
  const ppp = persMeta ? asRecord(persMeta.pluginProviderPersistence) : null
  const pppData = ppp ? asRecord(ppp.data) : null
  if (pppData) {
    const fromPlugin = pickStr(pppData, ['sessionId', 'threadId'])
    if (fromPlugin) return fromPlugin
  }

  const runtimeInfo = asRecord(rec.runtimeInfo)
  const topMeta = asRecord(rec.metadata)
  const candidates = [
    persistence ? pickStr(persistence, ['nativeHandle', 'sessionId']) : null,
    persMeta ? pickStr(persMeta, ['threadId', 'sessionId']) : null,
    runtimeInfo ? pickStr(runtimeInfo, ['sessionId', 'threadId']) : null,
    topMeta ? pickStr(topMeta, ['sessionId', 'threadId']) : null,
  ]
  for (const c of candidates) {
    if (c) return unwrapPluginSessionId(c)
  }
  return null
}

function extractModel(rec: Record<string, unknown>): string | undefined {
  const config = asRecord(rec.config)
  const runtimeInfo = asRecord(rec.runtimeInfo)
  const persistence = asRecord(rec.persistence)
  const persMeta = persistence ? asRecord(persistence.metadata) : null
  return (
    pickStr(rec, ['model', 'modelId']) ??
    (config ? pickStr(config, ['model', 'modelId']) : null) ??
    (runtimeInfo ? pickStr(runtimeInfo, ['model', 'modelId']) : null) ??
    (persMeta ? pickStr(persMeta, ['model', 'modelId']) : null) ??
    undefined
  )
}

function extractProvider(rec: Record<string, unknown>): string | null {
  const runtimeInfo = asRecord(rec.runtimeInfo)
  const persistence = asRecord(rec.persistence)
  return (
    pickStr(rec, ['harness', 'provider', 'agent', 'agentType', 'cli']) ??
    (runtimeInfo ? pickStr(runtimeInfo, ['provider', 'harness']) : null) ??
    (persistence ? pickStr(persistence, ['provider', 'harness']) : null)
  )
}

function asRecords(parsed: unknown, preferredArrayKeys: string[]): Array<Record<string, unknown>> {
  if (Array.isArray(parsed)) {
    return parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
  }
  if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>
    for (const k of preferredArrayKeys) {
      if (Array.isArray(rec[k])) {
        return (rec[k] as unknown[]).filter(
          (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'),
        )
      }
    }
    // Keyed object map: { "proj-1": { path: ... } }
    return Object.entries(rec)
      .filter(([, v]) => Boolean(v && typeof v === 'object' && !Array.isArray(v)))
      .map(([id, v]) => ({ id, ...(v as Record<string, unknown>) }))
  }
  return []
}

function registerProject(
  projectMap: Map<string, MigratedProject>,
  candidatePath: string,
  preferredName?: string,
): { projectRoot: string; isWorktree: boolean; branch?: string } {
  const attr = resolveGitAttribution(candidatePath)
  const root = attr.projectRoot
  let proj = projectMap.get(root)
  if (!proj) {
    proj = {
      id: `paseo:${slugify(basename(root))}:${projectMap.size + 1}`,
      source: 'paseo',
      name: preferredName?.trim() || basename(root) || root,
      path: root,
      worktreePaths: [],
      ...(attr.branch && !attr.isWorktree ? { defaultBranch: attr.branch } : {}),
    }
    projectMap.set(root, proj)
  }
  const canonicalCandidate = canonicalizePath(candidatePath)
  if (attr.isWorktree && canonicalCandidate !== root && !proj.worktreePaths.includes(canonicalCandidate)) {
    proj.worktreePaths.push(canonicalCandidate)
  }
  return attr
}

function scanObjectForCredentials(
  obj: Record<string, unknown>,
  labelPrefix: string,
  skipped: SkippedItem[],
): void {
  for (const [k, v] of Object.entries(obj)) {
    const lower = k.toLowerCase()
    if (
      (lower.includes('apikey') ||
        lower.includes('api_key') ||
        lower.includes('token') ||
        lower.includes('secret') ||
        lower.includes('password')) &&
      typeof v === 'string' &&
      v.trim().length > 0
    ) {
      skipped.push({
        source: 'paseo',
        category: 'credential',
        label: `${labelPrefix} (${k})`,
        reason: 'Credentials and API keys are never migrated',
      })
    }
  }
}

/** `paseo.db`: the history of each agent, and from Paseo 0.23 the agents themselves. */
class PaseoDatabase {
  private readonly tables: Set<string>

  constructor(private readonly db: DatabaseSync) {
    this.tables = listTables(db)
  }

  agents(): Array<Record<string, unknown>> {
    if (!this.tables.has('agents') || !listColumns(this.db, 'agents').has('record_json')) return []
    const records: Array<Record<string, unknown>> = []
    for (const row of this.db.prepare('SELECT record_json FROM agents').iterate() as Iterable<{
      record_json: string
    }>) {
      try {
        const parsed = asRecord(JSON.parse(row.record_json))
        if (parsed) records.push(parsed)
      } catch {
        // One unreadable record does not hold the others back.
      }
    }
    return records
  }

  /** Adds the agent's own messages, the newest first. A streamed reply is kept in chunks. */
  readHistory(agentId: string, transcript: TranscriptBuilder): void {
    if (!['timeline_scopes', 'timeline_rows', 'timeline_text'].every((t) => this.tables.has(t))) return
    const scope = this.db
      .prepare('SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL')
      .get(agentId) as { id: number } | undefined
    if (!scope) return
    const chunks = this.db.prepare(
      'SELECT text_json FROM timeline_text WHERE scope_id = ? AND seq_start = ? ORDER BY seq',
    )
    const rows = this.db
      .prepare(
        'SELECT seq_start, item_type, row FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ' +
          "AND item_type IN ('user_message', 'assistant_message') ORDER BY seq_start DESC",
      )
      .iterate(scope.id) as Iterable<{ seq_start: number; item_type: string; row: string }>
    for (const row of rows) {
      const parsed = asRecord(JSON.parse(row.row))
      const item = asRecord(parsed?.item)
      const own = item && typeof item.text === 'string' ? item.text : ''
      const text =
        own ||
        (chunks.all(scope.id, row.seq_start) as Array<{ text_json: string }>)
          .map((chunk) => String(JSON.parse(chunk.text_json)))
          .join('')
      const role = row.item_type === 'user_message' ? 'user' : 'assistant'
      const at = parsed ? (pickStr(parsed, ['timestamp']) ?? undefined) : undefined
      if (!transcript.addOlder(role, text, at)) return
    }
  }
}

export function detectPaseo(opts: AdapterScanOptions): AdapterScanResult['detected'] {
  const roots = resolvePaseoRoots(opts)
  const foundPaths = roots.inspectedPaths.filter((p) => pathExists(p))
  if (foundPaths.length === 0 && isDirectory(roots.rootDir)) {
    foundPaths.push(roots.rootDir)
  }
  return {
    source: 'paseo',
    label: 'Paseo',
    detected: foundPaths.length > 0,
    inspectedPaths: roots.inspectedPaths,
    foundPaths,
    summaryHint: foundPaths.length > 0 ? 'Projects, workspaces & agent sessions' : undefined,
  }
}

export function scanPaseo(opts: AdapterScanOptions): AdapterScanResult {
  const roots = resolvePaseoRoots(opts)
  const detected = detectPaseo(opts)
  const projectMap = new Map<string, MigratedProject>()
  const sessions: MigratedSession[] = []
  const skipped: SkippedItem[] = []
  const warnings: MigrationWarning[] = []

  if (!detected.detected) {
    return { detected, projects: [], sessions, bots: [], repoInitScripts: [], skipped, warnings }
  }

  for (const credName of ['auth.json', 'credentials.json', 'tokens.json']) {
    const credPath = join(roots.rootDir, credName)
    if (pathExists(credPath)) {
      skipped.push({
        source: 'paseo',
        category: 'credential',
        label: `Paseo credential file (${credName})`,
        reason: 'Account credentials and tokens are never migrated',
        path: credPath,
      })
    }
  }

  const activeProjectIds = new Set<string>()
  let hasProjectIds = false
  const projectsFile = join(roots.projectsDir, 'projects.json')
  if (isFile(projectsFile) && isSafeSubpath(roots.rootDir, projectsFile)) {
    const parsed = safeReadJson(projectsFile)
    if (parsed == null) {
      warnings.push({
        source: 'paseo',
        code: 'projects-json-invalid',
        message: 'Could not parse projects.json',
        path: projectsFile,
      })
    } else {
      for (const rec of asRecords(parsed, ['projects', 'items'])) {
        const projectId = pickStr(rec, ['projectId', 'id'])
        if (projectId) hasProjectIds = true
        if (isArchivedOrDeleted(rec)) continue
        if (projectId) activeProjectIds.add(projectId)
        const p = pickStr(rec, ['path', 'rootPath', 'repoPath', 'directory', 'cwd'])
        const name = pickStr(rec, ['customName', 'displayName', 'name', 'title']) ?? undefined
        if (p && !isCredentialPath(p)) {
          registerProject(projectMap, p, name)
        }
      }
    }
  }

  const wsV2File = join(roots.projectsDir, 'workspaces.v2.json')
  const wsLegacyFile = join(roots.projectsDir, 'workspaces.json')
  const workspacesFile = isFile(wsV2File) ? wsV2File : isFile(wsLegacyFile) ? wsLegacyFile : null
  if (workspacesFile && isSafeSubpath(roots.rootDir, workspacesFile)) {
    const parsed = safeReadJson(workspacesFile)
    if (parsed == null) {
      warnings.push({
        source: 'paseo',
        code: 'workspaces-json-invalid',
        message: `Could not parse ${basename(workspacesFile)}`,
        path: workspacesFile,
      })
    } else {
      for (const rec of asRecords(parsed, ['workspaces', 'items'])) {
        if (isArchivedOrDeleted(rec)) continue
        const wsProjectId = pickStr(rec, ['projectId'])
        if (wsProjectId && hasProjectIds && !activeProjectIds.has(wsProjectId)) {
          continue
        }
        const p = pickStr(rec, ['cwd', 'path', 'worktreePath', 'workspacePath', 'directory'])
        const branchName = pickStr(rec, ['branch'])
        const rawName = pickStr(rec, ['name', 'title']) ?? undefined
        const name = rawName && rawName !== branchName ? rawName : undefined
        if (p && !isCredentialPath(p)) {
          registerProject(projectMap, p, name)
        }
      }
    }
  }

  const dbPath = join(roots.rootDir, 'paseo.db')
  let handle: ReturnType<typeof openSqliteReadOnly> | null = null
  let database: PaseoDatabase | null = null
  const databaseFailed = (err: unknown): void => {
    warnings.push({
      source: 'paseo',
      code: 'paseo-db-read-error',
      message: err instanceof Error ? err.message : String(err),
      path: dbPath,
    })
  }
  if (isFile(dbPath) && isSafeSubpath(roots.rootDir, dbPath)) {
    try {
      handle = openSqliteReadOnly(dbPath)
      database = new PaseoDatabase(handle.db)
    } catch (err) {
      databaseFailed(err)
    }
  }

  const native = new NativeSessions(opts.homeDir)
  const seenAgents = new Set<string>()
  let withoutHistory = 0
  const addAgent = (rec: Record<string, unknown>, groupName: string, label: string): void => {
    if (rec.internal === true || pickStr(rec, ['deletedAt']) !== null || rec.deleted === true) return
    const agentId = pickStr(rec, ['id', 'agentId'])
    if (agentId) {
      if (seenAgents.has(agentId)) return
      seenAgents.add(agentId)
    }
    scanObjectForCredentials(rec, label, skipped)
    const cwd = pickStr(rec, ['cwd', 'workingDirectory', 'workspacePath', 'worktreePath', 'projectPath'])
    if (!cwd || isCredentialPath(cwd)) return

    const harnessId = normalizeHarnessId(extractProvider(rec) ?? groupName)
    const nativeSessionId = extractNativeSessionId(rec)
    const configDirRaw = pickStr(rec, ['configDir', 'configHome'])
    const canonicalConfigDir =
      configDirRaw && !isCredentialPath(configDirRaw) ? canonicalizePath(configDirRaw) : null

    // Kettu resumes a session from the harness's own record. `null`: it cannot be looked up here.
    const recorded = nativeSessionId
      ? native.has(harnessId, canonicalConfigDir, nativeSessionId)
      : false
    const transcript = new TranscriptBuilder()
    if (recorded !== true) {
      const messages = Array.isArray(rec.messages) ? [...rec.messages].reverse() : []
      for (const message of messages) {
        const m = asRecord(message)
        const author = m ? (pickStr(m, ['role', 'author']) ?? '').toLowerCase() : ''
        const text = m ? pickStr(m, ['text', 'content', 'message']) : null
        const role = ['user', 'human'].includes(author)
          ? 'user'
          : ['assistant', 'agent'].includes(author)
            ? 'assistant'
            : null
        if (role && text && !transcript.addOlder(role, text)) break
      }
      if (agentId && database && transcript.turns().length === 0) {
        try {
          database.readHistory(agentId, transcript)
        } catch (err) {
          databaseFailed(err)
          database = null
        }
      }
    }
    const turns = transcript.turns()
    const resumable = recorded === true || (recorded === null && turns.length === 0)
    if (!resumable && turns.length === 0) {
      withoutHistory++
      return
    }
    if (transcript.omitted > 0) {
      skipped.push({
        source: 'paseo',
        category: 'credential',
        label,
        reason: `${transcript.omitted} messages matched a secret pattern and were omitted`,
      })
    }

    const attr = resolveGitAttribution(cwd)
    if (isDirectory(attr.projectRoot)) registerProject(projectMap, cwd)
    const storedTitle =
      pickStr(rec, ['title', 'name', 'summary']) ?? pickStr(asRecord(rec.config) ?? {}, ['title'])
    const title =
      (storedTitle && !detectSecretInText(storedTitle) ? storedTitle : null) ??
      turns.find((t) => t.role === 'user')?.text.slice(0, 80) ??
      `Paseo session (${basename(cwd)})`
    const model = extractModel(rec)
    const branch = pickStr(rec, ['branch', 'gitBranch']) ?? attr.branch
    sessions.push({
      dedupeKey: makeSessionDedupeKey(
        harnessId,
        canonicalConfigDir,
        nativeSessionId,
        `paseo:${agentId ?? `${label}:${sessions.length}`}`,
      ),
      source: 'paseo',
      harnessId,
      canonicalConfigDir,
      nativeSessionId,
      title,
      cwd: canonicalizePath(cwd),
      projectRoot: attr.projectRoot,
      externalWorktree: attr.isWorktree,
      ...(branch ? { branch } : {}),
      tier: resumable ? 'A' : 'C',
      ...(model ? { model } : {}),
      createdAt: pickStr(rec, ['createdAt', 'created_at']) ?? undefined,
      updatedAt:
        pickStr(rec, ['updatedAt', 'updated_at', 'lastActivityAt', 'lastUserMessageAt', 'lastActiveAt']) ??
        undefined,
      ...(resumable ? {} : { turnCount: turns.length, transcript: turns }),
    })
  }

  try {
    // Once Paseo has moved its agents into the database, that is where the current ones are.
    if (database) {
      try {
        for (const rec of database.agents()) addAgent(rec, 'default', `Agent ${pickStr(rec, ['id']) ?? ''}`)
      } catch (err) {
        databaseFailed(err)
      }
    }

    // Before that, ~/.paseo/agents/<group>/*.json
    if (isDirectory(roots.agentsDir) && isSafeSubpath(roots.rootDir, roots.agentsDir)) {
      const visitAgentJson = (filePath: string, groupName: string): void => {
        if (!isSafeSubpath(roots.agentsDir, filePath)) {
          skipped.push({
            source: 'paseo',
            category: 'symlink-escape',
            label: filePath,
            reason: 'Symlink escapes Paseo agents directory',
            path: filePath,
          })
          return
        }
        const parsed = safeReadJson(filePath)
        for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
          const rec = asRecord(item)
          if (rec) addAgent(rec, groupName, `agents/${groupName}/${basename(filePath)}`)
        }
      }

      try {
        for (const entry of readdirSync(roots.agentsDir).sort()) {
          const entryPath = join(roots.agentsDir, entry)
          if (!isSafeSubpath(roots.agentsDir, entryPath)) continue
          if (isFile(entryPath) && entry.endsWith('.json')) {
            visitAgentJson(entryPath, 'default')
          } else if (isDirectory(entryPath)) {
            for (const sub of readdirSync(entryPath).sort()) {
              if (!sub.endsWith('.json')) continue
              visitAgentJson(join(entryPath, sub), entry)
            }
          }
        }
      } catch (err) {
        warnings.push({
          source: 'paseo',
          code: 'agents-dir-read-error',
          message: err instanceof Error ? err.message : String(err),
          path: roots.agentsDir,
        })
      }
    }
  } finally {
    handle?.cleanup()
  }
  const leftOut = (count: number, reason: string): void => {
    if (count > 0) {
      skipped.push({ source: 'paseo', category: 'unsupported', label: counted(count, 'session'), reason })
    }
  }
  leftOut(withoutHistory, 'Their history is no longer on this computer')

  return {
    detected,
    projects: [...projectMap.values()],
    sessions,
    bots: [],
    repoInitScripts: [],
    skipped,
    warnings,
  }
}
