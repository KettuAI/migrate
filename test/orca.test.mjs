import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { exportStandardBundle, scanSources } from '../dist/lib.mjs'

const FAKE_KEY = ['sk', 'ant', 'api03', 'shouldnotbemigrated123456'].join('-')
const T0 = Date.UTC(2026, 11, 20, 9)

function withHome(run) {
  const home = mkdtempSync(join(tmpdir(), 'kettu-migrate-orca-'))
  try {
    const orca = join(home, 'Library', 'Application Support', 'orca')
    mkdirSync(orca, { recursive: true })
    const repo = makeRepo(join(home, 'code', 'app'))
    const scan = (overrides) =>
      scanSources(['orca'], { homeDir: home, platform: 'darwin', env: {}, ...overrides })
    run({ home, orca, repo, scan })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function makeRepo(path) {
  mkdirSync(join(path, '.git'), { recursive: true })
  writeFileSync(join(path, '.git', 'HEAD'), 'ref: refs/heads/dev\n')
  return path
}

function makeWorktree(repo, path, branch) {
  const gitDir = join(repo, '.git', 'worktrees', branch)
  mkdirSync(gitDir, { recursive: true })
  mkdirSync(path, { recursive: true })
  writeFileSync(join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`)
  writeFileSync(join(gitDir, 'commondir'), '../..\n')
  writeFileSync(join(path, '.git'), `gitdir: ${gitDir}\n`)
  return path
}

function keepClaudeRecord(configDir, id) {
  mkdirSync(join(configDir, 'projects', 'app'), { recursive: true })
  writeFileSync(join(configDir, 'projects', 'app', `${id}.jsonl`), '{}\n')
}

/** Writes a profile; `parts` holds documents Orca split, beside the outdated whole one. */
function writeProfile(orca, id, documents, parts = {}) {
  const dir = join(orca, 'profiles', id)
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'profile-state.db'))
  db.exec(`
    CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL,
      domain_version INTEGER NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      content_hash TEXT NOT NULL);
    CREATE TABLE profile_state_document_parts_meta (domain TEXT PRIMARY KEY NOT NULL,
      domain_version INTEGER NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      content_hash TEXT NOT NULL, legacy_revision INTEGER);
    CREATE TABLE profile_state_document_parts (domain TEXT NOT NULL, part_key TEXT NOT NULL,
      ordinal INTEGER NOT NULL, payload TEXT NOT NULL, content_hash TEXT NOT NULL,
      PRIMARY KEY (domain, part_key));
  `)
  const insert = db.prepare("INSERT INTO profile_state_documents VALUES (?, ?, 1, 4, 0, 'h')")
  for (const [domain, value] of Object.entries(documents)) {
    insert.run(domain, typeof value === 'string' ? value : JSON.stringify(value))
  }
  for (const [domain, { legacyRevision, value }] of Object.entries(parts)) {
    db.prepare("INSERT INTO profile_state_document_parts_meta VALUES (?, 1, 9, 0, 'h', ?)").run(
      domain,
      legacyRevision,
    )
    Object.entries(value).forEach(([key, part], ordinal) =>
      db
        .prepare("INSERT INTO profile_state_document_parts VALUES (?, ?, ?, ?, 'h')")
        .run(domain, JSON.stringify([key]), ordinal, JSON.stringify(part)),
    )
  }
  db.close()
}

function writeIndex(orca, activeProfileId, ids) {
  const profiles = ids.map((id) => ({ id, name: id, kind: 'local' }))
  writeFileSync(
    join(orca, 'orca-profile-index.json'),
    JSON.stringify({ schemaVersion: 1, activeProfileId, profiles }),
  )
}

const message = (role, text, extra = {}) => ({
  kind: 'message',
  role,
  blocks: [{ type: 'text', text }],
  ...extra,
})

function chatRecord(id, workspaceId, { handles = [], ...fields } = {}) {
  return {
    schemaVersion: 2,
    sessionId: id,
    location: {
      executionHostId: 'local',
      wslDistro: null,
      workspaceId,
      workspaceKind: workspaceId.includes('::') ? 'git-worktree' : 'folder',
    },
    provider: 'claude',
    providerHandleChain: handles.map((sessionId, n) => ({
      linkId: `l${n}`,
      handle: { provider: 'claude', sessionId, leafUuid: null },
    })),
    accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: '/nowhere/.claude' },
    createdAt: T0,
    updatedAt: T0 + 1000,
    ...fields,
  }
}

function openDomain(orca) {
  const db = new DatabaseSync(join(orca, 'agent-session-domain.db'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
    CREATE TABLE agent_session_store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, epoch TEXT,
      last_activity_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE journal_items (session_id TEXT NOT NULL, epoch TEXT NOT NULL, item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL, revision INTEGER NOT NULL, sequence INTEGER NOT NULL,
      sequence_index INTEGER NOT NULL, owner_fence INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0,
      root INTEGER NOT NULL DEFAULT 1, kind TEXT, message_role TEXT,
      context_clear INTEGER NOT NULL DEFAULT 0, payload_json TEXT NOT NULL,
      PRIMARY KEY(session_id, epoch, item_id));
    CREATE TABLE journal_text_tail (session_id TEXT NOT NULL, epoch TEXT NOT NULL, item_id TEXT NOT NULL,
      seq INTEGER NOT NULL, text TEXT NOT NULL, saved_chars INTEGER NOT NULL,
      folded_chars INTEGER NOT NULL, saved_hash TEXT NOT NULL, skeleton TEXT NOT NULL,
      PRIMARY KEY(session_id, epoch, item_id, seq)) WITHOUT ROWID;
  `)
  let sequence = 0
  const item = (id, body, { epoch = 'e1', hidden = 0, root = 1, clear = 0 } = {}) => {
    const n = ++sequence
    const observedAt = T0 + n * 1000
    db.prepare('INSERT INTO journal_items VALUES (?, ?, ?, ?, 1, ?, 0, 1, ?, ?, ?, ?, ?, ?)').run(
      id,
      epoch,
      `i${n}`,
      n,
      n,
      hidden,
      root,
      body.kind,
      body.role ?? null,
      clear,
      JSON.stringify({ itemId: `i${n}`, revision: 1, sequence: n, observedAt, body }),
    )
    return `i${n}`
  }
  return {
    db,
    item,
    chat: (record, epoch = 'e1', activeAt = T0 + 60_000) => {
      const id = record.sessionId
      db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(id, JSON.stringify(record))
      db.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?)').run(
        id,
        record.location.workspaceId,
        epoch,
        activeAt,
      )
    },
  }
}

