export type SourceId = 'orca' | 't3' | 'paseo'

export type ImportTier = 'A' | 'B' | 'C'

export interface DetectedSource {
  source: SourceId
  label: string
  detected: boolean
  inspectedPaths: string[]
  foundPaths: string[]
  summaryHint?: string
}

export interface MigratedProject {
  id: string
  source: SourceId
  name: string
  path: string
  worktreePaths: string[]
  defaultBranch?: string
}

export interface MigratedTranscriptTurn {
  role: 'user' | 'assistant'
  text: string
  timestamp?: string
}

export interface MigratedSession {
  /** Cross-source deduplication key: (harnessId, canonicalConfigDir, nativeSessionId) or source fallback */
  dedupeKey: string
  source: SourceId
  harnessId: string
  canonicalConfigDir: string | null
  nativeSessionId: string | null
  title: string
  /** True execution working directory (must be preserved for native resume) */
  cwd: string
  /** Attributed main repository root or folder path */
  projectRoot: string
  externalWorktree: boolean
  branch?: string
  tier: ImportTier
  model?: string
  createdAt?: string
  updatedAt?: string
  turnCount?: number
  /**
   * Text turns (never includes secrets): all there is of a Tier C session, and in Tier A what is
   * left when the agent turns out to have no record of it, which is not known here for every agent.
   */
  transcript?: MigratedTranscriptTurn[]
}

export interface MigratedBotMemory {
  filename: string
  content: string
}

export interface MigratedBotRoutine {
  name: string
  schedule: string
  prompt?: string
  /** Always false on import to prevent duplicate cron runs across tools */
  enabled: false
}

export interface MigratedBot {
  id: string
  source: SourceId
  name: string
  handle: string
  description?: string
  roleMarkdown: string
  memories: MigratedBotMemory[]
  skillRefs: string[]
  routines: MigratedBotRoutine[]
  sourcePath: string
}

export interface MigratedRepoInitScript {
  source: SourceId
  projectPath: string
  filename: string
  filePath: string
  preview: string
  /** Always false by default; Kettu requires explicit user opt-in and never executes during migration */
  defaultSelected: false
}

export interface SkippedItem {
  source: SourceId
  category: 'credential' | 'secret-memory' | 'auth-home' | 'symlink-escape' | 'unsupported'
  label: string
  reason: string
  path?: string
}

export interface MigrationWarning {
  source: SourceId
  code: string
  message: string
  path?: string
}

export interface MigrationPlanV1 {
  schemaVersion: 1
  migratorVersion: string
  generatedAt: string
  sources: DetectedSource[]
  projects: MigratedProject[]
  sessions: MigratedSession[]
  bots: MigratedBot[]
  repoInitScripts: MigratedRepoInitScript[]
  skipped: SkippedItem[]
  warnings: MigrationWarning[]
}

export interface AdapterScanOptions {
  homeDir: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  /** Optional root directory override for testing or custom installations */
  sourceDir?: string
}

export interface AdapterScanResult {
  detected: DetectedSource
  projects: MigratedProject[]
  sessions: MigratedSession[]
  bots: MigratedBot[]
  repoInitScripts: MigratedRepoInitScript[]
  skipped: SkippedItem[]
  warnings: MigrationWarning[]
}
