import { readdirSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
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
  type GitAttribution,
  isDirectory,
  isFile,
  makeSessionDedupeKey,
  normalizeHarnessId,
  openSqliteReadOnly,
  pathExists,
  resolveGitAttribution,
  safeReadJson,
  slugify,
} from '../fs-utils.js'
import { defaultConfigDir, NativeSessions } from '../native-files.js'
import { isCredentialPath, isSafeSubpath } from '../security.js'
import { counted, NO_HISTORY, omittedReason, TranscriptBuilder, usableTitle } from '../transcript.js'
import { PaseoDatabase } from './paseo-db.js'

type Json = Record<string, unknown>

interface PaseoRoots {
  rootDir: string
  projectsDir: string
  agentsDir: string
  dbPath: string
  inspectedPaths: string[]
}

interface PaseoProject {
  /** The project its sessions belong to, which for a worktree is the main repository. */
  root: string
  archived: boolean
}

interface PaseoWorkspace {
  project: PaseoProject | undefined
  /** Where its sessions belong when Paseo no longer has the project. */
  ownRoot: string | null
  branch: string | null
  isWorktree: boolean
  /** Also when Paseo no longer has its project: only the sessions are the user's then. */
  archived: boolean
}

/** One agent, which is a session to its user, whichever version of Paseo stored it. */
interface PaseoAgent {
  id: string | null
  /** Tells it apart from the others when it has no ID of its own. */
  key: string
  harnessId: string
  configDir: string | null
  cwd: string
  workspaceId: string | null
  title: string | null
  model: string | null
  branch: string | null
  /** The harness's own ID of the session. */
  nativeId: string | null
  /** The ID the last run reported. Paseo did not save it, so it only counts with a record. */
  lastRunId: string | null
  createdAt: string | null
  updatedAt: string | null
  hidden: boolean
  /** The agent that started this one, unless the user has it open in a tab of its own. */
  parentId: string | null
  /** Only the older layout has the messages in the record. */
  messages: unknown[]
}

const PARENT_LABEL = 'paseo.parent-agent-id'
const OPEN_TAB_LABEL = 'paseo.open-agent-tab.'
const PLUGIN_PREFIX = 'plugin:'

/** Never opened. Listed so that the user knows they were left out. */
const CREDENTIAL_FILES = [
  'auth.json',
  'credentials.json',
  'tokens.json',
  'daemon-keypair.json',
  'client-keypair.json',
  'push-tokens.json',
]

/** Where a provider's settings can name another folder for the harness. */
const CONFIG_HOMES: Record<string, { variable: string; setting: string }> = {
  'claude-code': { variable: 'CLAUDE_CONFIG_DIR', setting: 'configDir' },
  codex: { variable: 'CODEX_HOME', setting: 'codexHome' },
}

const BUILT_IN_PROVIDERS = ['claude', 'codex', 'copilot', 'opencode', 'pi', 'omp']

function resolvePaseoRoots(opts: AdapterScanOptions): PaseoRoots {
  const configured = opts.env.PASEO_HOME?.trim()
  const rootDir = opts.sourceDir
    ? canonicalizePath(opts.sourceDir)
    : configured
      ? canonicalizePath(expandHome(configured, opts.homeDir))
      : join(opts.homeDir, '.paseo')
  const projectsDir = join(rootDir, 'projects')
  const agentsDir = join(rootDir, 'agents')
  const dbPath = join(rootDir, 'paseo.db')
  return { rootDir, projectsDir, agentsDir, dbPath, inspectedPaths: [projectsDir, agentsDir, dbPath] }
}

function expandHome(path: string, homeDir: string): string {
  return /^~(?=$|[\\/])/.test(path) ? join(homeDir, path.slice(1)) : path
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function record(value: unknown): Json {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return {}
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Json) : {}
}

function pickStr(obj: Json, keys: string[]): string | null {
  for (const key of keys) {
    const value = str(obj[key])
    if (value) return value
  }
  return null
}

