import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { scanSources } from '../dist/lib.mjs'

test('Orca: carries Bot schedules from the profile state, paused', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-schedules-'))
  try {
    const appData = join(root, 'app-data')
    const botHome = join(root, 'bots', 'helper')
    mkdirSync(appData, { recursive: true })
    mkdirSync(botHome, { recursive: true })
    writeFileSync(join(botHome, 'SOUL.md'), '# Helper\n\nHelps.\n')

    const state = new DatabaseSync(join(appData, 'profile-state.db'))
    state.exec('CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT)')
    const put = state.prepare('INSERT INTO profile_state_documents VALUES (?, ?)')
    put.run('bots', JSON.stringify([{ id: 'bot-1', folder: 'helper' }]))
    put.run(
      'automations',
      JSON.stringify([
        { name: 'Morning', prompt: 'Summarize', rrule: '30 9 * * *', enabled: true, bot: { botId: 'bot-1' } },
        { name: 'Rule', prompt: 'x', rrule: 'FREQ=DAILY;BYHOUR=9', bot: { botId: 'bot-1' } },
        { name: 'Project job', prompt: 'x', rrule: '0 * * * *' },
      ]),
    )
    state.close()

    const plan = scanSources(['orca'], { sourceDir: root })
    assert.deepEqual(plan.bots[0].routines, [
      { name: 'Morning', schedule: '30 9 * * *', prompt: 'Summarize', enabled: false },
    ])
    assert.deepEqual(
      plan.skipped.map((s) => s.label).sort(),
      ['Automation Project job', 'Automation Rule'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