const skippedLabels = (plan) => plan.skipped.map((item) => item.label)

test('Orca: reads the active profile, a split document, and leaves out what is hidden or remote', () => {
  withHome(({ home, orca, repo, scan }) => {
    const worktree = makeWorktree(repo, join(home, 'elsewhere', 'fix'), 'fix')
    const archived = makeWorktree(repo, join(home, 'orca', 'workspaces', 'app', 'old'), 'old')
    const found = makeWorktree(repo, join(home, 'orca', 'workspaces', 'app', 'new'), 'new')
    const hidden = makeRepo(join(home, 'code', 'secret-plans'))
    makeWorktree(hidden, join(home, 'orca', 'workspaces', 'secret-plans', 'wt'), 'wt')
    const notes = join(home, 'notes')
    mkdirSync(notes)
    const bot = join(home, '.orca', 'bots', 'ops')
    mkdirSync(bot, { recursive: true })

    writeIndex(orca, 'work', ['local-default', 'work'])
    writeProfile(orca, 'local-default', { repos: [{ id: 'x', path: hidden, displayName: 'Other' }] })
    writeProfile(
      orca,
      'work',
      {
        repos: [
          { id: 'r1', path: repo, displayName: 'My App', kind: 'git' },
          { id: 'r2', path: hidden, displayName: 'Plans', hiddenAt: T0 },
          { id: 'r3', path: '/srv/app', displayName: 'Server', connectionId: 'ssh-1' },
          { id: 'r4', path: '/srv/b', displayName: 'Paired', executionHostId: 'runtime:env' },
          { id: 'r5', path: join(home, 'gone'), displayName: 'Gone' },
        ],
        projectGroups: [
          { id: 'g1', name: 'Notes', parentPath: notes },
          { id: 'g2', name: 'Bots', parentPath: join(home, '.orca', 'bots') },
        ],
        folderWorkspaces: [
          { id: 'f1', projectGroupId: 'g1', name: 'main', folderPath: notes, isArchived: false },
          { id: 'f2', projectGroupId: 'g2', name: 'ops', folderPath: bot, isArchived: false },
        ],
        worktreeMeta: {},
        settings: { token: FAKE_KEY },
      },
      {
        worktreeMeta: {
          legacyRevision: 4,
          value: {
            [`r1::${repo}`]: {},
            [`r1::${worktree}`]: { displayName: 'Fix' },
            [`r1::${archived}`]: { isArchived: true },
          },
        },
      },
    )

    const before = readdirSync(join(orca, 'profiles', 'work'))
    const plan = scan()
    assert.deepEqual(readdirSync(join(orca, 'profiles', 'work')), before)
    assert.deepEqual(plan.warnings, [])
    assert.deepEqual(
      plan.projects.map((p) => [p.name, p.path, p.worktreePaths]),
      [
        ['My App', repo, [worktree, found]],
        ['Notes', notes, []],
      ],
    )
    for (const label of [
      '1 other Orca profile',
      '1 hidden project',
      '2 projects on another host',
      'Project Gone',
    ]) {
      assert.ok(skippedLabels(plan).includes(label), label)
    }
    assert.ok(!JSON.stringify(plan).includes(FAKE_KEY))
  })
})

