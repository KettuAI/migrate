import { readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import type {
  AdapterScanOptions,
  AdapterScanResult,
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
  listTables,
  makeSessionDedupeKey,
  normalizeHarnessId,
  openSqliteReadOnly,
  pathExists,
  resolveGitAttribution,
  safeReadText,
  slugify,
} from '../fs-utils.js'
import { detectSecretInText, isCredentialPath, isSafeSubpath } from '../security.js'

interface T3Roots {
  rootDir: string
  userdataDir: string
  worktreesDir: string
  inspectedPaths: string[]
}

function resolveT3Roots(opts: AdapterScanOptions): T3Roots {
  const rootDir = opts.sourceDir ? canonicalizePath(opts.sourceDir) : join(opts.homeDir, '.t3')
  const userdataDir = join(rootDir, 'userdata')
  const worktreesDir = join(rootDir, 'worktrees')
  return {
    rootDir,
    userdataDir,
    worktreesDir,
    inspectedPaths: [userdataDir, worktreesDir],
  }
}

function pickStr(obj: Record<string, unknown> | null | undefined, keys: string[]): string | null {
  if (!obj) return null
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return null
}

function tryParseJson(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function toIso(val: unknown): string | undefined {
  if (typeof val === 'string' && val.trim()) return val.trim()
  if (typeof val === 'number' && Number.isFinite(val)) {
    const ms = val > 1e12 ? val : val * 1000
    return new Date(ms).toISOString()
  }
  return undefined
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
      id: `t3:${slugify(basename(root))}:${projectMap.size + 1}`,
      source: 't3',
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

function scanT3Database(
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
    const projectPathById = new Map<string, string>()

    const projectTable = ['projection_projects', 'projects'].find((t) => tables.has(t))
    if (projectTable) {
      const rows = handle.db.prepare(`SELECT * FROM "${projectTable}"`).all() as Array<
        Record<string, unknown>
      >
      for (const row of rows) {
        const payload = tryParseJson(row.payload ?? row.data ?? row.json)
        const id = pickStr(row, ['id', 'project_id']) ?? pickStr(payload, ['id', 'projectId'])
        const path =
          pickStr(row, ['workspace_root', 'path', 'repo_path', 'root_path', 'cwd']) ??
          pickStr(payload, ['workspaceRoot', 'path', 'repoPath', 'rootPath', 'cwd'])
        const name =
          pickStr(row, ['title', 'name']) ?? pickStr(payload, ['title', 'name']) ?? undefined
        if (path && !isCredentialPath(path)) {
          const attr = registerProject(projectMap, path, name)
          if (id) projectPathById.set(id, attr.projectRoot)
        }
      }
    }

    const turnsByThread = new Map<string, MigratedTranscriptTurn[]>()
    const msgTable = [
      'orchestration_v2_projection_messages',
      'projection_messages',
      'messages',
    ].find((t) => tables.has(t))
    if (msgTable) {
      const rows = handle.db.prepare(`SELECT * FROM "${msgTable}"`).all() as Array<
        Record<string, unknown>
      >
      for (const row of rows) {
        const payload = tryParseJson(row.payload ?? row.data ?? row.json)
        const tid =
          pickStr(row, ['thread_id', 'session_id']) ?? pickStr(payload, ['threadId', 'sessionId'])
        if (!tid) continue
        const roleRaw = (
          pickStr(row, ['role', 'author', 'sender']) ??
          pickStr(payload, ['role', 'author', 'sender']) ??
          ''
        ).toLowerCase()
        const role: 'user' | 'assistant' | null =
          roleRaw.includes('user') || roleRaw === 'human'
            ? 'user'
            : roleRaw.includes('assistant') || roleRaw.includes('agent') || roleRaw === 'model'
              ? 'assistant'
              : null
        if (!role) continue

        const text =
          pickStr(row, ['text', 'content', 'body', 'message']) ??
          pickStr(payload, ['text', 'content', 'body', 'message'])
        if (!text) continue

        if (detectSecretInText(text)) {
          skipped.push({
            source: 't3',
            category: 'credential',
            label: `Message in thread ${tid}`,
            reason: 'Message matched a secret pattern and was omitted',
          })
          continue
        }

        const list = turnsByThread.get(tid) ?? []
        list.push({
          role,
          text: text.slice(0, 8000),
          timestamp: toIso(row.created_at ?? payload?.createdAt),
        })
        turnsByThread.set(tid, list)
      }
    }

    const threadTable = [
      'orchestration_v2_projection_threads',
      'projection_threads',
      'threads',
    ].find((t) => tables.has(t))
    if (threadTable) {
      const rows = handle.db.prepare(`SELECT * FROM "${threadTable}"`).all() as Array<
        Record<string, unknown>
      >
      for (const row of rows) {
        const payload = tryParseJson(row.payload ?? row.data ?? row.json)
        const tid =
          pickStr(row, ['id', 'thread_id']) ??
          pickStr(payload, ['id', 'threadId']) ??
          `thread-${sessions.length + 1}`
        const projectId =
          pickStr(row, ['project_id']) ?? pickStr(payload, ['projectId']) ?? undefined
        const cwd =
          pickStr(row, ['worktree_path', 'cwd', 'workspace_path', 'working_directory']) ??
          pickStr(payload, ['worktreePath', 'cwd', 'workspacePath', 'workingDirectory']) ??
          (projectId ? projectPathById.get(projectId) ?? null : null)
        if (!cwd || isCredentialPath(cwd)) continue

        const attr = registerProject(projectMap, cwd)
        const harnessId = normalizeHarnessId(
          pickStr(row, ['provider', 'harness', 'agent', 'runtime']) ??
            pickStr(payload, ['provider', 'harness', 'agent', 'runtime']),
        )
        const nativeSessionId =
          pickStr(row, [
            'provider_session_id',
            'native_session_id',
            'external_session_id',
            'cli_session_id',
            'session_id',
          ]) ??
          pickStr(payload, [
            'providerSessionId',
            'nativeSessionId',
            'externalSessionId',
            'cliSessionId',
          ])
        const configDirRaw =
          pickStr(row, ['config_dir']) ?? pickStr(payload, ['configDir']) ?? null
        const canonicalConfigDir =
          configDirRaw && !isCredentialPath(configDirRaw) ? canonicalizePath(configDirRaw) : null
        const turns = turnsByThread.get(tid)
        const title =
          pickStr(row, ['title', 'name', 'summary']) ??
          pickStr(payload, ['title', 'name', 'summary']) ??
          turns?.find((t) => t.role === 'user')?.text.slice(0, 80) ??
          `T3 thread (${basename(cwd)})`
        const branch =
          pickStr(row, ['branch', 'git_branch']) ??
          pickStr(payload, ['branch', 'gitBranch']) ??
          attr.branch
        const model =
          pickStr(row, ['model', 'model_id']) ??
          pickStr(payload, ['model', 'modelId']) ??
          undefined
        const tier = nativeSessionId ? 'A' : 'C'

        sessions.push({
          dedupeKey: makeSessionDedupeKey(harnessId, canonicalConfigDir, nativeSessionId, `t3:${tid}`),
          source: 't3',
          harnessId,
          canonicalConfigDir,
          nativeSessionId,
          title,
          cwd: canonicalizePath(cwd),
          projectRoot: attr.projectRoot,
          externalWorktree: attr.isWorktree || cwd.includes('/.t3/worktrees/') || cwd.includes('\\.t3\\worktrees\\'),
          ...(branch ? { branch } : {}),
          tier,
          ...(model ? { model } : {}),
          createdAt: toIso(row.created_at ?? payload?.createdAt),
          updatedAt: toIso(row.updated_at ?? payload?.updatedAt ?? row.created_at),
          turnCount: turns ? turns.length : undefined,
          ...(tier === 'C' && turns && turns.length > 0 ? { transcript: turns.slice(0, 200) } : {}),
        })
      }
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
      if (pathExists(join(wtPath, '.git'))) {
        registerProject(projectMap, wtPath)
      }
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

  const dbV2 = join(roots.userdataDir, 'statev2.sqlite')
  const dbLegacy = join(roots.userdataDir, 'state.sqlite')
  if (isFile(dbV2)) {
    scanT3Database(dbV2, projectMap, sessions, skipped, warnings)
  } else if (isFile(dbLegacy)) {
    scanT3Database(dbLegacy, projectMap, sessions, skipped, warnings)
  }

  scanT3Worktrees(roots.worktreesDir, projectMap)

  for (const project of projectMap.values()) {
    const t3JsonPath = join(project.path, 't3.json')
    if (isFile(t3JsonPath)) {
      const content = safeReadText(t3JsonPath, 64 * 1024)
      if (content) {
        const preview = content.replace(/\s+/g, ' ').trim().slice(0, 220)
        repoInitScripts.push({
          source: 't3',
          projectPath: project.path,
          filename: 't3.json',
          filePath: t3JsonPath,
          preview,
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
