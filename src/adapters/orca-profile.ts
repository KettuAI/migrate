import { readdirSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, win32 } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  MigratedBotRoutine,
  MigratedProject,
  MigrationWarning,
  SkippedItem,
} from '../contract.js'
import {
  canonicalizePath,
  isDirectory,
  isFile,
  listColumns,
  listTables,
  openSqliteReadOnly,
  pathExists,
  resolveGitAttribution,
  safeReadJson,
  slugify,
} from '../fs-utils.js'
import { detectSecretInText, isCredentialPath, isSafeSubpath } from '../security.js'
import { counted } from '../transcript.js'

export type Row = Record<string, unknown>

/** Where a workspace of Orca lies, and what the user sees of it there. */
export interface OrcaPlace {
  path: string
  projectRoot: string
  /** `unlisted`: its chats are the user's, but the folder is no project of theirs. */
  state: 'listed' | 'unlisted' | 'hidden' | 'remote'
}

export interface OrcaCatalog {
  repos: Map<string, OrcaPlace>
  folders: Map<string, OrcaPlace>
  /** Worktrees the user archived or took off the list. */
  leftOut: Set<string>
  /** Project roots whose Orca hook policy ignores `orca.yaml`. */
  localOnlyHooks: Set<string>
}

/** The active profile's state, one document for each top-level key. */
export interface OrcaDocuments {
  values: Map<string, unknown>
  unreadable: Set<string>
}

const DEFAULT_PROFILE = 'local-default'
const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
/** The only documents read. Others hold integration tokens and account details. */
const DOCUMENTS = [
  'repos',
  'projectGroups',
  'folderWorkspaces',
  'worktreeMeta',
  'botsNewerAgents',
  'botsUnreadable',
  'bots',
  'automations',
]

export function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function record(value: unknown): Row {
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

export function isInside(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate)
  return (!rel.startsWith('..') && !isAbsolute(rel)) || isSafeSubpath(rootDir, candidate)
}