test('Orca: parts that an older version outdated, and a damaged document, do not stop the rest', () => {
  withHome(({ home, orca, repo, scan }) => {
    const worktree = makeWorktree(repo, join(home, 'elsewhere', 'fix'), 'fix')
    const stale = makeWorktree(repo, join(home, 'elsewhere', 'stale'), 'stale')
    writeProfile(
      orca,
      'local-default',
      {
        repos: [{ id: 'r1', path: repo, displayName: 'App' }],
        folderWorkspaces: '[{"id":',
        worktreeMeta: { [`r1::${worktree}`]: {} },
      },
      { worktreeMeta: { legacyRevision: 3, value: { [`r1::${stale}`]: {} } } },
    )
    const plan = scan()
    assert.deepEqual(plan.projects[0].worktreePaths, [worktree])
    assert.equal(plan.warnings[0].code, 'orca-profile-damaged')
  })
})

test('Orca: notes settings scripts in skipped and drops orca.yaml when local-only', () => {
  withHome(({ home, orca, repo, scan }) => {
    const other = makeRepo(join(home, 'code', 'other'))
    writeFileSync(join(repo, 'orca.yaml'), 'setup:\n  - npm ci\n')
    writeFileSync(join(repo, '.worktreeinclude'), '.env.example\n')
    writeFileSync(join(other, 'orca.yaml'), 'setup:\n  - pnpm i\n')
    writeProfile(orca, 'local-default', {
      repos: [
        { id: 'r1', path: repo, displayName: 'App', hookSettings: { commandSourcePolicy: 'local-only', scripts: { setup: 'make bootstrap' } } },
        { id: 'r2', path: other, displayName: 'Other', hookSettings: { scripts: { archive: 'rm -rf dist' } } },
      ],
    })
    const plan = scan()
    assert.deepEqual(
      plan.repoInitScripts.map((s) => [s.projectPath, s.filename]),
      [
        [repo, '.worktreeinclude'],
        [other, 'orca.yaml'],
      ],
    )
    assert.deepEqual(skippedLabels(plan), ['Project App scripts', 'Project Other scripts'])
  })
})

test('Orca: a profile from before its database is read from orca-data.json', () => {
  withHome(({ orca, repo, scan }) => {
    mkdirSync(join(orca, 'profiles', 'local-default'), { recursive: true })
    writeFileSync(
      join(orca, 'profiles', 'local-default', 'orca-data.json'),
      JSON.stringify({ repos: [{ id: 'r1', path: repo, displayName: 'App' }] }),
    )
    assert.deepEqual(scan().projects.map((p) => p.name), ['App'])
  })
})

