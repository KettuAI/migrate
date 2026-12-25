import { readdirSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AdapterScanOptions,
  AdapterScanResult,
  MigratedProject,
  MigratedRepoInitScript,
  MigratedSession,
  MigrationWarning,
  SkippedItem,
} from '../contract.js'
import {
  canonicalizePath,
  isDirectory,
  isFile,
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
import { defaultConfigDir, NativeSessions } from '../native-files.js'
import { detectSecretInText, isCredentialPath, isSafeSubpath } from '../security.js'
import { counted, NO_HISTORY, omittedReason, TranscriptBuilder, typedText, usableTitle } from '../transcript.js'

type Row = Record<string, unknown>

interface T3Roots {
  rootDir: string
  userdataDir: string
  worktreesDir: string
  inspectedPaths: string[]
}

/** One conversation, whichever version of T3 Code stored it. */
interface T3Thread {
  id: string
  projectId: string | null
  title: string | null
  worktreePath: string | null
  branch: string | null
  driver: string | null
  instanceId: string | null
  nativeId: string | null
  model: string | null
  createdAt?: string
  updatedAt?: string
}

interface T3Store {
  threads: T3Thread[]
  /** Its user and assistant messages, the newest first. */
  messagesOf: (threadId: string) => Iterable<{ role: string; text: unknown; at?: string }>
  countOf: (threadId: string) => number
}

/** What the user asked first, for a conversation without a title of its own. */
function firstPrompt(newestFirst: ReturnType<T3Store['messagesOf']>): string | null {
  let first: string | null = null
  for (const { role, text } of newestFirst) {
    const typed = role === 'user' && typeof text === 'string' ? typedText(text) : ''
    if (typed && !detectSecretInText(typed)) first = typed
  }
  return first
}

function resolveT3Roots(opts: AdapterScanOptions): T3Roots {
  const rootDir = opts.sourceDir ? canonicalizePath(opts.sourceDir) : join(opts.homeDir, '.t3')
  const userdataDir = join(rootDir, 'userdata')
  const worktreesDir = join(rootDir, 'worktrees')
  return { rootDir, userdataDir, worktreesDir, inspectedPaths: [userdataDir, worktreesDir] }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function record(value: unknown): Row {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return {}
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Row) : {}
}

function all(db: DatabaseSync, sql: string): Row[] {
  return db.prepare(sql).all() as Row[]
}

function countByThread(db: DatabaseSync, table: string): (threadId: string) => number {
  const counts = new Map(
    all(
      db,
      `SELECT thread_id, COUNT(*) AS n FROM ${table} WHERE role IN ('user', 'assistant') GROUP BY thread_id`,
    ).map((row) => [String(row.thread_id), Number(row.n)]),
  )
  return (threadId) => counts.get(threadId) ?? 0
}

/** T3 Code 0.1 and later: `statev2.sqlite`, where most of a row is JSON in `payload_json`. */
function readV2(db: DatabaseSync, tables: Set<string>): T3Store | null {
  if (!tables.has('orchestration_v2_projection_threads')) return null
  const nativeIds = new Map<string, string>()
  if (tables.has('orchestration_v2_projection_provider_threads')) {
    for (const row of all(
      db,
      'SELECT provider_thread_id, payload_json FROM orchestration_v2_projection_provider_threads',
    )) {
      const nativeId = str(record(record(row.payload_json).nativeThreadRef).nativeId)
      if (nativeId) nativeIds.set(String(row.provider_thread_id), nativeId)
    }
  }
  const threads = all(
    db,
    'SELECT * FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL',
  ).map((row): T3Thread => {
    const payload = record(row.payload_json)
    const active = str(row.active_provider_thread_id) ?? str(payload.activeProviderThreadId)
    return {
      id: String(row.thread_id),
      projectId: str(row.project_id),
      title: str(row.title),
      worktreePath: str(payload.worktreePath),
      branch: str(payload.branch),
      driver: str(row.default_provider),
      instanceId: str(row.provider_instance_id) ?? str(payload.providerInstanceId),
      nativeId: active ? (nativeIds.get(active) ?? null) : null,
      model: str(record(payload.modelSelection).model),
      createdAt: str(row.created_at) ?? undefined,
      updatedAt: str(row.updated_at) ?? undefined,
    }
  })
  const table = 'orchestration_v2_projection_messages'
  if (!tables.has(table)) return { threads, messagesOf: () => [], countOf: () => 0 }
  const messages = db.prepare(
    `SELECT role, created_at, payload_json FROM ${table} WHERE thread_id = ? ` +
      "AND role IN ('user', 'assistant') ORDER BY created_at DESC, message_id DESC",
  )
  return {
    threads,
    countOf: countByThread(db, table),
    *messagesOf(threadId) {
      for (const row of messages.iterate(threadId) as Iterable<Row>) {
        yield {
          role: String(row.role),
          text: record(row.payload_json).text,
          at: str(row.created_at) ?? undefined,
        }
      }
    },
  }
}

/** T3 Code before that: `state.sqlite`. A fresh `statev2.sqlite` holds a copy of these tables. */
function readV1(db: DatabaseSync, tables: Set<string>): T3Store | null {
  if (!tables.has('projection_threads')) return null
  const byThread = (table: string): Map<string, Row> =>
    new Map(
      tables.has(table)
        ? all(db, `SELECT * FROM ${table}`).map((row) => [String(row.thread_id), row])
        : [],
    )
  const threadSessions = byThread('projection_thread_sessions')
  const runtimes = byThread('provider_session_runtime')
  const threads = all(db, 'SELECT * FROM projection_threads')
    .filter((row) => row.deleted_at == null)
    .map((row): T3Thread => {
      const id = String(row.thread_id)
      const session = threadSessions.get(id) ?? {}
      const runtime = runtimes.get(id) ?? {}
      const selection = record(row.model_selection_json)
      const driver =
        str(runtime.provider_name) ?? str(session.provider_name) ?? str(selection.provider)
      // Claude's cursor has T3 Code's own thread id beside `resume`; for the others it is theirs.
      const cursor = record(runtime.resume_cursor_json)
      const nativeId =
        normalizeHarnessId(driver) === 'claude-code'
          ? str(cursor.resume)
          : (str(cursor.threadId) ?? str(cursor.sessionId) ?? str(session.provider_thread_id))
      return {
        id,
        projectId: str(row.project_id),
        title: str(row.title),
        worktreePath: str(row.worktree_path),
        branch: str(row.branch),
        driver: driver ?? str(selection.instanceId),
        instanceId: str(runtime.provider_instance_id) ?? str(selection.instanceId),
        nativeId,
        model: str(selection.model) ?? str(row.model),
        createdAt: str(row.created_at) ?? undefined,
        updatedAt: str(row.updated_at) ?? undefined,
      }
    })
  const table = 'projection_thread_messages'
  if (!tables.has(table)) return { threads, messagesOf: () => [], countOf: () => 0 }
  const messages = db.prepare(
    `SELECT role, text, created_at FROM ${table} WHERE thread_id = ? ` +
      "AND role IN ('user', 'assistant') ORDER BY created_at DESC, message_id DESC",
  )
  return {
    threads,
    countOf: countByThread(db, table),
    *messagesOf(threadId) {
      for (const row of messages.iterate(threadId) as Iterable<Row>) {
        yield { role: String(row.role), text: row.text, at: str(row.created_at) ?? undefined }
      }
    },
  }
}

/**
 * The config folder of each provider the user set one for. Only that path is read from the
 * settings, never the keys that can be beside it.
 */
function readInstanceHomes(userdataDir: string, homeDir: string): Map<string, string> {
  const homes = new Map<string, string>()
  const settings = record(safeReadJson(join(userdataDir, 'settings.json')))
  const add = (id: string, driver: string | null, config: Row, environment: unknown): void => {
    const harnessId = normalizeHarnessId(driver)
    const variable = harnessId === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'
    const fromEnvironment = Array.isArray(environment)
      ? environment.map(record).find((entry) => entry.name === variable && entry.sensitive !== true)
      : undefined
    const raw = str(config.homePath) ?? str(fromEnvironment?.value)
    if (!raw) return
    const expanded = /^~(?=$|[\\/])/.test(raw) ? join(homeDir, raw.slice(1)) : raw
    if (!isAbsolute(expanded) || isCredentialPath(expanded)) return
    const home = canonicalizePath(resolve(expanded))
    const own = defaultConfigDir(harnessId, homeDir)
    if (!own || home !== canonicalizePath(own)) homes.set(id, home)
  }
  for (const [driver, config] of Object.entries(record(settings.providers))) {
    add(driver, driver, record(config), undefined)
  }
  for (const [id, value] of Object.entries(record(settings.providerInstances))) {
    const instance = record(value)
    add(id, str(instance.driver), record(instance.config), instance.environment)
  }
  return homes
}

function registerProject(
  projectMap: Map<string, MigratedProject>,
  candidatePath: string,
  preferredName?: string,
): { projectRoot: string; isWorktree: boolean; branch?: string } {
  let attr = resolveGitAttribution(candidatePath)
  const own = canonicalizePath(candidatePath)
  // A project the user added inside some other repository keeps its own folder.
  if (preferredName && !attr.isWorktree && attr.projectRoot !== own) {
    attr = { projectRoot: own, isWorktree: false }
  }
  const root = attr.projectRoot
  let project = projectMap.get(root)
  if (!project) {
    project = {
      id: `t3:${slugify(basename(root))}:${projectMap.size + 1}`,
      source: 't3',
      name: preferredName?.trim() || basename(root) || root,
      path: root,
      worktreePaths: [],
      ...(attr.branch && !attr.isWorktree ? { defaultBranch: attr.branch } : {}),
    }
    projectMap.set(root, project)
  }
  if (attr.isWorktree && own !== root && !project.worktreePaths.includes(own)) {
    project.worktreePaths.push(own)
  }
  return attr
}

function scanT3Database(
  dbPath: string,
  roots: T3Roots,
  homeDir: string,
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
    const v2 = readV2(db, tables)
    const store = v2 && v2.threads.length > 0 ? v2 : (readV1(db, tables) ?? v2)
    if (!store || !tables.has('projection_projects')) {
      warnings.push({
        source: 't3',
        code: 't3-schema-unknown',
        message: 'This version of T3 Code stores its data in a way that is not supported yet',
        path: dbPath,
      })
    }

    const projectPaths = new Map<string, string>()
    const skip = (label: string, reason: string, path?: string): void => {
      skipped.push({
        source: 't3',
        category: 'unsupported',
        label,
        reason,
        ...(path ? { path } : {}),
      })
    }
    if (tables.has('projection_projects')) {
      for (const row of all(db, 'SELECT * FROM projection_projects')) {
        const path = str(row.workspace_root)
        if (row.deleted_at != null || !path || !isAbsolute(path) || isCredentialPath(path)) continue
        projectPaths.set(String(row.project_id), canonicalizePath(path))
        const name = str(row.title) ?? basename(path)
        if (isDirectory(path)) registerProject(projectMap, path, name)
        else skip(`Project ${name}`, 'Project folder no longer exists', path)
      }
    }
    if (!store) return

    const homes = readInstanceHomes(roots.userdataDir, homeDir)
    const native = new NativeSessions(homeDir)
    let withoutFolder = 0
    let empty = 0
    for (const thread of store.threads) {
      const projectPath = thread.projectId ? projectPaths.get(thread.projectId) : undefined
      const worktree =
        thread.worktreePath && isAbsolute(thread.worktreePath) ? thread.worktreePath : undefined
      const rawCwd = worktree ?? projectPath
      if (!rawCwd || isCredentialPath(rawCwd)) {
        withoutFolder++
        continue
      }
      const cwd = canonicalizePath(rawCwd)

      const harnessId = normalizeHarnessId(thread.driver)
      const configDir =
        (thread.instanceId ? homes.get(thread.instanceId) : undefined) ??
        (thread.driver ? homes.get(thread.driver) : undefined) ??
        null
      // Kettu resumes a session from the harness's own record, so only offer that when it is there.
      const resumable =
        thread.nativeId !== null && native.has(harnessId, configDir, thread.nativeId) === true
      const transcript = new TranscriptBuilder()
      if (!resumable) {
        for (const message of store.messagesOf(thread.id)) {
          if (typeof message.text !== 'string') continue
          const role = message.role === 'user' ? 'user' : 'assistant'
          if (!transcript.addOlder(role, message.text, message.at)) break
        }
      }
      const turns = transcript.turns()
      if (!resumable && turns.length === 0) {
        empty++
        continue
      }
      if (transcript.omitted > 0) {
        skipped.push({
          source: 't3',
          category: 'credential',
          label: `T3 thread ${thread.id}`,
          reason: omittedReason(transcript.omitted),
        })
      }

      // A folder that is gone still belongs to the repository around it, when there is one.
      const attr = resolveGitAttribution(cwd)
      const isWorktree = attr.isWorktree || (worktree !== undefined && cwd !== projectPath)
      const projectRoot =
        projectPath && isDirectory(projectPath) ? projectPath : canonicalizePath(attr.projectRoot)
      if (isDirectory(projectRoot)) {
        registerProject(projectMap, projectRoot, projectRoot === projectPath ? undefined : basename(projectRoot))
        const project = projectMap.get(projectRoot)
        if (project && isWorktree && isDirectory(cwd) && !project.worktreePaths.includes(cwd)) {
          project.worktreePaths.push(cwd)
        }
      }
      const branch = thread.branch ?? attr.branch
      sessions.push({
        dedupeKey: makeSessionDedupeKey(harnessId, configDir, thread.nativeId, `t3:${thread.id}`),
        source: 't3',
        harnessId,
        canonicalConfigDir: configDir,
        nativeSessionId: thread.nativeId,
        title:
          usableTitle(thread.title) ??
          firstPrompt(store.messagesOf(thread.id))?.slice(0, 80) ??
          `T3 thread (${basename(cwd)})`,
        cwd,
        projectRoot,
        externalWorktree: isWorktree,
        ...(branch ? { branch } : {}),
        tier: resumable ? 'A' : 'C',
        ...(thread.model ? { model: thread.model } : {}),
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt ?? thread.createdAt,
        turnCount: store.countOf(thread.id),
        ...(resumable ? {} : { transcript: turns }),
      })
    }
    if (withoutFolder > 0) skip(counted(withoutFolder, 'session'), 'T3 Code no longer knows their folder')
    if (empty > 0) {
      skip(counted(empty, 'empty session'), NO_HISTORY)
    }
  } catch (err) {
    warnings.push({
      source: 't3',
      code: 't3-sqlite-read-error',
      message: err instanceof Error ? err.message : String(err),
      path: dbPath,
    })
  } finally {
    handle?.cleanup()
  }
}

