import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, statSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { scanSources } from '../dist/lib.mjs'

function createRepoWithWorktree(baseDir, repoName, wtDir, branchName) {
  const mainRepo = join(baseDir, 'repos', repoName)
  const wtGitDir = join(mainRepo, '.git', 'worktrees', branchName.replace(/\//g, '-'))
  mkdirSync(wtGitDir, { recursive: true })
  mkdirSync(wtDir, { recursive: true })
  writeFileSync(join(mainRepo, '.git', 'HEAD'), 'ref: refs/heads/dev\n')
  writeFileSync(join(wtGitDir, 'HEAD'), `ref: refs/heads/${branchName}\n`)
  writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
  writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`)
  return mainRepo
}

/** Leaves the record a harness keeps of a session, which is what makes it resumable. */
function keepNativeRecord(home, harness, id) {
  const folder =
    harness === 'codex' ? join(home, '.codex', 'sessions', '2026') : join(home, '.claude', 'projects', 'app')
  mkdirSync(folder, { recursive: true })
  const name = harness === 'codex' ? `rollout-2026-12-20T09-00-00-${id}.jsonl.zst` : `${id}.jsonl`
  writeFileSync(join(folder, name), '{}\n')
}

test('Orca adapter scans profile-state.db, agent-session-journal.db, bots, worktrees, and skips secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-migrate-orca-'))
  try {
    const orcaDir = join(dir, 'orca-root')
    const appData = join(orcaDir, 'app-data')
    const botsDir = join(orcaDir, 'bots')
    const workspacesDir = join(orcaDir, 'workspaces')
    const wtDir = join(workspacesDir, 'kettu', 'fix-cache')
    const mainRepo = createRepoWithWorktree(dir, 'kettu', wtDir, 'fix/cache')

    mkdirSync(appData, { recursive: true })
    mkdirSync(join(appData, 'codex-accounts', 'acct-1', 'home'), { recursive: true })
    mkdirSync(join(appData, 'claude-accounts'), { recursive: true })
    writeFileSync(join(mainRepo, 'orca.yaml'), 'setup:\n  - pnpm install --frozen-lockfile\n')
    writeFileSync(join(mainRepo, '.worktreeinclude'), '.env.example\n')

    // Build synthetic profile-state.db with chunked parts + an integration token
    const profileDbPath = join(appData, 'profile-state.db')
    const profileDb = new DatabaseSync(profileDbPath)
    profileDb.exec(`
      CREATE TABLE profile_state_documents (document_key TEXT PRIMARY KEY, payload TEXT);
      CREATE TABLE profile_state_document_parts (document_key TEXT, part_index INTEGER, payload TEXT);
    `)
    const docJson = JSON.stringify({
      projects: [{ path: mainRepo, name: 'kettu' }],
      integrations: { slackToken: ['xoxb', '111111111111', '222222222222', 'secretvalue123456'].join('-') },
    })
    profileDb.prepare('INSERT INTO profile_state_documents (document_key, payload) VALUES (?, ?)').run('workspace-state', null)
    profileDb
      .prepare('INSERT INTO profile_state_document_parts (document_key, part_index, payload) VALUES (?, ?, ?)')
      .run('workspace-state', 0, docJson.slice(0, 40))
    profileDb
      .prepare('INSERT INTO profile_state_document_parts (document_key, part_index, payload) VALUES (?, ?, ?)')
      .run('workspace-state', 1, docJson.slice(40))
    profileDb.close()

    // Build synthetic agent-session-journal.db (Tier A native + Tier C transcript)
    const journalDbPath = join(appData, 'agent-session-journal.db')
    const journalDb = new DatabaseSync(journalDbPath)
    journalDb.exec(`
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        harness TEXT,
        native_session_id TEXT,
        cwd TEXT,
        title TEXT,
        model TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE journal_items (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, text TEXT, created_at TEXT);
    `)
    journalDb
      .prepare(
        'INSERT INTO agent_session_records VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        'orca-s1',
        'claude',
        'cc-native-001',
        wtDir,
        'Fix prompt cache race',
        'claude-opus',
        '2026-12-20T10:00:00Z',
        '2026-12-20T11:00:00Z',
      )
    journalDb
      .prepare(
        'INSERT INTO agent_session_records VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        'orca-s2',
        'codex',
        null,
        mainRepo,
        'Investigate release pipeline',
        'gpt-5',
        '2026-12-20T12:00:00Z',
        '2026-12-20T12:30:00Z',
      )
    journalDb
      .prepare('INSERT INTO journal_items (session_id, role, text, created_at) VALUES (?, ?, ?, ?)')
      .run('orca-s2', 'user', 'Check why release job timed out.', '2026-12-20T12:01:00Z')
    journalDb
      .prepare('INSERT INTO journal_items (session_id, role, text, created_at) VALUES (?, ?, ?, ?)')
      .run('orca-s2', 'assistant', 'Found slow upload step; switched to parallel artifact upload.', '2026-12-20T12:05:00Z')
    journalDb
      .prepare('INSERT INTO journal_items (session_id, role, text, created_at) VALUES (?, ?, ?, ?)')
      .run('orca-s2', 'user', `Here is my token ${['ghp', '1234567890abcdefghij1234567890'].join('_')}`, '2026-12-20T12:06:00Z')
    journalDb.close()

    // Build synthetic Orca bot with SOUL.md, clean memory, secret memory, skills, schedules, and symlink escape
    const devopsBot = join(botsDir, 'devops')
    mkdirSync(join(devopsBot, 'memory'), { recursive: true })
    mkdirSync(join(devopsBot, '.agents', 'skills', 'deploy-check'), { recursive: true })
    writeFileSync(join(devopsBot, 'SOUL.md'), '# DevOps\nHandles CI monitoring and release checks.\n')
    writeFileSync(join(devopsBot, 'MEMORY.md'), 'Always verify dev integration checks before promoting.\n')
    writeFileSync(join(devopsBot, 'memory', 'ci.md'), 'Linux runners use ubuntu-24.04.\n')
    writeFileSync(
      join(devopsBot, 'memory', 'leaked.md'),
      `Temporary token: ${['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz1234'].join('-')}\n`,
    )
    const outsideSecret = join(dir, 'outside-secret.md')
    writeFileSync(outsideSecret, 'Should never be read')
    symlinkSync(outsideSecret, join(devopsBot, 'memory', 'escape.md'))
    writeFileSync(
      join(devopsBot, 'schedules.json'),
      JSON.stringify([{ name: 'Nightly CI check', cron: '0 2 * * *', prompt: 'Inspect nightly workflow status' }]),
    )

    const claudeProject = join(dir, '.claude', 'projects', 'fix-cache')
    mkdirSync(claudeProject, { recursive: true })
    writeFileSync(join(claudeProject, 'cc-native-001.jsonl'), '{}\n')

    const mtimeBefore = statSync(profileDbPath).mtimeMs
    const plan = scanSources(['orca'], { sourceDir: orcaDir, homeDir: dir })
    const mtimeAfter = statSync(profileDbPath).mtimeMs
    assert.equal(mtimeBefore, mtimeAfter, 'Source DB must remain strictly untouched')

    assert.equal(plan.schemaVersion, 1)
    assert.equal(plan.sources[0]?.detected, true)
    assert.equal(plan.projects.length, 1)
    assert.equal(plan.projects[0]?.path, mainRepo)
    assert.deepEqual(plan.projects[0]?.worktreePaths, [wtDir])

    assert.equal(plan.sessions.length, 2)
    const tierA = plan.sessions.find((s) => s.nativeSessionId === 'cc-native-001')
    assert.ok(tierA)
    assert.equal(tierA.tier, 'A')
    assert.equal(tierA.harnessId, 'claude-code')
    assert.equal(tierA.cwd, wtDir)
    assert.equal(tierA.projectRoot, mainRepo)
    assert.equal(tierA.externalWorktree, true)
    assert.equal(tierA.branch, 'fix/cache')

    const tierC = plan.sessions.find((s) => s.nativeSessionId === null)
    assert.ok(tierC)
    assert.equal(tierC.tier, 'C')
    assert.equal(tierC.transcript?.length, 2, 'Secret-bearing turn must be omitted')

    rmSync(claudeProject, { recursive: true })
    const later = scanSources(['orca'], { sourceDir: orcaDir, homeDir: dir })
    assert.ok(
      !later.sessions.some((s) => s.nativeSessionId === 'cc-native-001'),
      'A session with neither its own record nor a message must not be offered',
    )

    assert.equal(plan.bots.length, 1)
    const bot = plan.bots[0]
    assert.equal(bot.name, 'DevOps')
    assert.equal(bot.handle, '@devops')
    assert.equal(bot.memories.length, 2)
    assert.deepEqual(
      bot.memories.map((m) => m.filename),
      ['MEMORY.md', 'memory/ci.md'],
    )
    assert.deepEqual(bot.skillRefs, ['deploy-check'])
    assert.equal(bot.routines.length, 1)
    assert.equal(bot.routines[0]?.enabled, false)

    assert.equal(plan.repoInitScripts.length, 2)
    assert.ok(plan.repoInitScripts.every((r) => r.defaultSelected === false))

    assert.ok(plan.skipped.some((s) => s.category === 'auth-home' && s.label.includes('codex-accounts')))
    assert.ok(plan.skipped.some((s) => s.category === 'secret-memory' && s.label.includes('leaked.md')))
    assert.ok(plan.skipped.some((s) => s.category === 'symlink-escape' && s.label.includes('escape.md')))
    assert.ok(plan.skipped.some((s) => s.category === 'credential'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Paseo adapter reads projects.json, workspaces.json, agent sessions, and strips API keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-migrate-paseo-'))
  try {
    const paseoRoot = join(dir, '.paseo')
    const wtDir = join(dir, 'paseo-wt', 'web-nav')
    const mainRepo = createRepoWithWorktree(dir, 'website', wtDir, 'feat/nav')

    mkdirSync(join(paseoRoot, 'projects'), { recursive: true })
    mkdirSync(join(paseoRoot, 'agents', 'claude-code'), { recursive: true })
    writeFileSync(
      join(paseoRoot, 'projects', 'projects.json'),
      JSON.stringify({ projects: [{ name: 'website', path: mainRepo }] }),
    )
    writeFileSync(
      join(paseoRoot, 'projects', 'workspaces.json'),
      JSON.stringify([{ name: 'web-nav', worktreePath: wtDir }]),
    )
    writeFileSync(
      join(paseoRoot, 'agents', 'claude-code', 'session-1.json'),
      JSON.stringify({
        title: 'Update changelog parser',
        cwd: wtDir,
        provider: 'claude',
        nativeSessionId: 'cc-paseo-99',
        apiKey: ['sk', 'ant', 'api03', 'shouldnotbemigrated123456'].join('-'),
      }),
    )

    keepNativeRecord(dir, 'claude-code', 'cc-paseo-99')
    const plan = scanSources(['paseo'], { sourceDir: paseoRoot, homeDir: dir })
    assert.equal(plan.sources[0]?.detected, true)
    assert.equal(plan.projects.length, 1)
    assert.equal(plan.projects[0]?.path, mainRepo)
    assert.equal(plan.sessions.length, 1)
    assert.equal(plan.sessions[0]?.harnessId, 'claude-code')
    assert.equal(plan.sessions[0]?.nativeSessionId, 'cc-paseo-99')
    assert.equal(plan.sessions[0]?.externalWorktree, true)
    assert.ok(plan.skipped.some((s) => s.category === 'credential' && s.label.includes('apiKey')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Paseo 0.21/0.22 adapter unwraps plugin sessionId, reads workspaces.v2.json, and ignores archived/orphan projects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-migrate-paseo-v2-'))
  try {
    const paseoRoot = join(dir, '.paseo')
    const wtDir = join(dir, 'paseo-wt', 'feat-search')
    const mainRepo = createRepoWithWorktree(dir, 'active-app', wtDir, 'feat/search')
    const deletedRepo = join(dir, 'deleted-app')
    const archivedRepo = join(dir, 'archived-app')
    const legacyOnlyRepo = join(dir, 'legacy-only-app')
    mkdirSync(deletedRepo, { recursive: true })
    mkdirSync(archivedRepo, { recursive: true })
    mkdirSync(legacyOnlyRepo, { recursive: true })

    mkdirSync(join(paseoRoot, 'projects'), { recursive: true })
    mkdirSync(join(paseoRoot, 'agents', 'opt-active-app'), { recursive: true })

    writeFileSync(
      join(paseoRoot, 'projects', 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          {
            projectId: 'prj_active',
            rootPath: mainRepo,
            displayName: 'active-app',
            customName: 'Active App Custom',
            archivedAt: null,
          },
          {
            projectId: 'prj_archived',
            rootPath: archivedRepo,
            displayName: 'archived-app',
            archivedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
      }),
    )

    // Legacy workspaces.json should be ignored when workspaces.v2.json is present
    writeFileSync(
      join(paseoRoot, 'projects', 'workspaces.json'),
      JSON.stringify({
        workspaces: [{ workspaceId: 'wks_old', cwd: legacyOnlyRepo, displayName: 'main' }],
      }),
    )

    writeFileSync(
      join(paseoRoot, 'projects', 'workspaces.v2.json'),
      JSON.stringify({
        version: 2,
        workspaces: [
          {
            workspaceId: 'wks_active_wt',
            projectId: 'prj_active',
            cwd: wtDir,
            branch: 'feat/search',
            displayName: 'feat/search',
            archivedAt: null,
          },
          {
            workspaceId: 'wks_deleted_proj',
            projectId: 'prj_deleted',
            cwd: deletedRepo,
            branch: 'main',
            displayName: 'main',
            archivedAt: null,
          },
          {
            workspaceId: 'wks_archived_proj',
            projectId: 'prj_archived',
            cwd: archivedRepo,
            branch: 'main',
            displayName: 'main',
            archivedAt: '2026-12-12T00:00:00.000Z',
          },
        ],
      }),
    )

    // Antigravity plugin-wrapped sessionId + nested config.model + lastActivityAt
    writeFileSync(
      join(paseoRoot, 'agents', 'opt-active-app', 'ag-1.json'),
      JSON.stringify({
        id: 'ag-1',
        provider: 'antigravity',
        cwd: wtDir,
        title: 'Investigate search latency',
        internal: false,
        createdAt: '2026-12-20T01:00:00.000Z',
        lastActivityAt: '2026-12-21T02:00:00.000Z',
        config: { model: 'gemini-2.5-pro' },
        runtimeInfo: {
          provider: 'antigravity',
          sessionId: 'plugin:{"version":1,"data":{"sessionId":"11111111-2222-3333-4444-555555555555"}}',
        },
        persistence: {
          provider: 'antigravity',
          metadata: {
            pluginProviderPersistence: {
              version: 1,
              data: { sessionId: '11111111-2222-3333-4444-555555555555' },
            },
          },
        },
      }),
    )

    // Codex session with persistence.nativeHandle & metadata.threadId
    writeFileSync(
      join(paseoRoot, 'agents', 'opt-active-app', 'codex-1.json'),
      JSON.stringify({
        id: 'codex-1',
        provider: 'codex',
        cwd: mainRepo,
        title: 'Refactor auth middleware',
        internal: false,
        persistence: {
          provider: 'codex',
          nativeHandle: '01999999-aaaa-7bbb-8ccc-dddddddddddd',
          metadata: { threadId: '01999999-aaaa-7bbb-8ccc-dddddddddddd', model: 'gpt-5-codex' },
        },
      }),
    )

    // Internal helper agent should be skipped
    writeFileSync(
      join(paseoRoot, 'agents', 'opt-active-app', 'internal-1.json'),
      JSON.stringify({
        id: 'internal-1',
        provider: 'codex',
        cwd: mainRepo,
        title: 'Internal title helper',
        internal: true,
        persistence: { nativeHandle: 'should-skip' },
      }),
    )

    keepNativeRecord(dir, 'codex', '01999999-aaaa-7bbb-8ccc-dddddddddddd')
    const plan = scanSources(['paseo'], { sourceDir: paseoRoot, homeDir: dir })
    assert.equal(plan.projects.length, 1)
    assert.equal(plan.projects[0]?.path, mainRepo)
    assert.equal(plan.projects[0]?.name, 'Active App Custom')
    assert.deepEqual(plan.projects[0]?.worktreePaths, [wtDir])

    assert.equal(plan.sessions.length, 2)
    const ag = plan.sessions.find((s) => s.harnessId === 'antigravity')
    const codex = plan.sessions.find((s) => s.harnessId === 'codex')
    assert.equal(ag?.tier, 'A')
    assert.equal(ag?.nativeSessionId, '11111111-2222-3333-4444-555555555555')
    assert.equal(ag?.model, 'gemini-2.5-pro')
    assert.equal(ag?.updatedAt, '2026-12-21T02:00:00.000Z')
    assert.equal(ag?.externalWorktree, true)

    assert.equal(codex?.tier, 'A')
    assert.equal(codex?.nativeSessionId, '01999999-aaaa-7bbb-8ccc-dddddddddddd')
    assert.equal(codex?.model, 'gpt-5-codex')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cross-source scan deduplicates sessions sharing (harnessId, canonicalConfigDir, nativeSessionId)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-migrate-dedupe-'))
  try {
    const mainRepo = join(dir, 'repos', 'shared-app')
    mkdirSync(join(mainRepo, '.git'), { recursive: true })
    writeFileSync(join(mainRepo, '.git', 'HEAD'), 'ref: refs/heads/dev\n')

    // Populate default paths under fake homeDir for both T3 legacy state.sqlite and Paseo
    const t3Userdata = join(dir, '.t3', 'userdata')
    mkdirSync(t3Userdata, { recursive: true })
    const db = new DatabaseSync(join(t3Userdata, 'state.sqlite'))
    db.exec(`
      CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT);
      CREATE TABLE projection_threads (thread_id TEXT, project_id TEXT, title TEXT, branch TEXT,
        worktree_path TEXT, model_selection_json TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
      CREATE TABLE provider_session_runtime (thread_id TEXT, provider_name TEXT, resume_cursor_json TEXT,
        provider_instance_id TEXT);
    `)
    db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'shared-app', mainRepo)
    db.prepare('INSERT INTO projection_threads VALUES (?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL)').run(
      't-shared',
      'p1',
      'Shared Claude session',
    )
    db.prepare('INSERT INTO provider_session_runtime VALUES (?, ?, ?, NULL)').run(
      't-shared',
      'claudeAgent',
      JSON.stringify({ threadId: 't-shared', resume: 'cc-same-id-42' }),
    )
    db.close()

    const paseoAgents = join(dir, '.paseo', 'agents', 'claude-code')
    mkdirSync(paseoAgents, { recursive: true })
    writeFileSync(
      join(paseoAgents, 's1.json'),
      JSON.stringify({
        title: 'Shared Claude session (Paseo copy)',
        cwd: mainRepo,
        provider: 'claude-code',
        nativeSessionId: 'cc-same-id-42',
      }),
    )

    keepNativeRecord(dir, 'claude-code', 'cc-same-id-42')
    const plan = scanSources(['t3', 'paseo'], { homeDir: dir })
    assert.equal(plan.projects.length, 1)
    assert.equal(plan.sessions.length, 1, 'Duplicate native session across sources must collapse to one')
    assert.equal(plan.sessions[0]?.nativeSessionId, 'cc-same-id-42')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Paseo adapter takes agents and their history from paseo.db', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-migrate-paseo-db-'))
  try {
    const paseoRoot = join(dir, '.paseo')
    const repo = join(dir, 'app')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(join(paseoRoot, 'projects'), { recursive: true })
    const db = new DatabaseSync(join(paseoRoot, 'paseo.db'))
    db.exec(`
      CREATE TABLE agents (id TEXT PRIMARY KEY, record_json TEXT);
      CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY, agent_id TEXT, subagent_id TEXT);
      CREATE TABLE timeline_rows (scope_id INTEGER, seq_start INTEGER, retired_by INTEGER, item_type TEXT, row TEXT);
      CREATE TABLE timeline_text (scope_id INTEGER, seq_start INTEGER, seq INTEGER, text_json TEXT);
    `)
    const agent = (id) =>
      db.prepare('INSERT INTO agents VALUES (?, ?)').run(
        id,
        JSON.stringify({
          id,
          provider: 'claude',
          cwd: repo,
          title: `Agent ${id}`,
          persistence: { provider: 'claude', sessionId: `gone-${id}` },
        }),
      )
    agent('a1')
    agent('a2')
    db.exec("INSERT INTO timeline_scopes VALUES (1, 'a1', NULL), (2, 'a1', 'child')")
    const row = db.prepare('INSERT INTO timeline_rows VALUES (?, ?, ?, ?, ?)')
    const item = (type, text) => JSON.stringify({ timestamp: '2026-12-20T09:00:00Z', item: { type, text } })
    row.run(1, 1, null, 'user_message', item('user_message', 'Why is it slow?'))
    row.run(1, 2, null, 'assistant_message', item('assistant_message', ''))
    row.run(1, 5, 9, 'assistant_message', item('assistant_message', 'Taken back'))
    row.run(2, 1, null, 'user_message', item('user_message', 'Asked by a subagent'))
    const chunk = db.prepare('INSERT INTO timeline_text VALUES (1, 2, ?, ?)')
    chunk.run(2, JSON.stringify('the index.'))
    chunk.run(1, JSON.stringify('It misses '))
    db.close()

    const plan = scanSources(['paseo'], { sourceDir: paseoRoot, homeDir: dir })
    assert.deepEqual(plan.warnings, [])
    assert.equal(plan.sessions.length, 1)
    assert.equal(plan.sessions[0].tier, 'C')
    assert.deepEqual(
      plan.sessions[0].transcript.map((turn) => [turn.role, turn.text]),
      [
        ['user', 'Why is it slow?'],
        ['assistant', 'It misses the index.'],
      ],
    )
    assert.ok(plan.skipped.some((s) => s.label === '1 session' && /history/.test(s.reason)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