function asRecords(parsed: unknown, preferredArrayKeys: string[]): Json[] {
  const isRecord = (x: unknown): x is Json => Boolean(x && typeof x === 'object' && !Array.isArray(x))
  if (Array.isArray(parsed)) return parsed.filter(isRecord)
  if (!isRecord(parsed)) return []
  for (const key of preferredArrayKeys) {
    const list = parsed[key]
    if (Array.isArray(list)) return list.filter(isRecord)
  }
  // Keyed object map: { "proj-1": { path: ... } }
  return Object.entries(parsed).flatMap(([id, v]) => (isRecord(v) ? [{ id, ...v }] : []))
}

function isUsablePath(path: string | null): path is string {
  return path !== null && isAbsolute(path) && !isCredentialPath(path)
}

/** The later of two times, as Paseo itself dates an agent. */
function later(a: string | null, b: string | null): string | null {
  if (!a || !b) return a ?? b
  return Date.parse(b) > Date.parse(a) ? b : a
}

function attributeProject(path: string, isChosenFolder: boolean): GitAttribution {
  const attr = resolveGitAttribution(path)
  const own = canonicalizePath(path)
  // A project the user added inside some other repository keeps its own folder.
  return isChosenFolder && !attr.isWorktree && attr.projectRoot !== own
    ? { projectRoot: own, isWorktree: false }
    : attr
}

function registerProject(
  projectMap: Map<string, MigratedProject>,
  candidatePath: string,
  preferredName?: string,
): void {
  const attr = attributeProject(candidatePath, preferredName !== undefined)
  const root = attr.projectRoot
  const own = canonicalizePath(candidatePath)
  let project = projectMap.get(root)
  if (!project) {
    project = {
      id: `paseo:${slugify(basename(root))}:${projectMap.size + 1}`,
      source: 'paseo',
      // The name of a worktree is not the name of its repository.
      name: (own === root ? preferredName : undefined) ?? (basename(root) || root),
      path: root,
      worktreePaths: [],
      ...(attr.branch && !attr.isWorktree ? { defaultBranch: attr.branch } : {}),
    }
    projectMap.set(root, project)
  }
  if (attr.isWorktree) addWorktree(project, own)
}

function addWorktree(project: MigratedProject | undefined, path: string): void {
  if (!project || path === project.path || project.worktreePaths.includes(path)) return
  project.worktreePaths.push(path)
}