test('Orca: brings memory/journal/ files, with the same checks as other memories', () => {
  withHome(({ home, scan }) => {
    const memory = join(home, '.orca', 'bots', 'ops', 'memory')
    mkdirSync(join(memory, 'journal'), { recursive: true })
    writeFileSync(join(memory, 'Journal-2026-01.md'), 'Topic.\n')
    writeFileSync(join(memory, 'journal', '2026-01.md'), 'Shipped.\n')
    const cut = 'x'.repeat(239) // two long names that are the same once shortened
    for (const end of ['a', 'b']) writeFileSync(join(memory, 'journal', `${cut}😀xxx${end}.md`), end)
    writeFileSync(join(memory, 'journal', '2026-02.md'), `Used ${FAKE_KEY}\n`)
    writeFileSync(join(memory, 'journal', '2026-03.md'), 'x'.repeat(3 * 1024 * 1024))
    symlinkSync(home, join(memory, 'journal', '2026-04.md'), 'junction') // leads outside
    const plan = scan()
    assert.equal(plan.bots[0].memories.length, 4) // none of 02, 03 and 04
    const notes = plan.skipped.map((s) => `${s.category} ${s.label.split('/').pop()}`)
    assert.deepEqual(notes, ['secret-memory 2026-02.md', 'symlink-escape 2026-04.md'])
    plan.bots[0].memories[0].filename = 'Journal-2026-01.md' // a plan need not say memory/
    exportStandardBundle(plan, join(home, 'out'))
    const read = (name) => readFileSync(join(home, 'out/bots/ops/memory', name), 'utf8')
    const kept = ['Journal-2026-01', 'journal-2-2026-01', `journal-${cut}😀x`, `journal-2-${cut}`]
    assert.deepEqual(kept.map((name) => read(`${name}.md`)), ['Topic.\n', 'Shipped.\n', 'a', 'b'])
  })
})

