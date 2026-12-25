import { readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import type {
  AdapterScanOptions,
  AdapterScanResult,
  MigratedProject,
  MigratedSession,
  MigratedTranscriptTurn,
  MigrationWarning,
  SkippedItem,
} from '../contract.js'
import {
  canonicalizePath,
  isDirectory,
  isFile,
  makeSessionDedupeKey,
  normalizeHarnessId,
  pathExists,
  resolveGitAttribution,
  safeReadJson,
  slugify,
} from '../fs-utils.js'
import { detectSecretInText, isCredentialPath, isSafeSubpath } from '../security.js'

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

  // Walk ~/.paseo/agents/<group>/*.json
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
      if (!parsed || typeof parsed !== 'object') return
      const records = Array.isArray(parsed)
        ? parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        : [parsed as Record<string, unknown>]

      for (const rec of records) {
        if (rec.internal === true || pickStr(rec, ['deletedAt']) !== null || rec.deleted === true) {
          continue
        }
        scanObjectForCredentials(rec, `agents/${groupName}/${basename(filePath)}`, skipped)
        const cwd = pickStr(rec, ['cwd', 'workingDirectory', 'workspacePath', 'worktreePath', 'projectPath'])
        if (!cwd || isCredentialPath(cwd)) continue

        const attr = registerProject(projectMap, cwd)
        const harnessId = normalizeHarnessId(extractProvider(rec) ?? groupName)
        const nativeSessionId = extractNativeSessionId(rec)
        const configDirRaw = pickStr(rec, ['configDir', 'configHome'])
        const canonicalConfigDir =
          configDirRaw && !isCredentialPath(configDirRaw) ? canonicalizePath(configDirRaw) : null

        const rawMessages = Array.isArray(rec.messages) ? rec.messages : []
        const transcript: MigratedTranscriptTurn[] = []
        for (const m of rawMessages) {
          if (!m || typeof m !== 'object') continue
          const mr = m as Record<string, unknown>
          const roleRaw = (pickStr(mr, ['role', 'author']) ?? '').toLowerCase()
          const role: 'user' | 'assistant' | null =
            roleRaw === 'user' || roleRaw === 'human'
              ? 'user'
              : roleRaw === 'assistant' || roleRaw === 'agent'
                ? 'assistant'
                : null
          const text = pickStr(mr, ['text', 'content', 'message'])
          if (!role || !text) continue
          if (detectSecretInText(text)) {
            skipped.push({
              source: 'paseo',
              category: 'credential',
              label: `Message in ${basename(filePath)}`,
              reason: 'Message matched a secret pattern and was omitted',
            })
            continue
          }
          transcript.push({ role, text: text.slice(0, 8000) })
        }

        const title =
          pickStr(rec, ['title', 'name', 'summary']) ??
          transcript.find((t) => t.role === 'user')?.text.slice(0, 80) ??
          `Paseo session (${basename(cwd)})`
        const model = extractModel(rec)
        const branch = pickStr(rec, ['branch', 'gitBranch']) ?? attr.branch
        const tier = nativeSessionId ? 'A' : 'C'

        sessions.push({
          dedupeKey: makeSessionDedupeKey(
            harnessId,
            canonicalConfigDir,
            nativeSessionId,
            `paseo:${groupName}:${basename(filePath)}:${sessions.length}`,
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
          tier,
          ...(model ? { model } : {}),
          createdAt: pickStr(rec, ['createdAt', 'created_at']) ?? undefined,
          updatedAt:
            pickStr(rec, ['updatedAt', 'updated_at', 'lastActivityAt', 'lastUserMessageAt', 'lastActiveAt']) ??
            undefined,
          turnCount: transcript.length > 0 ? transcript.length : undefined,
          ...(tier === 'C' && transcript.length > 0 ? { transcript: transcript.slice(0, 200) } : {}),
        })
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
