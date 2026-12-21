import {
  ALL_SOURCES,
  MIGRATOR_VERSION,
  detectSources,
  exportStandardBundle,
  scanSources,
  type SourceId,
} from './index.js'

const HELP = `kettu-migrate v${MIGRATOR_VERSION}

Read-only pure-JS migrator for Kettu (Orca, T3 Code, Paseo).

Usage:
  kettu-migrate detect [--source orca|t3|paseo|all] [--source-dir <dir>] [--json]
  kettu-migrate scan   [--source orca|t3|paseo|all] [--source-dir <dir>] [--json]
  kettu-migrate export --source orca|t3|paseo|all --out <dir> [--source-dir <dir>] [--json]
  kettu-migrate --version
  kettu-migrate --help
`

function parseSources(raw: string | undefined): SourceId[] {
  if (!raw || raw === 'all') return [...ALL_SOURCES]
  const list = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  const out: SourceId[] = []
  for (const item of list) {
    if (item === 'orca' || item === 't3' || item === 'paseo') {
      if (!out.includes(item)) out.push(item)
    } else {
      throw new Error(`Unknown source "${item}". Expected one of: orca, t3, paseo, all`)
    }
  }
  return out
}

function parseArgs(argv: string[]): {
  command: string
  flags: Record<string, string | boolean>
} {
  const flags: Record<string, string | boolean> = {}
  const positional: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '-h' || arg === '--help') {
      flags.help = true
    } else if (arg === '-v' || arg === '--version') {
      flags.version = true
    } else if (arg === '--json') {
      flags.json = true
    } else if (arg === '--source' || arg === '--source-dir' || arg === '--out' || arg === '--home-dir') {
      const next = argv[++i]
      if (!next) throw new Error(`Missing value for ${arg}`)
      flags[arg.slice(2)] = next
    } else if (arg.startsWith('--') && arg.includes('=')) {
      const idx = arg.indexOf('=')
      flags[arg.slice(2, idx)] = arg.slice(idx + 1)
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      positional.push(arg)
    }
  }

  return { command: positional[0] ?? '', flags }
}

function main(): void {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(2)
  }

  if (parsed.flags.version) {
    process.stdout.write(`${MIGRATOR_VERSION}\n`)
    return
  }
  if (parsed.flags.help || !parsed.command) {
    process.stdout.write(HELP)
    return
  }

  let sources: SourceId[]
  try {
    sources = parseSources(typeof parsed.flags.source === 'string' ? parsed.flags.source : undefined)
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(2)
  }

  const overrides = {
    ...(typeof parsed.flags['source-dir'] === 'string'
      ? { sourceDir: parsed.flags['source-dir'] }
      : {}),
    ...(typeof parsed.flags['home-dir'] === 'string' ? { homeDir: parsed.flags['home-dir'] } : {}),
  }

  if (parsed.command === 'detect') {
    const detected = detectSources(sources, overrides)
    if (parsed.flags.json) {
      process.stdout.write(
        JSON.stringify({ schemaVersion: 1, migratorVersion: MIGRATOR_VERSION, sources: detected }, null, 2) +
          '\n',
      )
    } else {
      for (const s of detected) {
        process.stdout.write(
          `${s.label.padEnd(8)} ${s.detected ? 'detected' : 'not found'}${s.foundPaths.length ? ` (${s.foundPaths.join(', ')})` : ''}\n`,
        )
      }
    }
    return
  }

  if (parsed.command === 'scan') {
    const plan = scanSources(sources, overrides)
    if (parsed.flags.json) {
      process.stdout.write(JSON.stringify(plan, null, 2) + '\n')
    } else {
      process.stdout.write(
        `Scanned ${sources.join(', ')}: ${plan.projects.length} projects, ${plan.sessions.length} sessions, ${plan.bots.length} bots, ${plan.repoInitScripts.length} repo init scripts, ${plan.skipped.length} skipped.\n`,
      )
    }
    return
  }

  if (parsed.command === 'export') {
    const outDir = typeof parsed.flags.out === 'string' ? parsed.flags.out : ''
    if (!outDir) {
      process.stderr.write('export requires --out <dir>\n')
      process.exit(2)
    }
    const plan = scanSources(sources, overrides)
    const summary = exportStandardBundle(plan, outDir)
    if (parsed.flags.json) {
      process.stdout.write(JSON.stringify({ schemaVersion: 1, ...summary }, null, 2) + '\n')
    } else {
      process.stdout.write(
        `Exported migration bundle to ${summary.outDir} (${summary.botCount} bots, ${summary.sessionTranscriptCount} transcripts).\n`,
      )
    }
    return
  }

  process.stderr.write(`Unknown command "${parsed.command}". Run with --help for usage.\n`)
  process.exit(2)
}

main()
