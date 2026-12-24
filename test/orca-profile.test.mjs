import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { scanSources } from '../dist/lib.mjs'

test('Orca: reads the project list from the active profile', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-profile-'))
  try {
    const appData = join(root, 'app-data')
    const profile = join(appData, 'profiles', 'local-test')
    mkdirSync(profile, { recursive: true })
    writeFileSync(
      join(appData, 'orca-profile-index.json'),
      JSON.stringify({ activeProfileId: 'local-test', profiles: [{ id: 'local-test' }] }),
    )
    const shown = join(root, 'code', 'shown')
    const nested = join(root, 'code', 'shown', 'nested')
    const hidden = join(root, 'code', 'hidden')
    mkdirSync(join(shown, '.git'), { recursive: true })
    mkdirSync(nested, { recursive: true })
    mkdirSync(hidden, { recursive: true })

    const db = new DatabaseSync(join(profile, 'profile-state.db'))
    db.exec('CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT)')
    const put = db.prepare('INSERT INTO profile_state_documents VALUES (?, ?)')
    put.run(
      'repos',
      JSON.stringify([
        { id: 'r1', path: shown, displayName: 'Shown Project', kind: 'git' },
        { id: 'r2', path: nested, displayName: 'Nested Folder', kind: 'folder' },
        { id: 'r3', path: hidden, displayName: 'Hidden', hiddenAt: 1700000000000 },
        { id: 'r4', path: join(root, 'code', 'gone'), displayName: 'Gone' },
        { id: 'r5', path: '/srv/remote', displayName: 'Remote', connectionId: 'ssh-1' },
      ]),
    )
    put.run('workspaceSession', JSON.stringify({ openFile: { path: join(root, 'code') } }))
    db.close()

    const plan = scanSources(['orca'], { sourceDir: root })
    assert.deepEqual(plan.projects.map((p) => p.name).sort(), ['Nested Folder', 'Shown Project'])
    assert.deepEqual(
      plan.skipped.map((s) => s.label).sort(),
      ['Project Gone', 'Project Hidden', 'Project Remote'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