function scanT3Worktrees(worktreesDir: string, projectMap: Map<string, MigratedProject>): void {
  if (!isDirectory(worktreesDir)) return
  let repoDirs: string[]
  try {
    repoDirs = readdirSync(worktreesDir)
  } catch {
    return
  }

  for (const repoEntry of repoDirs) {
    const repoFolder = join(worktreesDir, repoEntry)
    if (!isSafeSubpath(worktreesDir, repoFolder) || !isDirectory(repoFolder)) continue
    if (pathExists(join(repoFolder, '.git'))) {
      registerProject(projectMap, repoFolder)
      continue
    }
    let children: string[]
    try {
      children = readdirSync(repoFolder)
    } catch {
      continue
    }
    for (const child of children) {
      const wtPath = join(repoFolder, child)
      if (!isSafeSubpath(worktreesDir, wtPath) || !isDirectory(wtPath)) continue
      if (pathExists(join(wtPath, '.git'))) registerProject(projectMap, wtPath)
    }
  }
}

export function detectT3(opts: AdapterScanOptions): AdapterScanResult['detected'] {
  const roots = resolveT3Roots(opts)
  const foundPaths = roots.inspectedPaths.filter((p) => pathExists(p))
  if (foundPaths.length === 0 && isDirectory(roots.rootDir)) {
    foundPaths.push(roots.rootDir)
  }
  return {
    source: 't3',
    label: 'T3 Code',
    detected: foundPaths.length > 0,
    inspectedPaths: roots.inspectedPaths,
    foundPaths,
    summaryHint: foundPaths.length > 0 ? 'Projects, worktrees, threads & messages' : undefined,
  }
}

