import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { scanSources } from '../dist/lib.mjs'

const CLAUDE_ID = '7f0f2c1e-0000-4000-8000-000000000001'
const CODEX_ID = '01a16f78-c67d-7363-b0f5-8d590ae1e48d'
const ARCHIVED_ID = '01a17354-91c2-7d08-a6be-2f1b7c90de35'
const FAKE_KEY = ['sk', 'ant', 'api03', 'shouldnotbemigrated123456'].join('-')

function withHome(run) {
  const home = mkdtempSync(join(tmpdir(), 'kettu-migrate-t3-'))
  try {
    const repo = join(home, 'code', 'app')
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/dev\n')
    mkdirSync(join(home, '.t3', 'userdata'), { recursive: true })
    run({ home, repo, userdata: join(home, '.t3', 'userdata') })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function keepClaudeRecord(configDir, id) {
  mkdirSync(join(configDir, 'projects', 'app'), { recursive: true })
  writeFileSync(join(configDir, 'projects', 'app', `${id}.jsonl`), '{}\n')
}

function createV2(path) {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT);
    CREATE TABLE projection_threads (thread_id TEXT, project_id TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT,
      default_provider TEXT, active_provider_thread_id TEXT, created_at TEXT, updated_at TEXT,
      deleted_at TEXT, payload_json TEXT, provider_instance_id TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, thread_id TEXT,
      payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, role TEXT,
      created_at TEXT, payload_json TEXT);
  `)
  const insert = db.prepare(
    'INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  return {
    db,
    project: (id, title, root, deletedAt = null) =>
      db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?)').run(id, title, root, deletedAt),
    thread: (id, { driver, nativeId, projectId = 'p1', deletedAt = null, instance = driver, title = `Thread ${id}`, payload = {} }) => {
      insert.run(
        id,
        projectId,
        title,
        driver,
        `pt-${id}`,
        '2026-12-20T09:00:00Z',
        '2026-12-20T09:30:00Z',
        deletedAt,
        JSON.stringify({ worktreePath: null, branch: null, modelSelection: { model: 'm-1' }, ...payload }),
        instance,
      )
      db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)').run(
        `pt-${id}`,
        id,
        JSON.stringify({ nativeThreadRef: nativeId ? { driver, nativeId } : null }),
      )
    },
    message: (threadId, n, role, text) =>
      db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?)').run(
        `${threadId}-${String(n).padStart(4, '0')}`,
        threadId,
        role,
        `2026-12-20T09:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}Z`,
        JSON.stringify({ role, text }),
      ),
  }
}

test('T3 Code v2: names the agent, resumes what is on disk and brings the text of the rest', () => {
  withHome(({ home, repo, userdata }) => {
    const store = createV2(join(userdata, 'statev2.sqlite'))
    store.project('p1', 'App', repo)
    store.project('p2', 'Gone', join(home, 'code', 'gone'))
    store.project('p3', 'Deleted', repo, '2026-12-01T00:00:00Z')
    keepClaudeRecord(join(home, '.claude'), CLAUDE_ID)
    const codex = join(home, '.codex', 'sessions', '2026', '10', '24')
    mkdirSync(codex, { recursive: true })
    writeFileSync(join(codex, `rollout-2026-10-24T12-52-29-${CODEX_ID}.jsonl.zst`), '')
    const archive = join(home, '.codex', 'archived_sessions')
    mkdirSync(archive, { recursive: true })
    writeFileSync(join(archive, `rollout-2026-10-25T08-00-00-${ARCHIVED_ID}.jsonl`), '')

    store.thread('claude', { driver: 'claudeAgent', nativeId: CLAUDE_ID })
    store.message('claude', 1, 'user', 'Hi')
    store.thread('codex', { driver: 'codex', nativeId: CODEX_ID })
    store.thread('archived', { driver: 'codex', nativeId: ARCHIVED_ID, title: '<task-notification>' })
    store.message('archived', 1, 'user', '<task-notification>b1 is done</task-notification>')
    store.message('archived', 2, 'user', 'Ask one')
    store.message('archived', 3, 'user', 'Ask two')
    store.thread('lost', { driver: 'claudeAgent', nativeId: 'no-longer-there' })
    for (let n = 1; n <= 250; n++) {
      store.message('lost', n, n % 2 ? 'user' : 'assistant', n === 249 ? `Key ${FAKE_KEY}` : `Message ${n}`)
    }
    store.thread('empty', { driver: 'claudeAgent', nativeId: null })
    store.thread('deleted', { driver: 'claudeAgent', nativeId: 'x', deletedAt: '2026-12-21T00:00:00Z' })
    store.message('deleted', 1, 'user', 'Hi')
    store.thread('gone', { driver: 'codex', nativeId: 'y', projectId: 'p2' })
    store.message('gone', 1, 'user', 'My folder was deleted')
    store.db.close()
    writeFileSync(join(userdata, 'auth.json'), '{}')
    writeFileSync(join(repo, 't3.json'), JSON.stringify({ setupCommand: 'pnpm install' }))
    const before = readdirSync(userdata)

    const plan = scanSources(['t3'], { homeDir: home })
    const byTitle = Object.fromEntries(plan.sessions.map((s) => [s.title, s]))
    assert.deepEqual(plan.warnings, [])
    assert.deepEqual(plan.projects.map((p) => [p.name, p.path]), [['App', repo]])
    assert.deepEqual(Object.keys(byTitle).sort(), ['Ask one', 'Thread claude', 'Thread codex', 'Thread gone', 'Thread lost'])
    assert.equal(byTitle['Thread gone'].transcript.length, 1, 'A deleted folder does not cost its history')

    const claude = byTitle['Thread claude']
    assert.equal(claude.harnessId, 'claude-code')
    assert.equal(claude.nativeSessionId, CLAUDE_ID)
    assert.equal(claude.tier, 'A')
    assert.equal(claude.transcript, undefined)
    assert.equal(claude.model, 'm-1')
    assert.equal(claude.turnCount, 1)
    assert.equal(byTitle['Thread codex'].tier, 'A', 'Codex still resumes a compressed rollout')
    assert.equal(byTitle['Ask one'].tier, 'A', 'What Codex archived can be opened again')

    const lost = byTitle['Thread lost']
    assert.equal(lost.tier, 'C')
    assert.equal(lost.turnCount, 250)
    assert.equal(lost.transcript.length, 200)
    assert.equal(lost.transcript.at(-1).text, 'Message 250', 'The latest part of a long thread is kept')
    assert.ok(!JSON.stringify(plan).includes(FAKE_KEY))

    const reasons = plan.skipped.map((s) => `${s.label}: ${s.reason}`).join('\n')
    assert.match(reasons, /1 empty session/)
    assert.match(reasons, /Project Gone: Project folder no longer exists/)
    assert.match(reasons, /1 message left out/)
    assert.match(reasons, /auth\.json/)
    assert.equal(plan.repoInitScripts[0]?.defaultSelected, false)
    assert.deepEqual(readdirSync(userdata), before, 'Nothing is left behind in the source folder')
  })
})

test('T3 Code v2: keeps scratch folders as working directories and lists only Git worktrees', () => {
  withHome(({ home, repo, userdata }) => {
    const scratch = join(userdata, 'scratch')
    const folder = join(scratch, 'session')
    mkdirSync(folder, { recursive: true })
    keepClaudeRecord(join(home, '.claude'), CLAUDE_ID)

    const linked = join(home, 'linked')
    const gitDir = join(repo, '.git', 'worktrees', 'linked')
    mkdirSync(gitDir, { recursive: true })
    mkdirSync(linked)
    writeFileSync(join(gitDir, 'commondir'), '../..\n')
    writeFileSync(join(linked, '.git'), `gitdir: ${gitDir}\n`)

    const store = createV2(join(userdata, 'statev2.sqlite'))
    store.project('p1', 'Scratch', scratch)
    store.project('p2', 'App', repo)
    store.thread('scratch', { driver: 'claudeAgent', nativeId: CLAUDE_ID, payload: { worktreePath: folder } })
    store.thread('linked', { driver: 'codex', projectId: 'p2', payload: { worktreePath: linked } })
    store.message('linked', 1, 'user', 'Hi')
    store.db.close()

    const plan = scanSources(['t3'], { homeDir: home })
    const session = plan.sessions.find((s) => s.cwd === folder)
    assert.equal(session.projectRoot, scratch)
    assert.equal(session.tier, 'A')
    assert.equal(session.externalWorktree, false)
    assert.deepEqual(plan.projects.find((p) => p.path === scratch).worktreePaths, [])
    assert.equal(plan.sessions.find((s) => s.cwd === linked).externalWorktree, true)
    assert.deepEqual(plan.projects.find((p) => p.path === repo).worktreePaths, [linked])
  })
})

test('T3 Code v2: a provider with its own folder is looked up there', () => {
  withHome(({ home, repo, userdata }) => {
    const store = createV2(join(userdata, 'statev2.sqlite'))
    store.project('p1', 'App', repo)
    const work = join(home, '.claude-work')
    keepClaudeRecord(work, CLAUDE_ID)
    store.thread('work', { driver: 'claudeAgent', nativeId: CLAUDE_ID, instance: 'claude_work' })
    store.db.close()
    writeFileSync(
      join(userdata, 'settings.json'),
      JSON.stringify({
        providerInstances: {
          claude_work: {
            driver: 'claudeAgent',
            config: { homePath: '~/.claude-work' },
            environment: [{ name: 'ANTHROPIC_API_KEY', value: FAKE_KEY, sensitive: true }],
          },
        },
      }),
    )
    const plan = scanSources(['t3'], { homeDir: home })
    assert.equal(plan.sessions[0]?.tier, 'A')
    assert.equal(plan.sessions[0]?.canonicalConfigDir, work)
    assert.ok(!JSON.stringify(plan).includes(FAKE_KEY))
  })
})

test('T3 Code v2: reads what a running T3 Code has not written back yet', () => {
  withHome(({ home, repo, userdata }) => {
    const store = createV2(join(userdata, 'statev2.sqlite'))
    store.project('p1', 'App', repo)
    store.thread('live', { driver: 'claudeAgent', nativeId: null })
    store.message('live', 1, 'user', 'Still in the log')
    const before = readdirSync(userdata)
    const plan = scanSources(['t3'], { homeDir: home })
    assert.equal(plan.sessions[0]?.transcript?.[0]?.text, 'Still in the log')
    assert.deepEqual(readdirSync(userdata), before)
    store.message('live', 2, 'user', 'And it can go on writing')
    store.db.close()
  })
})

test('T3 Code v1: reads state.sqlite', () => {
  withHome(({ home, repo, userdata }) => {
    const db = new DatabaseSync(join(userdata, 'state.sqlite'))
    db.exec(`
      CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT);
      CREATE TABLE projection_threads (thread_id TEXT, project_id TEXT, title TEXT, branch TEXT,
        worktree_path TEXT, model_selection_json TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
      CREATE TABLE projection_thread_messages (message_id TEXT, thread_id TEXT, role TEXT, text TEXT, created_at TEXT);
      CREATE TABLE provider_session_runtime (thread_id TEXT, provider_name TEXT, resume_cursor_json TEXT,
        provider_instance_id TEXT);
    `)
    db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'App', repo)
    const thread = db.prepare('INSERT INTO projection_threads VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?)')
    const model = JSON.stringify({ instanceId: 'codex', model: 'gpt-5' })
    thread.run('t1', 'p1', 'Resumable', model, '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', null)
    thread.run('t2', 'p1', 'Text only', model, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', null)
    thread.run('t3', 'p1', 'Deleted', model, null, null, '2026-10-03T00:00:00Z')
    db.prepare('INSERT INTO provider_session_runtime VALUES (?, ?, ?, NULL)').run(
      't1',
      'claudeAgent',
      JSON.stringify({ threadId: 't1', resume: CLAUDE_ID }),
    )
    const message = db.prepare('INSERT INTO projection_thread_messages VALUES (?, ?, ?, ?, ?)')
    message.run('m1', 't2', 'user', 'First', '2026-10-01T00:00:01Z')
    message.run('m2', 't2', 'assistant', 'Second', '2026-10-01T00:00:02Z')
    db.close()
    keepClaudeRecord(join(home, '.claude'), CLAUDE_ID)

    const plan = scanSources(['t3'], { homeDir: home })
    assert.deepEqual(
      plan.sessions.map((s) => [s.title, s.harnessId, s.tier, s.nativeSessionId, s.transcript?.length]),
      [
        ['Resumable', 'claude-code', 'A', CLAUDE_ID, undefined],
        ['Text only', 'codex', 'C', null, 2],
      ],
    )
  })
})

test('T3 Code: a database in an unknown shape is reported, not taken for an empty one', () => {
  withHome(({ home, userdata }) => {
    const db = new DatabaseSync(join(userdata, 'statev2.sqlite'))
    db.exec('CREATE TABLE orchestration_v3_threads (id TEXT)')
    db.close()
    const plan = scanSources(['t3'], { homeDir: home })
    assert.equal(plan.warnings[0]?.code, 't3-schema-unknown')
  })
})
