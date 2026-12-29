import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { MigrationPlanV1 } from './contract.js'
import { slugify } from './fs-utils.js'

export interface ExportBundleSummary {
  outDir: string
  manifestPath: string
  botCount: number
  sessionTranscriptCount: number
}

/**
 * Writes a portable Kettu Standard Migration Bundle directory that can be inspected
 * by the user and imported offline into Kettu via Settings › Import & Migration
 * or Import Bot.
 */
export function exportStandardBundle(plan: MigrationPlanV1, outDirInput: string): ExportBundleSummary {
  const outDir = resolve(outDirInput)
  mkdirSync(outDir, { recursive: true })

  const manifestPath = join(outDir, 'kettu-migration.json')
  writeFileSync(manifestPath, JSON.stringify(plan, null, 2) + '\n', 'utf8')

  let botCount = 0
  if (plan.bots.length > 0) {
    const botsRoot = join(outDir, 'bots')
    mkdirSync(botsRoot, { recursive: true })
    const usedSlugs = new Set<string>()

    for (const bot of plan.bots) {
      let slug = slugify(bot.name || bot.handle)
      while (usedSlugs.has(slug)) slug = `${slug}-${usedSlugs.size + 1}`
      usedSlugs.add(slug)

      const botDir = join(botsRoot, slug)
      mkdirSync(botDir, { recursive: true })
      writeFileSync(
        join(botDir, 'bot.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            source: bot.source,
            name: bot.name,
            handle: bot.handle,
            description: bot.description,
            skillRefs: bot.skillRefs,
            routines: bot.routines,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      )

      if (bot.roleMarkdown) {
        writeFileSync(join(botDir, 'ROLE.md'), bot.roleMarkdown, 'utf8')
      }

      // Kettu's offline importer reads only memory/ itself, so journals go there, within 255 bytes.
      const flat = bot.memories.filter((mem) => !mem.filename.startsWith('memory/journal/'))
      const taken = new Set(flat.map((mem) => basename(mem.filename).toLowerCase()))
      for (const mem of bot.memories) {
        if (mem.filename === 'MEMORY.md') {
          writeFileSync(join(botDir, 'MEMORY.md'), mem.content, 'utf8')
        } else {
          const memDir = join(botDir, 'memory')
          mkdirSync(memDir, { recursive: true })
          let safeName = basename(mem.filename)
          if (mem.filename.startsWith('memory/journal/')) {
            const chars = [...basename(safeName, '.md')]
            for (let n = 1; n === 1 || taken.has(safeName.toLowerCase()); n++) {
              const head = n > 1 ? `journal-${n}-` : 'journal-'
              while (Buffer.byteLength(safeName = `${head}${chars.join('')}.md`) > 255) chars.pop()
            }
            taken.add(safeName.toLowerCase())
          }
          writeFileSync(join(memDir, safeName), mem.content, 'utf8')
        }
      }
      botCount += 1
    }
  }

  let sessionTranscriptCount = 0
  const seedSessions = plan.sessions.filter((s) => s.transcript && s.transcript.length > 0)
  if (seedSessions.length > 0) {
    const sessionsRoot = join(outDir, 'sessions')
    mkdirSync(sessionsRoot, { recursive: true })
    for (let i = 0; i < seedSessions.length; i++) {
      const s = seedSessions[i]!
      writeFileSync(
        join(sessionsRoot, `session-${String(i + 1).padStart(3, '0')}.json`),
        JSON.stringify(
          {
            dedupeKey: s.dedupeKey,
            source: s.source,
            harnessId: s.harnessId,
            title: s.title,
            cwd: s.cwd,
            projectRoot: s.projectRoot,
            externalWorktree: s.externalWorktree,
            branch: s.branch,
            transcript: s.transcript,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      )
      sessionTranscriptCount += 1
    }
  }

  return { outDir, manifestPath, botCount, sessionTranscriptCount }
}