test('Orca: resumes a chat whose record is there and brings the text of the others', () => {
  withHome(({ home, orca, repo, scan }) => {
    const worktree = makeWorktree(repo, join(home, 'elsewhere', 'fix'), 'fix')
    const hidden = makeRepo(join(home, 'code', 'hidden'))
    writeProfile(orca, 'local-default', {
      repos: [
        { id: 'r1', path: repo, displayName: 'App' },
        { id: 'r2', path: hidden, displayName: 'Hidden', hiddenAt: T0 },
      ],
    })
    const own = join(home, '.claude-work')
    const isolated = join(orca, 'claude-accounts', 'a1', 'home')
    keepClaudeRecord(join(home, '.claude'), 'middle')
    keepClaudeRecord(own, 'at-work')
    keepClaudeRecord(isolated, 'kept-apart')
    const claudeHome = (path) => ({ variable: 'CLAUDE_CONFIG_DIR', path })
    const { db, chat, item } = openDomain(orca)

    // The newest ID never got a record, so the one before it is resumed.
    chat(
      chatRecord('s1', `r1::${worktree}`, {
        handles: ['oldest', 'middle', 'newest'],
        accountHome: claudeHome(join(home, '.claude')),
        conversationName: 'Fix the cache',
        options: { model: 'opus' },
      }),
    )
    item('s1', message('user', 'Fix it'))
    item('s1', message('assistant', 'Done'))
    chat(chatRecord('s2', `r1::${repo}`, { handles: ['at-work'], accountHome: claudeHome(own) }))
    item('s2', message('user', 'First question'))

    chat(chatRecord('s3', `r1::${repo}`, { handles: ['gone'], accountHome: claudeHome(own) }))
    item('s3', message('user', 'Before the clear'))
    item('s3', { kind: 'status', text: '' }, { clear: 1 })
    item('s3', message('user', '<system-reminder>x</system-reminder>Why is it slow?'))
    item('s3', message('user', 'You have mail', { from: { kind: 'agent', orchestration: { message: 'mail-notice' } } }))
    item('s3', message('assistant', 'From a subagent'), { root: 0 })
    item('s3', message('assistant', 'Taken back'), { hidden: 1 })
    item('s3', message('assistant', 'Of an older history'), { epoch: 'e0' })
    item('s3', { kind: 'tool-call', name: 'Bash' })
    item('s3', message('user', `My key is ${FAKE_KEY}`))
    const last = item('s3', message('assistant', 'The index '))
    db.prepare("INSERT INTO journal_text_tail VALUES ('s3', 'e1', ?, ?, ?, 0, 0, '', '')").run(last, 2, 'is missing.')

    // Its record is in Orca's own account folder, which nothing outside Orca should use.
    chat(chatRecord('s4', `r1::${repo}`, { handles: ['kept-apart'], accountHome: claudeHome(isolated) }))
    item('s4', message('user', 'In an isolated account'))

    chat(chatRecord('s5', `r1::${repo}`))
    chat(chatRecord('s6', `r2::${hidden}`))
    item('s6', message('user', 'In a hidden project'))
    chat(chatRecord('s7', `r1::${repo}`))
    item('s7', message('user', 'Deleted'))
    db.prepare("INSERT INTO agent_session_store_meta VALUES ('journal.forgotten-chat:s7', '1')").run()
    db.prepare("INSERT INTO agent_session_records VALUES ('s8', '{broken')").run()
    // Nothing here knows where this agent keeps its records, so its ID is taken at its word.
    chat(
      chatRecord('s9', 'global-floating-terminal', {
        launchDirectory: home,
        provider: 'kiro',
        providerHandleChain: [{ linkId: 'l', handle: { transport: 'acp', agent: 'kiro', nativeId: 'k1' } }],
      }),
    )
    const blocks = [{ type: 'text', text: 'Older' }, { type: 'image-ref', id: 'i1' }]
    item('s9', { kind: 'message', role: 'user', blocks })
    item('s9', message('user', 'Just outside the limit'))
    item('s9', message('user', 'Asked another agent'))
    for (let i = 1; i < 200; i++) item('s9', message('assistant', `msg ${i}`))

    const plan = scan()
    db.close()
    const [s1, s2, s3, s4, s9] = plan.sessions
    assert.equal(plan.sessions.length, 5)
    assert.deepEqual(
      [s1.tier, s1.nativeSessionId, s1.canonicalConfigDir, s1.title, s1.model, s1.branch],
      ['A', 'middle', null, 'Fix the cache', 'opus', 'fix'],
    )
    assert.deepEqual([s1.cwd, s1.projectRoot, s1.externalWorktree], [worktree, repo, true])
    assert.deepEqual([s1.turnCount, s1.transcript], [2, undefined])
    assert.equal(s1.updatedAt, new Date(T0 + 60_000).toISOString())
    assert.deepEqual([s2.tier, s2.canonicalConfigDir, s2.title], ['A', own, 'First question'])

    assert.equal(s3.tier, 'C')
    assert.deepEqual(
      s3.transcript.map((turn) => [turn.role, turn.text]),
      [
        ['user', 'Why is it slow?'],
        ['assistant', 'The index is missing.'],
      ],
    )
    assert.ok(s3.transcript[0].timestamp < s3.transcript[1].timestamp)
    assert.deepEqual([s4.tier, s4.canonicalConfigDir, s4.transcript.length], ['C', null, 1])
    assert.deepEqual([s9.harnessId, s9.cwd, s9.tier, s9.nativeSessionId], ['kiro', home, 'A', 'k1'])
    assert.equal(s9.transcript[0].text, 'Asked another agent', 'Its text comes too, should the record be gone')

    assert.deepEqual(plan.projects.map((p) => p.path), [repo])
    for (const label of ['1 chat', '1 empty session', 'Orca chat s3']) {
      assert.ok(skippedLabels(plan).includes(label), label)
    }
    assert.deepEqual(plan.warnings.map((w) => w.code), ['orca-session-damaged'])
    assert.ok(!JSON.stringify(plan).includes(FAKE_KEY))
    assert.deepEqual(skippedLabels(plan).slice(-2), ['1 session', '1 image'])
  })
})

test('Orca: dates chats by last_activity_at, falling back to record.updatedAt then createdAt', () => {
  withHome(({ orca, repo, scan }) => {
    writeProfile(orca, 'local-default', { repos: [{ id: 'r1', path: repo, displayName: 'App' }] })
    const { db, chat, item } = openDomain(orca)
    chat(chatRecord('s1', `r1::${repo}`, { updatedAt: T0 + 86_400_000 }), 'e1', T0 + 60_000)
    chat(chatRecord('s2', `r1::${repo}`, { updatedAt: T0 + 5_000 }), 'e1', 0)
    chat(chatRecord('s3', `r1::${repo}`, { updatedAt: 0 }), 'e1', 0)
    for (const id of ['s1', 's2', 's3']) item(id, message('user', `Hello ${id}`))
    const plan = scan()
    db.close()
    assert.deepEqual(
      plan.sessions.map((s) => s.updatedAt),
      [T0 + 60_000, T0 + 5_000, T0].map((ms) => new Date(ms).toISOString()),
    )
  })
})