export function addProjectPath(
  projectMap: Map<string, MigratedProject>,
  candidatePath: string,
  preferredName?: string,
): { projectRoot: string; isWorktree: boolean; branch?: string } {
  let attr = resolveGitAttribution(candidatePath)
  const own = canonicalizePath(candidatePath)
  // A folder the user added inside some other repository stays a project of its own.
  if (preferredName && !attr.isWorktree && attr.projectRoot !== own) {
    attr = { projectRoot: own, isWorktree: false }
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
  if (attr.isWorktree && own !== root && !existing.worktreePaths.includes(own)) {
    existing.worktreePaths.push(own)
  }
  return attr
}

function activeProfile(appDataDir: string): { id: string; others: number } {
  // Orca itself falls back to the backup when the index is damaged.
  for (const name of ['orca-profile-index.json', 'orca-profile-index.json.bak']) {
    const index = record(safeReadJson(join(appDataDir, name)))
    const ids = (Array.isArray(index.profiles) ? index.profiles : [])
      .map((profile) => str(record(profile).id))
      .filter((id): id is string => id !== null && PROFILE_ID.test(id))
    if (ids.length === 0) continue
    const active = str(index.activeProfileId)
    return { id: active && ids.includes(active) ? active : ids[0]!, others: ids.length - 1 }
  }
  return { id: DEFAULT_PROFILE, others: 0 }
}

/** Puts a split document together: each part's key is the JSON path of its value. */
function joinParts(rows: Iterable<Row>): { value: unknown; damaged: boolean } {
  let value: unknown = {}
  let damaged = false
  for (const row of rows) {
    try {
      const path = JSON.parse(String(row.part_key)) as string[]
      // As a key, `__proto__` would swap out what the value is made of, also from inside a list.
      if (path.some((key) => typeof key === 'object' || key === '__proto__')) {
        throw new Error('unusable part key')
      }
      const part: unknown = JSON.parse(String(row.payload))
      const last = path.pop()
      if (last === undefined) {
        value = part
        continue
      }
      let parent = value as Row
      for (const key of path) {
        if (!Object.hasOwn(parent, key)) parent[key] = {}
        parent = parent[key] as Row
      }
      // Writing a list's length would drop elements without leaving a gap.
      if (last === 'length' && Array.isArray(parent)) throw new Error('unusable part key')
      parent[last] = part
    } catch {
      damaged = true
    }
  }
  return { value, damaged }
}

function readDocuments(db: DatabaseSync): OrcaDocuments | null {
  const tables = listTables(db)
  const columns = listColumns(db, 'profile_state_documents')
  if (!['domain', 'payload', 'revision'].every((column) => columns.has(column))) return null
  const whole = db.prepare('SELECT payload, revision FROM profile_state_documents WHERE domain = ?')
  const split =
    tables.has('profile_state_document_parts') && tables.has('profile_state_document_parts_meta')
      ? {
          meta: db.prepare(
            'SELECT legacy_revision FROM profile_state_document_parts_meta WHERE domain = ?',
          ),
          parts: db.prepare(
            'SELECT part_key, payload FROM profile_state_document_parts WHERE domain = ? ORDER BY ordinal',
          ),
        }
      : null
  const documents: OrcaDocuments = { values: new Map(), unreadable: new Set() }
  for (const domain of DOCUMENTS) {
    try {
      const row = whole.get(domain) as Row | undefined
      if (!row) continue
      // An older Orca writes only the whole document, which makes the parts beside it stale.
      const meta = split?.meta.get(domain) as Row | undefined
      if (split && meta && meta.legacy_revision === row.revision) {
        const joined = joinParts(split.parts.iterate(domain) as Iterable<Row>)
        documents.values.set(domain, joined.value)
        if (joined.damaged) documents.unreadable.add(domain)
      } else {
        documents.values.set(domain, JSON.parse(String(row.payload)))
      }
    } catch {
      documents.unreadable.add(domain)
    }
  }
  return documents
}

/** Reads the active profile; null when this Orca has none, or stores it in an older way. */
export function readActiveProfile(
  appDataDir: string,
  skipped: SkippedItem[],
  warnings: MigrationWarning[],
): OrcaDocuments | null {
  const { id, others } = activeProfile(appDataDir)
  if (others > 0) {
    skipped.push({
      source: 'orca',
      category: 'unsupported',
      label: counted(others, 'other Orca profile'),
      reason: 'Only the projects of the active profile are migrated',
    })
  }
  const profileDir = join(appDataDir, 'profiles', id)
  const dbPath = join(profileDir, 'profile-state.db')
  let documents: OrcaDocuments | null = null
  let source = dbPath
  if (isFile(dbPath)) {
    let handle: ReturnType<typeof openSqliteReadOnly> | null = null
    try {
      handle = openSqliteReadOnly(dbPath)
      documents = readDocuments(handle.db)
    } catch (err) {
      warnings.push({
        source: 'orca',
        code: 'profile-state-read-error',
        message: err instanceof Error ? err.message : String(err),
        path: dbPath,
      })
      return null
    } finally {
      handle?.cleanup()
    }
  } else {
    // Before that database there was one JSON file; Orca leaves it behind, so it counts only alone.
    const jsonPath = [join(profileDir, 'orca-data.json'), join(appDataDir, 'orca-data.json')].find(
      (path) => isFile(path),
    )
    if (!jsonPath) return null
    source = jsonPath
    const state = safeReadJson(jsonPath)
    if (state && typeof state === 'object') {
      const known = DOCUMENTS.filter((domain) => (state as Row)[domain] !== undefined)
      documents = {
        values: new Map(known.map((domain) => [domain, (state as Row)[domain]])),
        unreadable: new Set(),
      }
    }
  }
  for (const [domain, value] of documents?.values ?? []) {
    if (domain === 'worktreeMeta') continue
    // A list put together from parts can miss elements: keep those it has, but do not trust it.
    const keys = Object.keys(Array.isArray(value) ? value : [])
    const gaps =
      Array.isArray(value) && (keys.length !== value.length || keys.some((k, i) => k !== `${i}`))
    if (gaps) documents?.values.set(domain, Object.values(value as unknown[]))
    if (gaps || !Array.isArray(value)) documents?.unreadable.add(domain)
  }
  if (!documents) {
    warnings.push({
      source: 'orca',
      code: 'orca-profile-unknown',
      message: 'This version of Orca stores its projects in a way that is not supported yet',
      path: source,
    })
  } else if (documents.unreadable.size > 0) {
    warnings.push({
      source: 'orca',
      code: 'orca-profile-damaged',
      message: `Some of the Orca profile could not be read: ${[...documents.unreadable].join(', ')}`,
      path: source,
    })
  }
  return documents
}

/** SSH and paired hosts have their own files; a retained row has moved to a WSL host. */
function isLocal(row: Row, group: Row = {}): boolean {
  const host = str(row.executionHostId) ?? str(group.executionHostId)
  const connection = str(row.connectionId) ?? str(group.connectionId)
  return (host === null || host === 'local') && connection === null && row.orcadRetained == null
}

/** Splits `<repository id>::<path>`; workspaces that share one folder add `::workspace:<id>`. */
export function splitWorktreeId(id: string): { repoId: string; path: string } | null {
  const at = id.indexOf('::')
  if (at <= 0) return null
  const path = id.slice(at + 2).replace(/::workspace:[0-9a-f-]{36}$/i, '')
  return path ? { repoId: id.slice(0, at), path } : null
}

/** Adds what the user has in Orca to the projects; null when its list of projects is unreadable. */
export function readCatalog(
  documents: OrcaDocuments,
  botsDir: string,
  projectMap: Map<string, MigratedProject>,
  skipped: SkippedItem[],
): OrcaCatalog | null {
  const list = (domain: string): Row[] => {
    const value = documents.values.get(domain)
    return Array.isArray(value) ? value.map(record) : []
  }
  if (documents.unreadable.has('repos')) return null
  const catalog: OrcaCatalog = { repos: new Map(), folders: new Map(), leftOut: new Set(), localOnlyHooks: new Set() }
  const counts = { hidden: 0, remote: 0 }
  const skip = (label: string, reason: string, path?: string): void => {
    skipped.push({
      source: 'orca',
      category: 'unsupported',
      label,
      reason,
      ...(path ? { path } : {}),
    })
  }
  const listed = (path: string, name: string): OrcaPlace => {
    const own = canonicalizePath(path)
    if (isDirectory(own)) {
      const { projectRoot } = addProjectPath(projectMap, own, name)
      return { path: own, projectRoot, state: 'listed' }
    }
    skip(`Project ${name}`, 'Project folder no longer exists', path)
    return { path: own, projectRoot: own, state: 'listed' }
  }

  const forgotten = new Map<string, Set<string>>()
  for (const repo of list('repos')) {
    const id = str(repo.id)
    const path = str(repo.path)
    if (!id || !path) continue
    const state = typeof repo.hiddenAt === 'number' ? 'hidden' : isLocal(repo) ? null : 'remote'
    if (state) {
      counts[state]++
      // The same repository can be listed once for each host; the copy on this computer counts.
      if (!catalog.repos.has(id)) catalog.repos.set(id, { path, projectRoot: path, state })
      continue
    }
    if (!isAbsolute(path) || isCredentialPath(path)) continue
    const name = str(repo.displayName) ?? basename(path)
    const place = listed(path, name)
    catalog.repos.set(id, place)
    const hooks = record(repo.hookSettings)
    if (str(hooks.commandSourcePolicy) === 'local-only') catalog.localOnlyHooks.add(place.projectRoot)
    if (projectMap.has(place.projectRoot) && Object.values(record(hooks.scripts)).some((v) => str(v) !== null)) {
      skip(`Project ${name} scripts`, 'Setup and archive scripts set in Orca settings are not migrated', place.path)
    }
    if (Array.isArray(repo.forgottenWorktreePaths)) {
      const paths = repo.forgottenWorktreePaths.map(str).filter((p): p is string => p !== null)
      forgotten.set(id, new Set(paths.map(canonicalizePath)))
    }
  }

  const groups = new Map(list('projectGroups').map((group) => [str(group.id), group]))
  const chatsDir = join(dirname(botsDir), 'threads', 'home')
  for (const workspace of list('folderWorkspaces')) {
    const id = str(workspace.id)
    const group = groups.get(str(workspace.projectGroupId)) ?? {}
    const parent = str(group.parentPath)
    const path = str(workspace.folderPath) ?? parent
    if (!id || !path) continue
    if (!isLocal(workspace, group)) {
      counts.remote++
      catalog.folders.set(id, { path, projectRoot: path, state: 'remote' })
      continue
    }
    if (!isAbsolute(path) || isCredentialPath(path)) continue
    const own = canonicalizePath(path)
    // Bots, chats without a project and tasks over several repositories have folders Orca made.
    const madeByOrca =
      isInside(botsDir, own) ||
      isInside(chatsDir, own) ||
      str(workspace.projectId) !== null ||
      (Array.isArray(workspace.taskFolderMembers) && workspace.taskFolderMembers.length > 0)
    if (madeByOrca || workspace.isArchived === true) {
      catalog.folders.set(id, { path: own, projectRoot: own, state: 'unlisted' })
      continue
    }
    const isWholeGroup = parent !== null && canonicalizePath(parent) === own
    const name = (isWholeGroup ? str(group.name) : null) ?? str(workspace.name) ?? basename(own)
    catalog.folders.set(id, listed(own, name))
  }

  for (const [key, value] of Object.entries(record(documents.values.get('worktreeMeta')))) {
    const worktree = splitWorktreeId(key)
    const place = worktree ? catalog.repos.get(worktree.repoId) : undefined
    if (!worktree || place?.state !== 'listed') continue
    if (!isAbsolute(worktree.path) || isCredentialPath(worktree.path)) continue
    const own = canonicalizePath(worktree.path)
    const meta = record(value)
    if (meta.isArchived === true || forgotten.get(worktree.repoId)?.has(own)) {
      catalog.leftOut.add(own)
      continue
    }
    if ((str(meta.hostId) ?? 'local') !== 'local') continue
    const project = projectMap.get(place.projectRoot)
    if (!project || own === project.path || project.worktreePaths.includes(own)) continue
    if (pathExists(join(own, '.git'))) project.worktreePaths.push(own)
  }

  if (counts.hidden > 0) {
    skip(counted(counts.hidden, 'hidden project'), 'Projects hidden in Orca are not migrated')
  }
  if (counts.remote > 0) {
    skip(
      `${counted(counts.remote, 'project')} on another host`,
      'Only projects on this computer are migrated',
    )
  }
  return catalog
}

const CRON_NAMES = 'jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|sun|mon|tue|wed|thu|fri|sat'
const CRON_VALUE = `(?:\\d+|${CRON_NAMES})`
const CRON_TERM = `(?:\\*|${CRON_VALUE}(?:-${CRON_VALUE})?)(?:/\\d+)?`
const CRON_FIELD = new RegExp(`^${CRON_TERM}(?:,${CRON_TERM})*$`, 'i')
const RRULE_DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

/** Orca stores a cron line or a small part of RRULE; null when it has no exact 5-field cron. */
function toCron(raw: string): string | null {
  if (!raw.includes('=')) {
    const fields = raw.split(/\s+/)
    const plain = fields.length === 5 && fields.every((field) => CRON_FIELD.test(field))
    return plain ? fields.join(' ') : null
  }
  const rule = new Map<string, string>()
  for (const part of raw.toUpperCase().split(';')) {
    // These say what is so anyway.
    if (!part || /^(?:INTERVAL=1|BYSECOND=0|WKST=[A-Z]{2})$/.test(part)) continue
    const [key, value, extra] = part.split('=')
    if (!key || !value || extra !== undefined || rule.has(key)) return null
    rule.set(key, value)
  }
  const take = (key: string, fallback: string): string => {
    const value = rule.get(key) ?? fallback
    rule.delete(key)
    return value
  }
  const freq = take('FREQ', '')
  const minute = take('BYMINUTE', '0')
  if (!/^\d{1,2}$/.test(minute) || Number(minute) > 59) return null
  let cron = `${Number(minute)} * * * *`
  if (freq === 'DAILY' || freq === 'WEEKLY') {
    const hour = take('BYHOUR', '9')
    if (!/^\d{1,2}$/.test(hour) || Number(hour) > 23) return null
    let days = '*'
    if (freq === 'WEEKLY') {
      const numbers = take('BYDAY', '')
        .split(',')
        .map((day) => RRULE_DAYS.indexOf(day))
      if (numbers.includes(-1)) return null
      days = [...new Set(numbers)].sort((a, b) => a - b).join(',')
    }
    cron = `${Number(minute)} ${Number(hour)} * * ${days}`
  } else if (freq !== 'HOURLY') {
    return null
  }
  return rule.size === 0 ? cron : null
}

/** From this start on, a schedule only stands for the events beside it and never comes due. */
const NEVER_DUE = Date.UTC(9999, 0, 1)

/** Orca keeps a Bot it cannot read itself in `botsUnreadable`; that one is not deleted. */
const BOT_LISTS = ['botsNewerAgents', 'botsUnreadable', 'bots']

type FolderName = (folder: unknown) => string

/** No folder's name: empty (a drive or share root), `.`, `..`, or one with a NUL. */
const UNUSABLE = /^\s*\.{0,2}\s*$|\0/

/**
 * Names the Bot folder of a Windows or POSIX path, spelled as it is in `botsDir`.
 * Another letter case counts only where the file system finds the folder by it.
 */
export function botFolderNames(botsDir: string): FolderName {
  let entries: string[] = []
  try {
    entries = readdirSync(botsDir).sort()
  } catch {
    // No folders, so there is no other spelling to find.
  }
  return (folder) => {
    // `\\?\UNC\server\share` is the long form of a share root.
    const raw = typeof folder === 'string' ? folder : ''
    const path = raw.replace(/^[\\/]{2}\?[\\/]UNC[\\/]/i, '\\\\')
    const name = win32.parse(path).base
    if (UNUSABLE.test(name) || entries.includes(name)) return name
    if (!pathExists(join(botsDir, name))) return name
    const nfc = (text: string): string => text.normalize('NFC')
    const fold = (text: string): string => nfc(text).toLowerCase()
    return (
      entries.find((entry) => nfc(entry) === nfc(name)) ??
      entries.find((entry) => fold(entry) === fold(name)) ??
      name
    )
  }
}

/** The Bots the profile lists, by folder name; null when the list cannot be trusted. */
export function readBotList(
  documents: OrcaDocuments | null,
  folderName: FolderName,
): Map<string, Row> | null {
  if (!documents?.values.has('bots')) return null
  if (BOT_LISTS.some((key) => documents.unreadable.has(key))) return null
  const lists = BOT_LISTS.map((k) => (documents.values.has(k) ? documents.values.get(k) : []))
  if (!lists.every((list) => Array.isArray(list))) return null
  const rows = lists.flat().map(record)
  const bots = new Map<string, Row>(rows.map((bot) => [folderName(bot.folder), bot]))
  return [...bots.keys()].some((name) => UNUSABLE.test(name)) ? null : bots
}

/** The names of Bots in the active profile, by folder name. */
export function readBotNames(
  documents: OrcaDocuments,
  folderName: FolderName,
): Map<string, string> {
  const names = new Map<string, string>()
  for (const domain of BOT_LISTS) {
    const bots = documents.values.get(domain)
    for (const bot of Array.isArray(bots) ? bots.map(record) : []) {
      const name = str(bot.name)
      if (name) names.set(folderName(bot.folder), name)
    }
  }
  return names
}

/** The schedules of each Bot, by the name of its folder. */
export function readBotSchedules(
  documents: OrcaDocuments,
  folderName: FolderName,
  skipped: SkippedItem[],
): Map<string, MigratedBotRoutine[]> {
  const folders = new Map<string, string>()
  for (const domain of BOT_LISTS) {
    const bots = documents.values.get(domain)
    for (const bot of Array.isArray(bots) ? bots.map(record) : []) {
      const id = str(bot.id)
      if (id) folders.set(id, folderName(bot.folder))
    }
  }
  const schedules = new Map<string, MigratedBotRoutine[]>()
  const automations = documents.values.get('automations')
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  let ofProjects = 0
  for (const automation of Array.isArray(automations) ? automations.map(record) : []) {
    const botId = str(record(automation.bot).botId)
    if (!botId) {
      ofProjects++
      continue
    }
    const named = folders.get(botId)
    const folder = named === undefined || UNUSABLE.test(named) ? undefined : named
    const name = str(automation.name) ?? 'Schedule'
    const prompt = str(automation.prompt)
    const skip = (reason: string): void => {
      skipped.push({
        source: 'orca',
        category: 'unsupported',
        label: `${folder ?? 'Bot'} schedule (${name})`,
        reason,
      })
    }
    if (detectSecretInText(`${name}\n${prompt ?? ''}`)) {
      skipped.push({
        source: 'orca',
        category: 'secret-memory',
        label: `${folder ?? 'Bot'} schedule`,
        reason: 'Skipped schedule containing suspected secret',
      })
      continue
    }
    if (!folder) {
      skip(
        named === undefined ? 'Its Bot is no longer in Orca' : 'Its Bot has no usable folder name',
      )
      continue
    }
    const hasEvents = Array.isArray(automation.on) && automation.on.length > 0
    if (automation.once != null || Number(automation.dtstart) >= NEVER_DUE) {
      skip('It runs on an event or only once, not at set times')
      continue
    }
    const zone = str(automation.timezone)
    if (automation.timezoneExplicit === true && zone && zone !== localZone) {
      skip(`It is set to another time zone (${zone})`)
      continue
    }
    const schedule = toCron(str(automation.rrule) ?? '')
    if (!schedule) {
      skip('Its times cannot be written as a 5-field cron expression')
      continue
    }
    if (hasEvents || automation.precheck != null) {
      skip('Only its times and prompt are migrated, not the events or the check beside them')
    }
    const routines = schedules.get(folder) ?? []
    routines.push({ name, schedule, ...(prompt ? { prompt } : {}), enabled: false })
    schedules.set(folder, routines)
  }
  if (ofProjects > 0) {
    skipped.push({
      source: 'orca',
      category: 'unsupported',
      label: counted(ofProjects, 'project automation'),
      reason: 'Only the schedules of Bots are migrated',
    })
  }
  return schedules
}
