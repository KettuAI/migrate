import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { scanSources } from '../dist/lib.mjs'

test('Orca: reads sessions and messages from agent-session-domain.db', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-sessions-'))
  try {
    const appData = join(root, 'app-data')
    const repo = join(root, 'code', 'demo')
    const botHome = join(root, 'bots', 'helper')
    const claudeHome = join(root, 'claude-home')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(botHome, { recursive: true })
    mkdirSync(appData, { recursive: true })
    mkdirSync(join(claudeHome, 'projects', 'demo'), { recursive: true })
    writeFileSync(join(claudeHome, 'projects', 'demo', 'native-1.jsonl'), '{}\n')

    const state = new DatabaseSync(join(appData, 'profile-state.db'))
    state.exec('CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT)')
    const put = state.prepare('INSERT INTO profile_state_documents VALUES (?, ?)')
    put.run('repos', JSON.stringify([{ id: 'r1', path: repo, displayName: 'Demo', hiddenAt: 1 }]))
    put.run('folderWorkspaces', JSON.stringify([{ id: 'f1', folderPath: botHome }]))
    state.close()

    const db = new DatabaseSync(join(appData, 'agent-session-domain.db'))
    db.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
      CREATE TABLE journal_chat_state (session_id TEXT, epoch TEXT, last_activity_at INTEGER);
      CREATE TABLE journal_items (session_id TEXT, epoch TEXT, ordinal INTEGER, sequence INTEGER,
        sequence_index INTEGER, hidden INTEGER, root INTEGER, kind TEXT, message_role TEXT,
        payload_json TEXT);
    `)
    const record = db.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
    const add = (id, workspaceId, extra) =>
      record.run(
        id,
        JSON.stringify({
          provider: 'claude',
          location: { workspaceId, executionHostId: 'local' },
          accountHome: { path: claudeHome },
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
          ...extra,
        }),
      )
    add('s-native', `r1::${repo}`, {
      conversationName: 'Resumable',
      providerHandleChain: [{ handle: { provider: 'claude', sessionId: 'native-1' } }],
    })
    add('s-replica', `r1::${join(root, 'code', 'removed-worktree')}`, {
      provider: 'antigravity',
      accountHome: { path: join(appData, 'antigravity-chat') },
      providerHandleChain: [{ handle: { nativeId: 'agy-1' } }],
    })
    add('s-bot', 'folder:f1', { providerHandleChain: [] })
    add('s-empty', `r1::${repo}`, { providerHandleChain: [] })

    const item = db.prepare('INSERT INTO journal_items VALUES (?,?,?,?,0,?,?,?,?,?)')
    const say = (sid, n, role, text, { hidden = 0, rootRow = 1, epoch = 'e2' } = {}) =>
      item.run(sid, epoch, n, n, hidden, rootRow, 'message', role,
        JSON.stringify({ body: { blocks: [{ type: 'text', text }] }, observedAt: 1700000001000 }))
    for (const sid of ['s-replica', 's-bot']) {
      db.prepare('INSERT INTO journal_chat_state VALUES (?,?,?)').run(sid, 'e2', 1700000500000)
    }
    say('s-replica', 1, 'user', 'old epoch', { epoch: 'e1' })
    say('s-replica', 2, 'user', 'first question')
    say('s-replica', 3, 'reasoning', 'thinking')
    say('s-replica', 4, 'assistant', 'subagent chatter', { rootRow: 0 })
    say('s-replica', 5, 'assistant', 'hidden', { hidden: 1 })
    say('s-replica', 6, 'assistant', 'the answer')
    say('s-bot', 1, 'user', 'bot question')
    db.close()

    const plan = scanSources(['orca'], { sourceDir: root })
    assert.deepEqual(plan.warnings, [])
    const byTitle = Object.fromEntries(plan.sessions.map((s) => [s.title, s]))
    assert.deepEqual(Object.keys(byTitle).sort(), ['Resumable', 'bot question', 'first question'])

    const native = byTitle.Resumable
    assert.equal(native.tier, 'A')
    assert.equal(native.nativeSessionId, 'native-1')
    assert.equal(native.harnessId, 'claude-code')
    assert.equal(native.transcript, undefined)

    const replica = byTitle['first question']
    assert.equal(replica.tier, 'C')
    assert.equal(replica.canonicalConfigDir, null)
    assert.equal(replica.projectRoot, repo)
    assert.equal(replica.externalWorktree, true)
    assert.equal(replica.updatedAt, new Date(1700000500000).toISOString())
    assert.deepEqual(replica.transcript.map((t) => t.text), ['first question', 'the answer'])

    // A hidden project with history keeps its Orca name and is not reported as skipped.
    assert.deepEqual(plan.projects.map((p) => p.name), ['Demo'])
    assert.ok(!plan.skipped.some((s) => s.label === 'Project Demo'))
    assert.deepEqual(plan.projects[0].worktreePaths, [])
    assert.ok(plan.skipped.some((s) => s.label === '1 empty sessions'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
