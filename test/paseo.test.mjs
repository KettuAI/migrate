import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { scanSources } from '../dist/lib.mjs'

const CLAUDE_ID = '7f0f2c1e-0000-4000-8000-000000000001'
const WORK_ID = '7f0f2c1e-0000-4000-8000-000000000002'
const FAKE_KEY = ['sk', 'ant', 'api03', 'shouldnotbemigrated123456'].join('-')
const T1 = '2026-12-20T09:00:00.000Z'
const T2 = '2026-12-21T09:00:00.000Z'

function withHome(run) {
  const home = mkdtempSync(join(tmpdir(), 'kettu-migrate-paseo-'))
  try {
    const repo = join(home, 'code', 'app')
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/dev\n')
    const root = join(home, '.paseo')
    mkdirSync(join(root, 'projects'), { recursive: true })
    const scan = (overrides = {}) => scanSources(['paseo'], { homeDir: home, env: {}, ...overrides })
    run({ home, repo, root, scan })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

const keepClaudeRecord = (configDir, id) =>
  writeJson(join(configDir, 'projects', 'app', `${id}.jsonl`), {})

const project = (projectId, rootPath, more = {}) => ({
  projectId, rootPath, kind: 'git', displayName: projectId, customName: null,
  createdAt: T1, updatedAt: T1, archivedAt: null, ...more,
})

const workspace = (workspaceId, projectId, cwd, more = {}) => ({
  workspaceId, projectId, cwd, kind: 'local_checkout', displayName: workspaceId, title: null, branch: null,
  worktreeRoot: null, mainRepoRoot: null, createdAt: T1, updatedAt: T1, archivedAt: null, ...more,
})

const agent = (id, cwd, more = {}) => ({
  id, provider: 'claude', cwd, createdAt: T1, updatedAt: T1, title: `Agent ${id}`, labels: {},
  lastStatus: 'closed', config: { model: 'm-1' }, ...more,
})

const handle = (provider, sessionId) => ({
  provider,
  persistence: { provider, sessionId, nativeHandle: sessionId },
})

/** The tables as Paseo creates them, with the columns read here and those that cannot be left out. */
function createDatabase(root, { agents = null, workspaces = null, agentDir = 'retired' } = {}) {
  const db = new DatabaseSync(join(root, 'paseo.db'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, subagent_id TEXT,
      epoch TEXT NOT NULL, next_seq INTEGER NOT NULL, min_seq INTEGER NOT NULL, active_count INTEGER NOT NULL,
      active_max_seq_end INTEGER NOT NULL, retirement_count INTEGER NOT NULL);
    CREATE TABLE timeline_rows (scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL, seq_end INTEGER NOT NULL,
      retired_by INTEGER, span_start INTEGER NOT NULL, identity_live INTEGER NOT NULL,
      turn_trigger INTEGER NOT NULL, item_type TEXT NOT NULL, row TEXT NOT NULL,
      PRIMARY KEY (scope_id, seq_start));
    CREATE TABLE timeline_text (scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL, seq INTEGER NOT NULL,
      text_json TEXT NOT NULL, PRIMARY KEY (scope_id, seq_start, seq));
  `)
  const marker = (table, value) => {
    db.exec(`CREATE TABLE ${table} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    db.prepare(`INSERT INTO ${table} VALUES ('legacy_json_import_v1', ?)`).run(JSON.stringify(value))
  }
  if (agents) {
    db.exec(`CREATE TABLE agents (id TEXT PRIMARY KEY, provider TEXT NOT NULL, cwd TEXT NOT NULL,
      last_status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, record_json TEXT NOT NULL)`)
    marker('agent_storage_meta', { importedCount: agents.length, skippedCount: 0, legacyDir: agentDir })
    const insert = db.prepare("INSERT INTO agents VALUES (?, ?, ?, 'closed', ?, ?, ?)")
    for (const a of agents) insert.run(a.id, a.provider, a.cwd, a.createdAt, a.updatedAt, JSON.stringify(a))
  }
  if (workspaces) {
    db.exec(`CREATE TABLE workspaces (workspace_id TEXT PRIMARY KEY, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, record_json TEXT NOT NULL)`)
    marker('workspace_registry_meta', { importedCount: workspaces.length, legacyFiles: 'retired' })
    const insert = db.prepare('INSERT INTO workspaces VALUES (?, ?, ?, ?)')
    for (const w of workspaces) insert.run(w.workspaceId, w.createdAt, w.updatedAt, JSON.stringify(w))
  }
  let scopes = 0
  return {
    db,
    /** A reply is an array of the chunks it came in; anything else is stored as the row itself. */
    history: (agentId, items, subagentId = null) => {
      const scope = ++scopes
      db.prepare("INSERT INTO timeline_scopes VALUES (?, ?, ?, 'e', 99, 1, 1, 98, 0)").run(scope, agentId, subagentId)
      let seq = 1
      for (const { user, reply, raw, retiredBy = null } of items) {
        const type = reply ? 'assistant_message' : 'user_message'
        const row = raw ?? JSON.stringify({ seq, timestamp: T1, item: { type, text: user ?? '' } })
        db.prepare('INSERT INTO timeline_rows VALUES (?, ?, ?, ?, 1, 0, 0, ?, ?)').run(
          scope, seq, seq + (reply?.length ?? 1) - 1, retiredBy, type, row,
        )
        const start = seq
        for (const chunk of reply ?? ['']) {
          if (reply) {
            db.prepare('INSERT INTO timeline_text VALUES (?, ?, ?, ?)').run(scope, start, seq, JSON.stringify(chunk))
          }
          seq++
        }
      }
    },
  }
}

const byTitle = (plan) => Object.fromEntries(plan.sessions.map((s) => [s.title, s]))
const reasons = (plan) => plan.skipped.map((s) => `${s.label}: ${s.reason}`).join('\n')

test('Paseo 0.22: reads the registry and the agent files, and leaves out what is archived', () => {
  withHome(({ home, repo, root, scan }) => {
    const other = join(home, 'code', 'old')
    const tree = join(root, 'worktrees', 'a1', 'fix')
    const alone = join(root, 'workspaces', 'wks_1')
    for (const dir of [other, tree, alone]) mkdirSync(dir, { recursive: true })
    writeJson(join(root, 'projects', 'projects.json'), [
      project('app', repo, { customName: 'My app' }),
      project('old', other, { archivedAt: T2 }),
    ])
    const gone = join(root, 'worktrees', 'a1', 'gone')
    writeJson(join(root, 'projects', 'workspaces.v2.json'), [
      workspace('w-main', 'app', repo),
      workspace('w-fix', 'app', tree, { kind: 'worktree', worktreeRoot: tree, mainRepoRoot: repo, branch: 'fix/x' }),
      workspace('w-gone', 'app', gone, { kind: 'worktree', mainRepoRoot: repo, archivedAt: T2 }),
      workspace('w-old', 'old', other),
      workspace('w-alone', null, alone, { kind: 'directory', title: 'Scratch' }),
    ])
    // Left behind by 0.21, and no longer true.
    writeJson(join(root, 'projects', 'workspaces.json'), [workspace('w-x', 'app', join(home, 'code'))])

    keepClaudeRecord(join(home, '.claude'), CLAUDE_ID)
    keepClaudeRecord(join(home, '.claude-work'), WORK_ID)
    writeJson(join(root, 'config.json'), {
      agents: {
        providers: {
          work: {
            extends: 'claude',
            label: 'Work',
            env: { ANTHROPIC_API_KEY: FAKE_KEY },
            instanceSettings: { configDir: { mode: 'custom', path: '~/.claude-work' } },
          },
        },
      },
    })
    writeJson(join(root, 'daemon-keypair.json'), { secretKey: FAKE_KEY })
    const wrapped = { version: 1, data: { sessionId: 'goose-7' } }
    const files = [
      agent('a', tree, { workspaceId: 'w-fix', ...handle('claude', CLAUDE_ID), lastActivityAt: T2 }),
      agent('b', repo, { workspaceId: 'w-main', ...handle('work', WORK_ID) }),
      agent('c', repo, {
        workspaceId: 'w-main',
        archivedAt: T2,
        ...handle('goose', `plugin:${JSON.stringify(wrapped)}`),
      }),
      agent('d', repo, { workspaceId: 'w-main', ...handle('claude', 'no-longer-there') }),
      agent('e', gone, { workspaceId: 'w-gone', ...handle('opencode', 'ses_1') }),
      agent('f', other, { workspaceId: 'w-old', ...handle('pi', 'pi-1') }),
    ]
    for (const file of files) writeJson(join(root, 'agents', 'code-app', `${file.id}.json`), file)
    writeFileSync(join(root, 'agents', 'code-app', 'broken.json'), '{"id":')

    const plan = scan()
    assert.deepEqual(plan.projects.map((p) => [p.name, p.path, p.worktreePaths]), [
      ['My app', repo, [tree]],
      ['Scratch', alone, []],
    ])
    const s = byTitle(plan)
    assert.deepEqual(Object.keys(s).sort(), ['Agent a', 'Agent b', 'Agent c', 'Agent e', 'Agent f'])
    assert.ok(plan.sessions.every((session) => session.tier === 'A' && !session.transcript))
    assert.deepEqual(
      [s['Agent a'].nativeSessionId, s['Agent a'].harnessId, s['Agent a'].model, s['Agent a'].updatedAt],
      [CLAUDE_ID, 'claude-code', 'm-1', T2],
    )
    assert.deepEqual(
      [s['Agent a'].cwd, s['Agent a'].projectRoot, s['Agent a'].branch, s['Agent a'].externalWorktree],
      [tree, repo, 'fix/x', true],
    )
    assert.deepEqual(
      [s['Agent b'].harnessId, s['Agent b'].canonicalConfigDir],
      ['claude-code', join(home, '.claude-work')],
    )
    assert.equal(s['Agent c'].nativeSessionId, 'goose-7', 'An archived agent is still history')
    assert.equal(s['Agent e'].projectRoot, repo, 'A deleted worktree still belongs to its project')
    assert.equal(s['Agent f'].nativeSessionId, 'pi-1')

    assert.match(reasons(plan), /1 archived project:/)
    assert.match(reasons(plan), /2 archived workspaces:/)
    assert.match(reasons(plan), /1 empty session: Only a name is left/)
    assert.match(reasons(plan), /daemon-keypair\.json/)
    assert.deepEqual(plan.warnings.map((w) => [w.code, w.message]), [
      ['paseo-record-invalid', '1 record could not be read'],
    ])
    assert.ok(!JSON.stringify(plan).includes(FAKE_KEY))
  })
})

test('Paseo: a stale workspace keeps its history without bringing back a removed project', () => {
  withHome(({ home, repo, root, scan }) => {
    const other = join(home, 'code', 'removed')
    mkdirSync(other)
    writeJson(join(root, 'projects', 'workspaces.v2.json'), [
      workspace('w-old', 'removed', other, { branch: 'main', displayName: 'main' }),
    ])
    writeJson(join(root, 'agents', 'old.json'), agent('old', other, {
      workspaceId: 'w-old', ...handle('opencode', 'ses_old'),
    }))
    assert.deepEqual(scan().projects.map((item) => item.path), [other], 'No project registry to check')

    writeJson(join(root, 'projects', 'projects.json'), [project('app', repo)])
    const plan = scan()
    assert.deepEqual(plan.projects.map((item) => item.path), [repo])
    assert.deepEqual(plan.sessions.map((item) => item.nativeSessionId), ['ses_old'])
    assert.match(reasons(plan), /1 orphaned workspace:/)
  })
})

test('Paseo 0.21/0.22: recovers saved Codex and plugin sessions from persistence metadata', () => {
  withHome(({ home, repo, root, scan }) => {
    const threadId = '01999999-aaaa-7bbb-8ccc-dddddddddddd'
    const codex = agent('codex', repo, {
      provider: undefined, config: {}, updatedAt: null, lastUserMessageAt: T2,
      persistence: { provider: 'codex', metadata: { threadId, model: 'gpt-5-codex' } },
    })
    writeJson(join(root, 'agents', 'codex.json'), codex)
    assert.deepEqual(scan().sessions, [], 'A thread ID alone does not prove Codex can resume it')
    writeJson(join(root, 'agents', 'other.json'), agent('other', repo, {
      provider: 'opencode', persistence: { metadata: { threadId } },
    }))
    writeJson(join(root, 'agents', 'helper.json'), {
      cwd: repo, provider: 'codex', nativeSessionId: threadId, internal: true,
    })
    writeJson(join(home, '.codex', 'sessions', `rollout-2026-12-20-${threadId}.jsonl`), {})
    const saved = { version: 1, data: { sessionId: 'plugin-session' } }
    writeJson(join(root, 'agents', 'plugin.json'), agent('plugin', repo, {
      provider: 'antigravity', runtimeInfo: { sessionId: `plugin:${JSON.stringify(saved)}` },
      persistence: { metadata: { pluginProviderPersistence: saved } },
    }))

    const sessions = byTitle(scan())
    assert.deepEqual(Object.keys(sessions).sort(), ['Agent codex', 'Agent plugin'])
    const recovered = sessions['Agent codex']
    assert.deepEqual(
      [recovered.harnessId, recovered.tier, recovered.nativeSessionId, recovered.model, recovered.updatedAt],
      ['codex', 'A', threadId, 'gpt-5-codex', T2],
    )
    assert.equal(sessions['Agent plugin'].nativeSessionId, 'plugin-session')
  })
})

test('Paseo after 0.22: takes agents and workspaces from paseo.db, and each agent once', () => {
  withHome(({ home, repo, root, scan }) => {
    keepClaudeRecord(join(home, '.claude'), CLAUDE_ID)
    writeJson(join(root, 'projects', 'projects.json'), [project('app', repo)])
    writeJson(join(root, 'projects', 'workspaces.v2.json'), [workspace('w-stale', 'gone', join(home, 'code'))])
    const child = { labels: { 'paseo.parent-agent-id': 'a' } }
    const store = createDatabase(root, {
      workspaces: [workspace('w1', 'app', repo), workspace('w2', 'app', repo, { archivedAt: T2 })],
      agents: [
        agent('a', repo, { workspaceId: 'w1', title: 'Renamed', ...handle('claude', CLAUDE_ID) }),
        agent('hidden', repo, { workspaceId: 'w1', internal: true, ...handle('opencode', 'i') }),
        agent('helper', repo, { workspaceId: 'w1', background: true, ...handle('opencode', 'h') }),
        agent('child', repo, { workspaceId: 'w1', ...child, ...handle('opencode', 'c') }),
        // Alone in its workspace, so Paseo lists it there.
        agent('elsewhere', repo, { workspaceId: 'w2', ...child, ...handle('opencode', 'ses_1') }),
      ],
    })
    store.db.prepare("INSERT INTO agents VALUES ('bad', 'claude', '/', 'closed', '', '', '{')").run()
    store.db.close()
    // Written by an older Paseo the user went back to for a while. The current one ignores it.
    const copy = agent('a', repo, { title: 'Before', updatedAt: T2, ...handle('claude', 'older-id') })
    writeJson(join(root, 'agents', 'code-app', 'a.json'), copy)
    const later = agent('later', repo, handle('opencode', 'ses_2'))
    writeJson(join(root, 'agents', 'code-app', 'later.json'), later)

    const before = readdirSync(root)
    const plan = scan()
    assert.deepEqual(plan.projects.map((p) => p.path), [repo])
    assert.deepEqual(
      Object.fromEntries(plan.sessions.map((s) => [s.title, s.nativeSessionId])),
      { Renamed: CLAUDE_ID, 'Agent elsewhere': 'ses_1', 'Agent later': 'ses_2' },
      'A file only adds an agent the database does not have',
    )
    assert.match(reasons(plan), /1 archived workspace:/)
    assert.match(reasons(plan), /2 background sessions:/)
    assert.match(reasons(plan), /1 subagent session:/)
    assert.deepEqual(plan.warnings.map((w) => w.message), ['1 record could not be read'])
    const moved = scan({ homeDir: join(home, 'elsewhere'), env: { PASEO_HOME: root } })
    assert.deepEqual(moved.projects.map((p) => p.path), [repo])
    assert.deepEqual(readdirSync(root), before, 'Nothing is left behind in the source folder')
  })
})

test('Paseo: agent files that are only waiting to be put aside do not bring deleted agents back', () => {
  withHome(({ repo, root, scan }) => {
    createDatabase(root, { agents: [], agentDir: 'pending' }).db.close()
    const deleted = agent('x', repo, handle('opencode', 'ses_1'))
    writeJson(join(root, 'agents', 'code-app', 'x.json'), deleted)
    assert.deepEqual(scan().sessions, [])
  })
})

test('Paseo: brings the messages of a session whose own record is gone', () => {
  withHome(({ repo, root, scan }) => {
    const lostAgent = agent('lost', repo, { title: null, ...handle('claude', 'gone') })
    writeJson(join(root, 'agents', 'code-app', 'lost.json'), lostAgent)
    writeJson(join(root, 'agents', 'code-app', 'none.json'), agent('none', repo))
    const store = createDatabase(root)
    store.history('lost', [{ user: 'For a subagent' }], 'sub-1')
    store.history('lost', [
      { user: 'First question' },
      { reply: ['It is ', 'in three', ' parts.'] },
      { user: 'Taken back', retiredBy: 9 },
      { raw: '{"seq":' },
      { user: `Use ${FAKE_KEY}` },
      {
        user:
          '<spoken-input>\nSaid aloud\n</spoken-input>\n' +
          '<instruction>This message was spoken by the user. Respond using the speak tool only.</instruction>',
      },
      { reply: ['Done.'] },
    ])
    const plan = scan()
    assert.equal(plan.sessions.length, 1)
    const [lost] = plan.sessions
    assert.deepEqual([lost.tier, lost.title, lost.turnCount], ['C', 'First question', 6])
    assert.deepEqual(lost.transcript, [
      { role: 'user', text: 'First question', timestamp: T1 },
      { role: 'assistant', text: 'It is in three parts.', timestamp: T1 },
      { role: 'user', text: 'Said aloud', timestamp: T1 },
      { role: 'assistant', text: 'Done.', timestamp: T1 },
    ])
    assert.match(reasons(plan), /1 message left out/)
    assert.match(reasons(plan), /1 empty session: Only a name is left/)
    assert.deepEqual(plan.warnings.map((w) => w.code), ['paseo-message-invalid'])
    store.db.close()
  })
})

test('Paseo: a database that cannot be read is reported, and the files are still used', () => {
  withHome(({ repo, root, scan }) => {
    writeJson(join(root, 'agents', 'code-app', 'a.json'), agent('a', repo, handle('opencode', 'ses_1')))
    writeFileSync(join(root, 'paseo.db'), 'This is not a database, but it is long enough to look like one.'.repeat(20))
    const damaged = scan()
    assert.deepEqual(damaged.warnings.map((w) => w.code), ['paseo-sqlite-read-error'])
    assert.equal(damaged.sessions.length, 1)

    rmSync(join(root, 'paseo.db'))
    const db = new DatabaseSync(join(root, 'paseo.db'))
    db.exec('CREATE TABLE timeline_v9_entries (id TEXT); CREATE TABLE agents (id TEXT, body BLOB)')
    db.close()
    const unknown = scan()
    assert.deepEqual(unknown.warnings.map((w) => w.code), ['paseo-schema-unknown'])
    assert.match(unknown.warnings[0].message, /messages and agents/)
    assert.equal(unknown.sessions.length, 1)
  })
})