test('Orca: replays the older journal, also for a chat not yet moved out of it', () => {
  withHome(({ home, orca, repo, scan }) => {
    const db = new DatabaseSync(join(orca, 'agent-session-journal.db'))
    db.exec(`
      CREATE TABLE journal_rows (session_id TEXT NOT NULL, epoch TEXT NOT NULL, seq INTEGER NOT NULL,
        ts INTEGER NOT NULL, row_json TEXT NOT NULL, PRIMARY KEY (session_id, epoch, seq));
      CREATE TABLE journal_sessions (session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL,
        epoch TEXT NOT NULL);
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
    `)
    const chat = chatRecord('s1', `r1::${repo}`, { provider: 'codex' })
    db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run('s1', JSON.stringify(chat))
    db.prepare("INSERT INTO journal_sessions VALUES ('s1', 'w', 'e1')").run()
    const rows = [
      { kind: 'submission', clientMessageId: 'c1', body: message('user', 'Hello') },
      { kind: 'dispatch', clientMessageId: 'c1', state: 'accepted', providerItemId: 'codex:u1' },
      { kind: 'item', itemId: 'codex:u1', revision: 1, body: message('user', 'Hello') },
      { kind: 'item', itemId: 'codex:a1', revision: 1, body: message('assistant', 'Hi') },
      { kind: 'item', itemId: 'codex:a2', revision: 1, body: message('assistant', 'Withdrawn') },
      { kind: 'item', itemId: 'codex:b1', agentId: 'sub', body: message('assistant', 'Subagent') },
      {
        kind: 'lifecycle-batch',
        mutations: [
          { kind: 'item', itemId: 'codex:a1', revision: 2, body: message('assistant', 'Hi there') },
          { kind: 'tombstone', itemId: 'codex:a2', revision: 2 },
        ],
      },
    ]
    rows.forEach((row, seq) =>
      db
        .prepare("INSERT INTO journal_rows VALUES ('s1', 'e1', ?, ?, ?)")
        .run(seq, T0 + seq, JSON.stringify({ v: 1, epoch: 'e1', seq, fence: 1, ts: T0 + seq, ...row })),
    )
    db.close()

    const expected = [
      ['user', 'Hello'],
      ['assistant', 'Hi there'],
    ]
    const turns = (plan) => plan.sessions[0].transcript.map((turn) => [turn.role, turn.text])
    const plan = scan()
    assert.deepEqual(turns(plan), expected)
    // Without a readable profile the folders of the chats are all there is to go by.
    assert.deepEqual(plan.projects.map((p) => p.path), [repo])

    const domain = openDomain(orca)
    domain.chat(chat, null)
    domain.db.close()
    assert.deepEqual(turns(scan({ sourceDir: orca, homeDir: home })), expected)
  })
})

test('Orca: a chat database in an unknown shape is reported, not taken for an empty one', () => {
  withHome(({ orca, scan }) => {
    const db = new DatabaseSync(join(orca, 'agent-session-domain.db'))
    db.exec('CREATE TABLE chats_v9 (id TEXT)')
    db.close()
    const plan = scan()
    assert.equal(plan.sessions.length, 0)
    assert.deepEqual(plan.warnings.map((w) => w.code), ['orca-sessions-unknown'])
  })
})

test('Orca: reports SSH host configurations without their private fields', () => {
  const target = { id: 'ssh-1', label: FAKE_KEY, host: FAKE_KEY, port: 22, username: FAKE_KEY, identityFile: FAKE_KEY }
  for (const sshTargets of [undefined, null, {}, [], [null], [target]]) {
    withHome(({ orca, scan }) => {
      writeProfile(orca, 'local-default', { repos: [], ...(sshTargets === undefined ? {} : { sshTargets }) })
      const plan = scan()
      assert.deepEqual(skippedLabels(plan), sshTargets?.[0]?.id ? ['1 SSH host configuration'] : [])
      assert.ok(!JSON.stringify(plan).includes(FAKE_KEY))
    })
  }
})