export function scanT3(opts: AdapterScanOptions): AdapterScanResult {
  const roots = resolveT3Roots(opts)
  const detected = detectT3(opts)
  const projectMap = new Map<string, MigratedProject>()
  const sessions: MigratedSession[] = []
  const repoInitScripts: MigratedRepoInitScript[] = []
  const skipped: SkippedItem[] = []
  const warnings: MigrationWarning[] = []

  if (!detected.detected) {
    return { detected, projects: [], sessions, bots: [], repoInitScripts, skipped, warnings }
  }

  for (const credName of ['auth.json', 'credentials.json', 'tokens.json']) {
    const credPath = join(roots.userdataDir, credName)
    if (pathExists(credPath)) {
      skipped.push({
        source: 't3',
        category: 'credential',
        label: `T3 credential store (${credName})`,
        reason: 'Account credentials and tokens are never migrated',
        path: credPath,
      })
    }
  }

  const dbPath = ['statev2.sqlite', 'state.sqlite']
    .map((name) => join(roots.userdataDir, name))
    .find((path) => isFile(path))
  if (dbPath) {
    scanT3Database(dbPath, roots, opts.homeDir, projectMap, sessions, skipped, warnings)
  }

  scanT3Worktrees(roots.worktreesDir, projectMap)

  for (const project of projectMap.values()) {
    const t3JsonPath = join(project.path, 't3.json')
    if (isFile(t3JsonPath)) {
      const content = safeReadText(t3JsonPath, 64 * 1024)
      if (content) {
        repoInitScripts.push({
          source: 't3',
          projectPath: project.path,
          filename: 't3.json',
          filePath: t3JsonPath,
          preview: content.replace(/\s+/g, ' ').trim().slice(0, 220),
          defaultSelected: false,
        })
      }
    }
  }

  return {
    detected,
    projects: [...projectMap.values()],
    sessions,
    bots: [],
    repoInitScripts,
    skipped,
    warnings,
  }
}