function scanObjectForCredentials(obj: Json, labelPrefix: string, skipped: SkippedItem[]): void {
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

/**
 * The harness's own session ID. Paseo keeps it as it is, except for a provider from a plugin: that
 * one is `plugin:` and the plugin's state as JSON, such as `{"version":1,"data":{"sessionId":"…"}}`.
 */
function readNativeId(handle: Json): string | null {
  const id = str(handle.sessionId) ?? str(handle.nativeHandle)
  const saved = record(handle.metadata).pluginProviderPersistence
  const isWrapped = id !== null && (id.startsWith(PLUGIN_PREFIX) || id.startsWith('{'))
  if (saved === undefined && !isWrapped) {
    // Pi and OMP have the path of the session file as the native handle.
    return id && !/[\\/]/.test(id) ? id : null
  }
  const state = record(saved ?? id?.replace(PLUGIN_PREFIX, ''))
  if (typeof state.data === 'string') return str(state.data)
  return pickStr('data' in state ? record(state.data) : state, [
    'sessionId',
    'conversationId',
    'threadId',
  ])
}

/**
 * Tells which harness is behind one of Paseo's providers and where that keeps its sessions. Of the
 * settings only the base provider and the path are read, never the keys that can be beside them.
 */
class PaseoProviders {
  private readonly overrides: Json

  constructor(
    private readonly roots: PaseoRoots,
    private readonly homeDir: string,
  ) {
    const config = record(safeReadJson(join(roots.rootDir, 'config.json')))
    this.overrides = record(record(config.agents).providers)
  }

  private baseOf(provider: string): string | null {
    if (BUILT_IN_PROVIDERS.includes(provider)) return null
    const base = str(record(this.overrides[provider]).extends)
    // `acp` is a protocol. The harness is then the one the provider is named after.
    return base === 'acp' ? null : base
  }

  harnessOf(provider: string): string {
    return normalizeHarnessId(this.baseOf(provider) ?? provider)
  }

  configDirOf(provider: string, launchEnv: Json): string | null {
    const harnessId = this.harnessOf(provider)
    const home = CONFIG_HOMES[harnessId]
    if (!home) return null
    const own = record(this.overrides[provider])
    const base = record(this.overrides[this.baseOf(provider) ?? ''])
    const setting = record(record(own.instanceSettings)[home.setting])
    const raw =
      str(launchEnv[home.variable]) ??
      str(record(own.env)[home.variable]) ??
      (setting.mode === 'managed' ? join(this.roots.rootDir, 'providers', provider) : null) ??
      str(setting.path) ??
      str(record(base.env)[home.variable])
    const path = raw ? expandHome(raw, this.homeDir) : null
    if (!isUsablePath(path)) return null
    const standard = defaultConfigDir(harnessId, this.homeDir)
    const dir = canonicalizePath(path)
    return standard && dir === canonicalizePath(standard) ? null : dir
  }
}

function readAgent(rec: Json, group: string, key: string, providers: PaseoProviders): PaseoAgent | null {
  const id = str(rec.id)
  const provider = str(rec.provider)
  const cwd = pickStr(rec, ['cwd', 'workingDirectory', 'workspacePath', 'worktreePath', 'projectPath'])
  if (!cwd) return null
  if (!id || !provider || 'messages' in rec || 'nativeSessionId' in rec) {
    return readOlderAgent(rec, cwd, group, key)
  }
  const runtime = record(rec.runtimeInfo)
  const handle = record(rec.persistence)
  const labels = record(rec.labels)
  const hasOwnTab = Object.entries(labels).some(
    ([label, value]) => label.startsWith(OPEN_TAB_LABEL) && value === 'true',
  )
  return {
    id,
    key: id,
    harnessId: providers.harnessOf(provider),
    configDir: providers.configDirOf(provider, record(rec.launchEnv)),
    cwd,
    workspaceId: str(rec.workspaceId),
    title: str(rec.title) ?? str(record(handle.metadata).title),
    model: str(record(rec.config).model) ?? str(runtime.model),
    branch: null,
    nativeId: readNativeId(handle),
    lastRunId: str(runtime.sessionId),
    createdAt: str(rec.createdAt),
    updatedAt: later(str(rec.updatedAt), str(rec.lastActivityAt)),
    hidden: rec.internal === true || rec.background === true,
    parentId: hasOwnTab ? null : str(labels[PARENT_LABEL]),
    messages: [],
  }
}

function readOlderAgent(rec: Json, cwd: string, group: string, key: string): PaseoAgent {
  const configDir = pickStr(rec, ['configDir', 'configHome'])
  return {
    id: null,
    key,
    harnessId: normalizeHarnessId(
      pickStr(rec, ['harness', 'provider', 'agent', 'agentType', 'cli']) ?? group,
    ),
    configDir: configDir && !isCredentialPath(configDir) ? canonicalizePath(configDir) : null,
    cwd,
    workspaceId: null,
    title: pickStr(rec, ['title', 'name', 'summary']),
    model: pickStr(rec, ['model', 'modelId']),
    branch: pickStr(rec, ['branch', 'gitBranch']),
    nativeId: pickStr(rec, [
      'nativeSessionId',
      'providerSessionId',
      'externalSessionId',
      'cliSessionId',
      'sessionId',
    ]),
    lastRunId: null,
    createdAt: pickStr(rec, ['createdAt', 'created_at']),
    updatedAt: pickStr(rec, ['updatedAt', 'updated_at', 'lastActiveAt']),
    hidden: false,
    parentId: null,
    messages: Array.isArray(rec.messages) ? rec.messages : [],
  }
}

/** Adds the messages a record of the older layout has in it. */
function addRecordMessages(messages: unknown[], transcript: TranscriptBuilder): void {
  for (const message of [...messages].reverse()) {
    const m = record(message)
    const author = (pickStr(m, ['role', 'author']) ?? '').toLowerCase()
    const text = pickStr(m, ['text', 'content', 'message'])
    const isUser = author === 'user' || author === 'human'
    if (!text || (!isUser && author !== 'assistant' && author !== 'agent')) continue
    if (!transcript.addOlder(isUser ? 'user' : 'assistant', text)) return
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

class PaseoScan {
  readonly projectMap = new Map<string, MigratedProject>()
  readonly sessions: MigratedSession[] = []
  readonly skipped: SkippedItem[] = []
  readonly warnings: MigrationWarning[] = []
  private readonly projects = new Map<string, PaseoProject>()
  private readonly workspaces = new Map<string, PaseoWorkspace>()
  private readonly agents = new Map<string, PaseoAgent>()
  private readonly providers: PaseoProviders
  private readonly native: NativeSessions
  private db: PaseoDatabase | null = null
  /** The registry files that could be read, so that what is missing in them really is gone. */
  private readonly registriesRead = new Set<string>()
  private unreadableRecords = 0
  private unreadableMessages = 0

  constructor(
    private readonly roots: PaseoRoots,
    homeDir: string,
  ) {
    this.providers = new PaseoProviders(roots, homeDir)
    this.native = new NativeSessions(homeDir)
  }

  run(): void {
    const cleanup = this.openDatabase()
    try {
      this.listCredentials()
      this.attempt(() => this.readProjects())
      this.attempt(() => this.readWorkspaces())
      this.attempt(() => this.readDatabaseAgents())
      this.attempt(() => this.readAgentFiles())
      this.addSessions()
    } finally {
      cleanup?.()
    }
    if (this.unreadableRecords > 0) {
      this.warn('paseo-record-invalid', `${counted(this.unreadableRecords, 'record')} could not be read`)
    }
    if (this.unreadableMessages > 0) {
      this.warn('paseo-message-invalid', `${counted(this.unreadableMessages, 'message')} could not be read`)
    }
  }

  /** Without the database, the files beside it are still read. Returns what closes it again. */
  private openDatabase(): (() => void) | null {
    const { rootDir, dbPath } = this.roots
    if (!isFile(dbPath) || this.escapes(rootDir, dbPath)) return null
    let handle: ReturnType<typeof openSqliteReadOnly> | null = null
    try {
      handle = openSqliteReadOnly(dbPath)
      this.db = new PaseoDatabase(handle.db)
    } catch (err) {
      handle?.cleanup()
      this.warn('paseo-sqlite-read-error', err instanceof Error ? err.message : String(err), dbPath)
      return null
    }
    if (this.db.unknown.length > 0) {
      const what = this.db.unknown.join(' and ')
      this.warn(
        'paseo-schema-unknown',
        `This version of Paseo stores its ${what} in a way that is not supported yet`,
        dbPath,
      )
    }
    return handle.cleanup
  }

  private listCredentials(): void {
    for (const name of CREDENTIAL_FILES) {
      const path = join(this.roots.rootDir, name)
      if (!pathExists(path)) continue
      this.skipped.push({
        source: 'paseo',
        category: 'credential',
        label: `Paseo credential file (${name})`,
        reason: 'Account credentials and tokens are never migrated',
        path,
      })
    }
  }

  /** Warns once, however many sessions run into the same problem. */
  private warn(code: string, message: string, path = this.roots.rootDir): void {
    if (this.warnings.some((w) => w.code === code && w.message === message)) return
    this.warnings.push({ source: 'paseo', code, message, path })
  }

  private escapes(root: string, path: string): boolean {
    if (isSafeSubpath(root, path)) return false
    this.skipped.push({
      source: 'paseo',
      category: 'symlink-escape',
      label: path,
      reason: 'Symlink escapes the Paseo folder',
      path,
    })
    return true
  }

  private skip(count: number, thing: string, reason: string): void {
    if (count === 0) return
    this.skipped.push({
      source: 'paseo',
      category: 'unsupported',
      label: counted(count, thing),
      reason,
    })
  }

  /** What was read before a part of the database turned out to be damaged is kept. */
  private attempt(read: () => void): void {
    try {
      read()
    } catch (err) {
      this.warn('paseo-read-error', err instanceof Error ? err.message : String(err))
    }
  }

  /** The records of a registry file, or null when there is no such file. */
  private readRegistry(name: string, arrayKeys: string[]): Json[] | null {
    const path = join(this.roots.projectsDir, name)
    if (!isFile(path)) return null
    if (this.escapes(this.roots.rootDir, path)) return []
    const parsed = safeReadJson(path)
    if (parsed !== null) {
      this.registriesRead.add(name)
      return asRecords(parsed, arrayKeys)
    }
    const code = name === 'projects.json' ? 'projects-json-invalid' : 'workspaces-json-invalid'
    this.warn(code, `Could not parse ${name}`, path)
    return []
  }

  private readProjects(): void {
    let archived = 0
    for (const rec of this.readRegistry('projects.json', ['projects', 'items']) ?? []) {
      const path = pickStr(rec, ['rootPath', 'path', 'repoPath', 'directory', 'cwd'])
      if (!isUsablePath(path)) continue
      const name =
        pickStr(rec, ['customName', 'displayName', 'name', 'title']) ?? (basename(path) || path)
      const isArchived = str(rec.archivedAt) !== null
      const id = str(rec.projectId)
      if (id) {
        const root = attributeProject(path, true).projectRoot
        this.projects.set(id, { root, archived: isArchived })
      }
      if (isArchived) {
        archived++
      } else if (isDirectory(path)) {
        registerProject(this.projectMap, path, name)
      } else {
        this.skipped.push({
          source: 'paseo',
          category: 'unsupported',
          label: `Project ${name}`,
          reason: 'Project folder no longer exists',
          path,
        })
      }
    }
    this.skip(archived, 'archived project', 'Archived in Paseo, so only their sessions are migrated')
  }

  private *workspaceRecords(): Iterable<Json> {
    if (!this.db?.ownsWorkspaces) {
      // The older file stays behind when the newer one is written, and is out of date from then on.
      const keys = ['workspaces', 'items']
      yield* this.readRegistry('workspaces.v2.json', keys) ??
        this.readRegistry('workspaces.json', keys) ??
        []
      return
    }
    for (const rec of this.db.workspaces()) {
      if (rec) yield rec
      else this.unreadableRecords++
    }
  }

  private readWorkspaces(): void {
    let archived = 0
    let left = 0
    for (const rec of this.workspaceRecords()) {
      const id = str(rec.workspaceId)
      const cwd = id
        ? str(rec.cwd)
        : pickStr(rec, ['path', 'worktreePath', 'workspacePath', 'cwd', 'directory'])
      if (!isUsablePath(cwd)) continue
      const projectId = str(rec.projectId)
      const project = this.projects.get(projectId ?? '')
      const isLeftover =
        id !== null && projectId !== null && !project && this.registriesRead.has('projects.json')
      const isWorktree = rec.kind === 'worktree'
      const isArchived = str(rec.archivedAt) !== null || project?.archived === true
      // One without a project has a folder that Paseo made for it.
      const isAlone = id !== null && rec.projectId === null
      const mainRoot = str(rec.mainRepoRoot)
      if (id) {
        this.workspaces.set(id, {
          project,
          ownRoot: isAlone ? canonicalizePath(cwd) : isUsablePath(mainRoot) ? canonicalizePath(mainRoot) : null,
          branch: str(rec.branch),
          isWorktree,
          archived: isArchived || isLeftover,
        })
      }
      if (isArchived || isLeftover) {
        if (isArchived) archived++
        else left++
        continue
      }
      // The user can have picked a folder inside the worktree.
      const worktreeRoot = str(rec.worktreeRoot)
      const checkout = isUsablePath(worktreeRoot) ? worktreeRoot : cwd
      const known = project && this.projectMap.get(project.root)
      if (known) {
        if (isWorktree && isDirectory(checkout)) addWorktree(known, canonicalizePath(checkout))
      } else if (isDirectory(cwd)) {
        const name = isAlone
          ? pickStr(rec, ['title', 'displayName'])
          : id
            ? null
            : pickStr(rec, ['name', 'title'])
        registerProject(this.projectMap, isWorktree ? checkout : cwd, name ?? undefined)
      }
    }
    this.skip(archived, 'archived workspace', 'Archived in Paseo, so only their sessions are migrated')
    this.skip(left, 'workspace', 'Paseo no longer has their project, so only their sessions are migrated')
  }

  private readDatabaseAgents(): void {
    for (const rec of this.db?.agents() ?? []) {
      const agent = rec && readAgent(rec, 'default', '', this.providers)
      if (agent?.id) this.agents.set(agent.id, agent)
      else this.unreadableRecords++
    }
  }

  /** Reads `agents/*.json` and `agents/<group>/*.json`, for agents the database does not have. */
  private readAgentFiles(): void {
    const { rootDir, agentsDir } = this.roots
    if (!isDirectory(agentsDir) || this.db?.agentFilesAreLeftover) return
    if (this.escapes(rootDir, agentsDir)) return
    const inDatabase = new Set(this.agents.keys())
    try {
      for (const entry of readdirSync(agentsDir).sort()) {
        const entryPath = join(agentsDir, entry)
        if (isFile(entryPath)) {
          this.readAgentFile(entryPath, 'default', inDatabase)
        } else if (isDirectory(entryPath) && !this.escapes(agentsDir, entryPath)) {
          for (const file of readdirSync(entryPath).sort()) {
            this.readAgentFile(join(entryPath, file), entry, inDatabase)
          }
        }
      }
    } catch (err) {
      this.warn('agents-dir-read-error', err instanceof Error ? err.message : String(err), agentsDir)
    }
  }

  private readAgentFile(path: string, group: string, inDatabase: Set<string>): void {
    const name = basename(path)
    // A name with a dot in front is a write that never finished.
    if (!name.endsWith('.json') || name.startsWith('.')) return
    if (this.escapes(this.roots.agentsDir, path)) return
    const parsed = safeReadJson(path)
    if (parsed === null || typeof parsed !== 'object') {
      this.unreadableRecords++
      return
    }
    for (const [index, value] of (Array.isArray(parsed) ? parsed : [parsed]).entries()) {
      const rec = record(value)
      scanObjectForCredentials(rec, `agents/${group}/${name}`, this.skipped)
      const agent = readAgent(rec, group, `${group}:${name}:${index}`, this.providers)
      if (!agent) {
        this.unreadableRecords++
        continue
      }
      if (inDatabase.has(agent.key)) continue
      // An agent can have a second file, left behind in another group.
      const other = this.agents.get(agent.key)
      if (!other || Date.parse(agent.updatedAt ?? '') > Date.parse(other.updatedAt ?? '')) {
        this.agents.set(agent.key, agent)
      }
    }
  }

  /** Paseo shows these under the agent that started them, not as sessions of their own. */
  private isSubagent(agent: PaseoAgent): boolean {
    const parent = agent.parentId ? this.agents.get(agent.parentId) : undefined
    return parent !== undefined && parent.workspaceId === agent.workspaceId
  }

  private addSessions(): void {
    let hidden = 0
    let subagents = 0
    let withoutFolder = 0
    let empty = 0
    for (const agent of this.agents.values()) {
      if (agent.hidden) hidden++
      else if (this.isSubagent(agent)) subagents++
      else if (!isUsablePath(agent.cwd)) withoutFolder++
      else if (!this.addSession(agent)) empty++
    }
    this.skip(hidden, 'background session', 'Paseo runs them for itself and does not list them')
    this.skip(subagents, 'subagent session', 'Started by another agent, which has their results')
    this.skip(withoutFolder, 'session', 'They have no folder that can be migrated')
    this.skip(empty, 'empty session', NO_HISTORY)
  }

  /** Returns false when there is nothing left of the session. */
  private addSession(agent: PaseoAgent): boolean {
    const { harnessId, configDir } = agent
    let nativeId = agent.nativeId
    if (!nativeId && agent.lastRunId && this.native.has(harnessId, configDir, agent.lastRunId)) {
      nativeId = agent.lastRunId
    }
    // `null` is a harness whose records cannot be looked up here, so the ID has to do.
    const found = nativeId !== null && this.native.has(harnessId, configDir, nativeId)
    const resumable = found !== false

    const transcript = new TranscriptBuilder()
    let messageCount = agent.messages.length
    if (found !== true) addRecordMessages(agent.messages, transcript)
    const { id } = agent
    const { db } = this
    if (id && db) {
      this.attempt(() => {
        messageCount = db.countMessages(id) || messageCount
        if (found !== true) this.unreadableMessages += db.readHistory(id, transcript)
      })
    }
    const turns = transcript.turns()
    if (transcript.omitted > 0) {
      this.skipped.push({
        source: 'paseo',
        category: 'credential',
        label: `Paseo session ${agent.key}`,
        reason: omittedReason(transcript.omitted),
      })
    }
    if (!resumable && turns.length === 0) return false

    const cwd = canonicalizePath(agent.cwd)
    const attr = resolveGitAttribution(cwd)
    const workspace = this.workspaces.get(agent.workspaceId ?? '')
    const projectRoot = workspace?.project?.root ?? workspace?.ownRoot ?? attr.projectRoot
    if (!workspace?.archived && !this.projectMap.has(projectRoot) && isDirectory(projectRoot)) {
      registerProject(this.projectMap, projectRoot)
    }
    if (!workspace && attr.isWorktree && isDirectory(cwd)) addWorktree(this.projectMap.get(projectRoot), cwd)
    // Around a folder that is gone there can be another repository, with a branch of its own.
    const branch = agent.branch ?? workspace?.branch ?? (isDirectory(cwd) ? attr.branch : undefined)
    this.sessions.push({
      dedupeKey: makeSessionDedupeKey(harnessId, configDir, nativeId, `paseo:${agent.key}`),
      source: 'paseo',
      harnessId,
      canonicalConfigDir: configDir,
      nativeSessionId: nativeId,
      title:
        usableTitle(agent.title) ??
        turns.find((turn) => turn.role === 'user')?.text.slice(0, 80) ??
        `Paseo session (${basename(cwd)})`,
      cwd,
      projectRoot,
      externalWorktree: attr.isWorktree || workspace?.isWorktree === true,
      ...(branch ? { branch } : {}),
      tier: resumable ? 'A' : 'C',
      ...(agent.model ? { model: agent.model } : {}),
      createdAt: agent.createdAt ?? undefined,
      updatedAt: agent.updatedAt ?? agent.createdAt ?? undefined,
      turnCount: messageCount || undefined,
      ...(turns.length > 0 ? { transcript: turns } : {}),
    })
    return true
  }
}

export function scanPaseo(opts: AdapterScanOptions): AdapterScanResult {
  const detected = detectPaseo(opts)
  const scan = new PaseoScan(resolvePaseoRoots(opts), opts.homeDir)
  if (detected.detected) scan.run()
  return {
    detected,
    projects: [...scan.projectMap.values()],
    sessions: scan.sessions,
    bots: [],
    repoInitScripts: [],
    skipped: scan.skipped,
    warnings: scan.warnings,
  }
}
