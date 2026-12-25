import { counted } from './transcript.js'
import type { MigratedSession, MigrationPlanV1, SkippedItem } from './contract.js'

// Kettu refuses a plan whose lists are too long, cuts longer text, and stops reading the output at
// 16 MiB. These stay within all of it, so that no odd entry ever costs the user the migration.
const MAX_PROJECTS = 2_000
const MAX_SESSIONS = 10_000
const MAX_BOTS = 200
const MAX_MEMORIES = 500
const MAX_ROUTINES = 200
const MAX_SKILLS = 200
const MAX_SCRIPTS = 500
const MAX_SKIPPED = 5_000
const MAX_WARNINGS = 2_000
const MAX_WORKTREES = 500
const MAX_PATH = 4_096
export const MAX_TRANSCRIPT_BYTES = 10 * 1024 * 1024
/** What an older session keeps of its transcript once the newer ones have used the budget up. */
const SHORT_TRANSCRIPT_TURNS = 10
const SHORT_TURN_CHARS = 1_000

/** Cuts without leaving half of a surrogate pair behind. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const end = text.slice(0, max - 1)
  return `${/[\uD800-\uDBFF]$/.test(end) ? end.slice(0, -1) : end}…`
}

function short(text: string | undefined, max: number): string | undefined {
  return text && text.length <= max ? text : undefined
}

function byNewest(a: MigratedSession, b: MigratedSession): number {
  return (b.updatedAt ?? b.createdAt ?? '').localeCompare(a.updatedAt ?? a.createdAt ?? '')
}

/** Shortens or drops what is over Kettu's limits, and says in `skipped` what was left out. */
export function fitPlan(plan: MigrationPlanV1): MigrationPlanV1 {
  const skipped: SkippedItem[] = plan.skipped.map((item) => ({
    ...item,
    label: cut(item.label, 200),
    reason: cut(item.reason, 400),
    ...(item.path !== undefined ? { path: short(item.path, MAX_PATH) } : {}),
  }))
  const source = plan.sources[0]?.source ?? 'orca'
  const leftOut = (count: number, what: string, reason: string): void => {
    if (count > 0) skipped.push({ source, category: 'unsupported', label: counted(count, what), reason })
  }

  const newest = plan.sessions
    .filter(
      (s) => s.cwd.length <= MAX_PATH && s.projectRoot.length <= MAX_PATH && s.dedupeKey.length <= 1024,
    )
    .sort(byNewest)
  leftOut(plan.sessions.length - newest.length, 'session', 'Their folder path is too long')
  leftOut(newest.length - MAX_SESSIONS, 'older session', `Only the newest ${MAX_SESSIONS} are migrated`)

  let bytes = 0
  let shortened = 0
  const sessions = newest.slice(0, MAX_SESSIONS).map((s): MigratedSession => {
    let transcript = s.transcript
    if (transcript) {
      const size = Buffer.byteLength(JSON.stringify(transcript))
      if (bytes + size <= MAX_TRANSCRIPT_BYTES) {
        bytes += size
      } else {
        shortened++
        transcript = transcript
          .slice(-SHORT_TRANSCRIPT_TURNS)
          .map((turn) => ({ ...turn, text: cut(turn.text, SHORT_TURN_CHARS) }))
      }
    }
    return {
      ...s,
      title: cut(s.title, 200),
      branch: short(s.branch, 256),
      model: short(s.model, 256),
      ...(transcript ? { transcript } : {}),
    }
  })
  leftOut(shortened, 'older session', 'Only their last messages were kept, to stay within the size limit')

  const projects = plan.projects
    .filter((p) => p.path.length <= MAX_PATH)
    .map((p) => ({
      ...p,
      id: cut(p.id, 200),
      name: cut(p.name, 200),
      defaultBranch: short(p.defaultBranch, 256),
      worktreePaths: p.worktreePaths.filter((w) => w.length <= MAX_PATH).slice(0, MAX_WORKTREES),
    }))
  leftOut(projects.length - MAX_PROJECTS, 'projects', `Only ${MAX_PROJECTS} are migrated`)

  const bots = plan.bots.slice(0, MAX_BOTS).map((bot) => ({
    ...bot,
    name: cut(bot.name, 120),
    handle: cut(bot.handle, 120),
    memories: bot.memories.slice(0, MAX_MEMORIES),
    routines: bot.routines.filter((r) => r.schedule.length <= 128).slice(0, MAX_ROUTINES),
    skillRefs: bot.skillRefs.filter((r) => r.length <= 256).slice(0, MAX_SKILLS),
  }))
  leftOut(plan.bots.length - MAX_BOTS, 'Bots', `Only ${MAX_BOTS} are migrated`)

  if (skipped.length > MAX_SKIPPED) {
    const more = skipped.length - MAX_SKIPPED + 1
    skipped.length = MAX_SKIPPED - 1
    leftOut(more, 'more items', 'Not listed one by one')
  }
  return {
    ...plan,
    projects: projects.slice(0, MAX_PROJECTS),
    sessions,
    bots,
    repoInitScripts: plan.repoInitScripts.slice(0, MAX_SCRIPTS),
    skipped,
    warnings: plan.warnings
      .slice(0, MAX_WARNINGS)
      .map((w) => ({ ...w, message: cut(w.message, 1_000) })),
  }
}
