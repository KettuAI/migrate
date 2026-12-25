import { homedir } from 'node:os'
import type {
  AdapterScanOptions,
  AdapterScanResult,
  DetectedSource,
  MigratedBot,
  MigratedProject,
  MigratedRepoInitScript,
  MigratedSession,
  MigrationPlanV1,
  MigrationWarning,
  SkippedItem,
  SourceId,
} from './contract.js'
import { fitPlan } from './bounds.js'
import { detectOrca, scanOrca } from './adapters/orca.js'
import { detectPaseo, scanPaseo } from './adapters/paseo.js'
import { detectT3, scanT3 } from './adapters/t3.js'
import { counted } from './transcript.js'

export * from './contract.js'
export { fitPlan, MAX_TRANSCRIPT_BYTES } from './bounds.js'
export { typedText } from './transcript.js'
export { exportStandardBundle } from './exporter.js'
export { detectSecretInText, isCredentialPath, isSafeSubpath } from './security.js'
export { resolveGitAttribution } from './fs-utils.js'

declare const __KETTU_MIGRATE_VERSION__: string | undefined

export const MIGRATOR_VERSION =
  typeof __KETTU_MIGRATE_VERSION__ === 'string' ? __KETTU_MIGRATE_VERSION__ : '0.1.0'

export const ALL_SOURCES: readonly SourceId[] = ['orca', 't3', 'paseo']

export function defaultScanOptions(overrides?: Partial<AdapterScanOptions>): AdapterScanOptions {
  return {
    homeDir: overrides?.homeDir ?? homedir(),
    platform: overrides?.platform ?? process.platform,
    env: overrides?.env ?? process.env,
    ...(overrides?.sourceDir ? { sourceDir: overrides.sourceDir } : {}),
  }
}

export function detectSources(
  sources: readonly SourceId[] = ALL_SOURCES,
  overrides?: Partial<AdapterScanOptions>,
): DetectedSource[] {
  const opts = defaultScanOptions(overrides)
  return sources.map((source) => {
    switch (source) {
      case 'orca':
        return detectOrca(opts)
      case 't3':
        return detectT3(opts)
      case 'paseo':
        return detectPaseo(opts)
    }
  })
}

export function scanSources(
  sources: readonly SourceId[] = ALL_SOURCES,
  overrides?: Partial<AdapterScanOptions>,
): MigrationPlanV1 {
  const opts = defaultScanOptions(overrides)
  const results: AdapterScanResult[] = sources.map((source) => {
    switch (source) {
      case 'orca':
        return scanOrca(opts)
      case 't3':
        return scanT3(opts)
      case 'paseo':
        return scanPaseo(opts)
    }
  })

  // Merge and deduplicate projects by canonical path
  const projectByPath = new Map<string, MigratedProject>()
  for (const r of results) {
    for (const proj of r.projects) {
      const existing = projectByPath.get(proj.path)
      if (!existing) {
        projectByPath.set(proj.path, { ...proj, worktreePaths: [...proj.worktreePaths] })
      } else {
        for (const wt of proj.worktreePaths) {
          if (!existing.worktreePaths.includes(wt)) existing.worktreePaths.push(wt)
        }
      }
    }
  }

  // Merge and deduplicate sessions by (harnessId, canonicalConfigDir, nativeSessionId)
  const sessionByKey = new Map<string, MigratedSession>()
  for (const r of results) {
    for (const s of r.sessions) {
      const existing = sessionByKey.get(s.dedupeKey)
      if (!existing) {
        sessionByKey.set(s.dedupeKey, s)
      } else {
        // Prefer Tier A over Tier C, or richer transcript / newer updatedAt
        const rank = (t: MigratedSession['tier']) => (t === 'A' ? 3 : t === 'B' ? 2 : 1)
        if (rank(s.tier) > rank(existing.tier)) {
          sessionByKey.set(s.dedupeKey, s)
        }
      }
    }
  }

  const skipped: SkippedItem[] = results.flatMap((r) => r.skipped)
  const warnings: MigrationWarning[] = results.flatMap((r) => r.warnings)

  // A session with neither text nor a record to resume would only open as an empty one.
  const sessions = [...sessionByKey.values()].filter(
    (s) => s.transcript?.length || (s.tier !== 'C' && s.nativeSessionId),
  )
  if (sessions.length < sessionByKey.size && results[0]) {
    skipped.push({
      source: results[0].detected.source,
      category: 'unsupported',
      label: counted(sessionByKey.size - sessions.length, 'session'),
      reason: 'Their messages could not be read',
    })
  }

  const bots: MigratedBot[] = results.flatMap((r) => r.bots)
  const repoInitScripts: MigratedRepoInitScript[] = []
  const seenScripts = new Set<string>()
  for (const r of results) {
    for (const script of r.repoInitScripts) {
      if (!seenScripts.has(script.filePath)) {
        seenScripts.add(script.filePath)
        repoInitScripts.push(script)
      }
    }
  }

  return fitPlan({
    schemaVersion: 1,
    migratorVersion: MIGRATOR_VERSION,
    generatedAt: new Date().toISOString(),
    sources: results.map((r) => r.detected),
    projects: [...projectByPath.values()],
    sessions,
    bots,
    repoInitScripts,
    skipped,
    warnings,
  })
}