test('Orca: reports avatars only for Bots included in the plan', () => {
  for (const domain of ['bots', 'botsNewerAgents', 'botsOverLimits']) {
    for (const avatar of [undefined, null, '', 'mascot:A1']) {
      withHome(({ home, orca, scan }) => {
        const folder = join(home, '.orca', 'bots', 'ops')
        mkdirSync(folder, { recursive: true })
        writeFileSync(join(folder, 'SOUL.md'), '# Ops\n')
        const profileBots = [{ id: 'b1', folder, avatar }, { id: 'b2', folder: 'absent', avatar: 'mascot:B1' }]
        writeProfile(orca, 'local-default', { repos: [], [domain]: profileBots })
        const plan = scan()
        assert.equal(plan.bots.length, 1)
        assert.deepEqual(skippedLabels(plan), avatar ? ['1 Bot avatar'] : [])
        assert.deepEqual(scanSources([], { homeDir: home, env: {} }).skipped, [])
      })
    }
  }
})

test('Orca: names Bots from profile, then bot.json, then SOUL.md heading or folder', () => {
  withHome(({ home, orca, scan }) => {
    const add = (dir, soul, name) => {
      const p = join(home, '.orca', 'bots', dir)
      mkdirSync(p, { recursive: true })
      writeFileSync(join(p, 'SOUL.md'), soul)
      if (name) writeFileSync(join(p, 'bot.json'), JSON.stringify({ name }))
    }
    add('b1', '# How I work\n', 'Json')
    add('b2', '# How I work\n', 'From Json')
    add('b3', '# From Heading\n')
    add('b4', 'No heading.\n')
    writeProfile(orca, 'local-default', { repos: [], bots: [{ id: '1', name: 'Release Helper', folder: 'C:\\bots\\b1' }] })
    const byId = new Map(scan().bots.map((b) => [b.id, b.name]))
    assert.deepEqual(['b1', 'b2', 'b3', 'b4'].map((d) => byId.get(`orca-bot:${d}`)), ['Release Helper', 'From Json', 'From Heading', 'b4'])
  })
})

test('Orca: brings the schedules of Bots that a 5-field cron expression can say', () => {
  withHome(({ home, orca, scan }) => {
    const soul = join(home, '.orca', 'bots', 'ops')
    mkdirSync(soul, { recursive: true })
    writeFileSync(join(soul, 'SOUL.md'), '# Ops\nWatches the builds.\n')
    const schedule = (name, rrule, extra = {}) => ({
      id: name,
      name,
      prompt: `Do ${name}`,
      bot: { botId: 'b1', runsIn: 'new' },
      timezone: 'UTC',
      dtstart: T0,
      enabled: true,
      rrule,
      ...extra,
    })
    writeProfile(orca, 'local-default', {
      repos: [],
      bots: [{ id: 'b1', name: 'Ops', folder: 'ops' }],
      automations: [
        schedule('cron', '*/15 8-18 * * mon-fri'),
        schedule('weekly', 'FREQ=WEEKLY;BYDAY=FR,MO;BYHOUR=7;BYMINUTE=30'),
        schedule('daily', 'FREQ=DAILY;INTERVAL=1'),
        schedule('hourly', 'FREQ=HOURLY;BYMINUTE=5'),
        schedule('fortnightly', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO'),
        schedule('six fields', '0 0 9 * * *'),
        schedule('on an event', '0 9 * * *', { dtstart: Date.UTC(9999, 0, 1), on: [{}] }),
        schedule('leaky', '0 9 * * *', { prompt: `Use ${FAKE_KEY}` }),
        schedule('project', '0 9 * * *', { bot: undefined }),
      ],
    })
    const plan = scan()
    assert.deepEqual(
      plan.bots[0].routines.map((r) => [r.name, r.schedule, r.enabled]),
      [
        ['cron', '*/15 8-18 * * mon-fri', false],
        ['weekly', '30 7 * * 1,5', false],
        ['daily', '0 9 * * *', false],
        ['hourly', '5 * * * *', false],
      ],
    )
    for (const label of [
      'ops schedule (fortnightly)',
      'ops schedule (six fields)',
      'ops schedule (on an event)',
      'ops schedule',
      '1 project automation',
    ]) {
      assert.ok(skippedLabels(plan).includes(label), label)
    }
    assert.ok(!JSON.stringify(plan).includes(FAKE_KEY))
  })
})
