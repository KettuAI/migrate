import { readdirSync } from 'node:fs'
import { basename, join, win32 } from 'node:path'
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
import { defaultConfigDir, NativeSessions } from '../native-files.js'
import { detectSecretInText, isCredentialPath, isSafeSubpath } from '../security.js'
import { counted, NO_HISTORY, omittedReason, TranscriptBuilder, usableTitle } from '../transcript.js'
import {
  addProjectPath,
  isInside,
  type OrcaCatalog,
  readActiveProfile,
  readBotNames,
  readBotSchedules,
  readCatalog,
  record,
  type Row,
  str,
} from './orca-profile.js'
import { scanOrcaSessions } from './orca-sessions.js'

interface OrcaRoots {
  appDataDir: string
  botsDir: string
  workspacesDir: string
  inspectedPaths: string[]
}

function defaultAppDataDir(opts: AdapterScanOptions): string {
  if (opts.platform === 'darwin') return join(opts.homeDir, 'Library', 'Application Support', 'orca')
  if (opts.platform === 'win32') {
    return join(opts.env.APPDATA || join(opts.homeDir, 'AppData', 'Roaming'), 'orca')
  }
  return join(opts.env.XDG_CONFIG_HOME || join(opts.homeDir, '.config'), 'orca')
}

function resolveOrcaRoots(opts: AdapterScanOptions): OrcaRoots {
  const usual = defaultAppDataDir(opts)
  // Orca keeps Bots and worktrees outside its usual data folder, so naming that one changes nothing.
  if (opts.sourceDir && canonicalizePath(opts.sourceDir) !== canonicalizePath(usual)) {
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

  const botsDir = join(opts.homeDir, '.orca', 'bots')
  const workspacesDir = join(opts.homeDir, 'orca', 'workspaces')
  return {
    appDataDir: usual,
    botsDir,
    workspacesDir,
    inspectedPaths: [usual, botsDir, workspacesDir],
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
    const date = new Date(val > 1e12 ? val : val * 1000)
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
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

/** An earlier layout, where any document can name a project's folder. */
function scanEarlierProfileDb(
  dbPath: string,
  projectMap: Map<string, MigratedProject>,
  skipped: SkippedItem[],
  warnings: MigrationWarning[],
): void {
  let handle: ReturnType<typeof openSqliteReadOnly> | null = null
  try {
    handle = openSqliteReadOnly(dbPath)
    const tables = listTables(handle.db)
    const discoveredPaths = new Set<string>()

    if (!tables.has('profile_state_documents')) {
      warnings.push({
        source: 'orca',
        code: 'orca-profile-unknown',
        message: 'This version of Orca stores its projects in a way that is not supported yet',
        path: dbPath,
      })
    } else {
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
        if (parsed != null) {
          extractProjectPathsFromJson(parsed, discoveredPaths, skipped)
        }
      }
    }

    for (const p of discoveredPaths) {
      addProjectPath(projectMap, p)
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
}

/** Reads the chats of an earlier layout, one plain column for each value; false when it is not that. */
function readEarlierSessions(
  db: DatabaseSync,
  homeDir: string,
  native: NativeSessions,
  appDataDir: string,
  projectMap: Map<string, MigratedProject>,
  sessions: MigratedSession[],
  skipped: SkippedItem[],
  losses: { truncated: number; clipped: number },
): boolean {
  const recordColumns = listColumns(db, 'agent_session_records')
  const recordFields = [
    ...['session_id', 'id', 'record_id', 'cwd', 'workdir', 'workspace_path', 'worktree_path', 'project_path'],
    ...['harness', 'agent', 'provider', 'backend', 'tool', 'native_session_id', 'provider_session_id'],
    ...['external_session_id', 'cli_session_id', 'vendor_session_id', 'config_dir', 'config_home'],
    ...['title', 'summary', 'name', 'model', 'model_id', 'payload', 'metadata', 'meta'],
    ...['created_at', 'updated_at', 'last_active_at'],
  ].filter((column) => recordColumns.has(column))
  const cwdFields = [
    ...['cwd', 'workdir', 'workspace_path', 'worktree_path', 'project_path'],
    ...['payload', 'metadata', 'meta'],
  ]
  if (!recordFields.some((column) => cwdFields.includes(column))) return false

  const itemColumns = listColumns(db, 'journal_items')
  const itemSession = ['session_id', 'record_id', 'chat_id', 'thread_id'].find((column) =>
    itemColumns.has(column),
  )
  const itemFields = [
    ...['role', 'kind', 'type', 'author', 'text', 'message', 'body', 'content', 'payload', 'data'],
    ...['created_at', 'timestamp'],
  ].filter((column) => itemColumns.has(column))
  const newestFirst =
    itemSession && itemFields.length > 0
      ? db.prepare(
          `SELECT ${itemFields.join(', ')} FROM journal_items ` +
            `WHERE ${itemSession} = ? ORDER BY rowid DESC`,
        )
      : null
  const stateColumns = listColumns(db, 'journal_chat_state')
  const stateSession = ['session_id', 'record_id', 'id'].find((column) => stateColumns.has(column))
  const stateFields = ['title', 'summary', 'payload', 'state', 'data'].filter((column) =>
    stateColumns.has(column),
  )
  const chatState =
    stateSession && stateFields.length > 0
      ? db.prepare(
          `SELECT ${stateFields.join(', ')} FROM journal_chat_state WHERE ${stateSession} = ?`,
        )
      : null

  let empty = 0
  let index = 0
  const records = db.prepare(`SELECT ${recordFields.join(', ')} FROM agent_session_records`)
  for (const row of records.iterate() as Iterable<Row>) {
    index++
    const recId = pickStr(row, ['session_id', 'id', 'record_id']) ?? `rec-${index}`
    const payload = record(row.payload ?? row.metadata ?? row.meta)
    const state = (chatState?.get(recId) ?? {}) as Row
    const cwd =
      pickStr(row, ['cwd', 'workdir', 'workspace_path', 'worktree_path', 'project_path']) ??
      pickStr(payload, ['cwd', 'workdir', 'workspacePath', 'worktreePath']) ??
      pickStr(record(state.payload ?? state.state ?? state.data), ['cwd', 'workspacePath'])
    if (!cwd || isCredentialPath(cwd)) continue

    const harnessId = normalizeHarnessId(
      pickStr(row, ['harness', 'agent', 'provider', 'backend', 'tool']) ??
        pickStr(payload, ['harness', 'agent', 'provider']),
    )
    const nativeSessionId =
      pickStr(row, [
        'native_session_id',
        'provider_session_id',
        'external_session_id',
        'cli_session_id',
        'vendor_session_id',
      ]) ?? pickStr(payload, ['nativeSessionId', 'providerSessionId', 'cliSessionId'])
    const configDirRaw =
      pickStr(row, ['config_dir', 'config_home']) ?? pickStr(payload, ['configDir', 'configHome'])
    const isolated =
      configDirRaw !== null &&
      (isCredentialPath(configDirRaw) || isInside(appDataDir, canonicalizePath(configDirRaw)))
    const usual = defaultConfigDir(harnessId, homeDir)
    const configDir = configDirRaw && !isolated ? canonicalizePath(configDirRaw) : null
    const canonicalConfigDir = usual && configDir === canonicalizePath(usual) ? null : configDir
    // Kettu resumes a session from the agent's own record, so only offer that when it is there.
    const found = nativeSessionId ? native.has(harnessId, canonicalConfigDir, nativeSessionId) : false
    const resumable = found === true || (found === null && !isolated)

    const transcript = new TranscriptBuilder(losses)
    if (found !== true && newestFirst) {
      for (const item of newestFirst.iterate(recId) as Iterable<Row>) {
        const message = readEarlierMessage(item)
        if (message && !transcript.addOlder(message.role, message.text, message.at)) break
      }
    }
    if (transcript.omitted > 0) {
      skipped.push({
        source: 'orca',
        category: 'credential',
        label: `Orca chat ${recId}`,
        reason: omittedReason(transcript.omitted),
      })
    }
    const turns = transcript.turns()
    if (!resumable && turns.length === 0) {
      empty++
      continue
    }

    const attr = addProjectPath(projectMap, cwd)
    const title =
      pickStr(row, ['title', 'summary', 'name']) ??
      pickStr(state, ['title', 'summary']) ??
      pickStr(payload, ['title', 'summary'])
    const model = pickStr(row, ['model', 'model_id']) ?? pickStr(payload, ['model', 'modelId'])
    sessions.push({
      dedupeKey: makeSessionDedupeKey(harnessId, canonicalConfigDir, nativeSessionId, `orca:${recId}`),
      source: 'orca',
      harnessId,
      canonicalConfigDir,
      nativeSessionId,
      title:
        usableTitle(title) ??
        turns.find((turn) => turn.role === 'user')?.text.slice(0, 80) ??
        `Orca session (${basename(cwd)})`,
      cwd: canonicalizePath(cwd),
      projectRoot: attr.projectRoot,
      externalWorktree: attr.isWorktree,
      ...(attr.branch ? { branch: attr.branch } : {}),
      tier: resumable ? 'A' : 'C',
      ...(model ? { model } : {}),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at ?? row.last_active_at ?? row.created_at),
      ...(turns.length > 0 ? { turnCount: turns.length, transcript: turns } : {}),
    })
  }
  if (empty > 0) {
    skipped.push({
      source: 'orca',
      category: 'unsupported',
      label: counted(empty, 'empty session'),
      reason: NO_HISTORY,
    })
  }
  return true
}

function readEarlierMessage(
  row: Row,
): { role: 'user' | 'assistant'; text: string; at?: string } | null {
  const payload = record(row.payload ?? row.data ?? row.content)
  const author =
    pickStr(row, ['role', 'kind', 'type', 'author']) ?? pickStr(payload, ['role', 'kind', 'type'])
  const role = author?.toLowerCase() ?? ''
  const isUser = role.includes('user') || role === 'human'
  const isAgent = role.includes('assistant') || role.includes('agent') || role === 'model'
  if (!isUser && !isAgent) return null
  const text =
    pickStr(row, ['text', 'message', 'body']) ??
    pickStr(payload, ['text', 'content', 'message', 'body']) ??
    (Object.keys(payload).length === 0 ? pickStr(row, ['content']) : null)
  if (!text) return null
  return { role: isUser ? 'user' : 'assistant', text, at: toIso(row.created_at ?? row.timestamp) }
}

function scanOrcaWorkspaces(
  workspacesDir: string,
  projectMap: Map<string, MigratedProject>,
  catalog: OrcaCatalog | null,
): void {
  if (!isDirectory(workspacesDir)) return
  const add = (path: string): void => {
    // A worktree on disk must not bring back a project the user removed from Orca or hid there.
    const known = projectMap.has(resolveGitAttribution(path).projectRoot)
    if (!catalog || (known && !catalog.leftOut.has(canonicalizePath(path)))) {
      addProjectPath(projectMap, path)
    }
  }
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
      add(repoFolder)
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
        add(wtPath)
      }
    }
  }
}

function scanOrcaBots(
  botsDir: string,
  botNames: Map<string, string>,
  schedules: Map<string, MigratedBotRoutine[]>,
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

    for (const sub of ['memory', 'memory/journal']) {
      const memoryDir = join(botDir, sub)
      if (!isDirectory(memoryDir) || !isSafeSubpath(botDir, memoryDir)) break
      try {
        for (const mf of readdirSync(memoryDir).sort()) {
          if (!mf.endsWith('.md')) continue
          const full = join(memoryDir, mf)
          if (!isSafeSubpath(botDir, full)) {
            skipped.push({
              source: 'orca',
              category: 'symlink-escape',
              label: `${entry}/${sub}/${mf}`,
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
              label: `${entry}/${sub}/${mf}`,
              reason: `Skipped memory file containing suspected secret (${hit})`,
              path: full,
            })
          } else if (content.trim().length > 0) {
            memories.push({ filename: `${sub}/${mf}`, content })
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

    const routines: MigratedBotRoutine[] = [...(schedules.get(entry) ?? [])]
    schedules.delete(entry)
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

    const botJson = join(botDir, 'bot.json')
    const jsonName =
      isFile(botJson) && isSafeSubpath(botDir, botJson) ? str(record(safeReadJson(botJson)).name) : null
    const firstHeading = str(roleMarkdown.match(/^#\s+(.+)$/m)?.[1])
    const descLine = roleMarkdown
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('#'))

    bots.push({
      id: `orca-bot:${slugify(entry)}`,
      source: 'orca',
      name: botNames.get(entry) ?? jsonName ?? firstHeading ?? entry,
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

function scanOrcaRepoScripts(
  projectMap: Map<string, MigratedProject>,
  repoInitScripts: MigratedRepoInitScript[],
  catalog: OrcaCatalog | null,
): void {
  for (const project of projectMap.values()) {
    for (const filename of ['orca.yaml', '.worktreeinclude']) {
      if (filename === 'orca.yaml' && catalog?.localOnlyHooks.has(project.path)) continue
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

  const documents = readActiveProfile(roots.appDataDir, skipped, warnings)
  const catalog = documents && readCatalog(documents, roots.botsDir, projectMap, skipped)
  const earlierProfileDb = join(roots.appDataDir, 'profile-state.db')
  if (!documents && isFile(earlierProfileDb)) {
    scanEarlierProfileDb(earlierProfileDb, projectMap, skipped, warnings)
  }

  const native = new NativeSessions(opts.homeDir)
  const losses = { truncated: 0, clipped: 0, images: 0 }
  scanOrcaSessions({
    losses,
    appDataDir: roots.appDataDir,
    homeDir: opts.homeDir,
    native,
    catalog,
    projectMap,
    sessions,
    skipped,
    warnings,
    readEarlier: (db) =>
      readEarlierSessions(db, opts.homeDir, native, roots.appDataDir, projectMap, sessions, skipped, losses),
  })
  const report = (n: number, thing: string, reason: string) => {
    if (n) skipped.push({ source: 'orca', category: 'unsupported', label: counted(n, thing), reason })
  }
  report(losses.truncated, 'session', 'Only their latest messages were kept')
  report(losses.clipped, 'long message', 'Cut to fit the message length limit')
  report(losses.images, 'image', 'Attached images are not migrated')
  const targets = documents?.values.get('sshTargets')
  const hostCount = Array.isArray(targets)
    ? targets.filter((target) => str(record(target).id) && str(record(target).host)).length
    : 0
  report(hostCount, 'SSH host configuration', 'SSH host configurations are not migrated')

  scanOrcaWorkspaces(roots.workspacesDir, projectMap, catalog)
  const schedules = documents
    ? readBotSchedules(documents, skipped)
    : new Map<string, MigratedBotRoutine[]>()
  scanOrcaBots(roots.botsDir, documents ? readBotNames(documents) : new Map(), schedules, bots, skipped, warnings)
  const profileBots = ['botsNewerAgents', 'botsOverLimits', 'bots'].flatMap((domain) => {
    const value = documents?.values.get(domain)
    return Array.isArray(value) ? value.map(record) : []
  })
  const avatars = new Map(profileBots.map((bot) => [win32.basename(str(bot.folder) ?? ''), str(bot.avatar)]))
  report(
    bots.filter((bot) => avatars.get(basename(bot.sourcePath))).length,
    'Bot avatar',
    'Bot avatars, including Orca mascots, are not migrated',
  )
  for (const [folder, routines] of schedules) {
    skipped.push({
      source: 'orca',
      category: 'unsupported',
      label: `${folder}: ${counted(routines.length, 'schedule')}`,
      reason: 'The folder of their Bot no longer exists',
    })
  }
  scanOrcaRepoScripts(projectMap, repoInitScripts, catalog)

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
