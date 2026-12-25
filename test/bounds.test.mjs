import test from 'node:test'
import assert from 'node:assert/strict'
import { fitPlan, MAX_TRANSCRIPT_BYTES } from '../dist/lib.mjs'

function session(n, fields = {}) {
  return {
    dedupeKey: `k${n}`,
    source: 't3',
    harnessId: 'codex',
    canonicalConfigDir: null,
    nativeSessionId: null,
    title: `Session ${n}`,
    cwd: '/code/app',
    projectRoot: '/code/app',
    externalWorktree: false,
    tier: 'C',
    updatedAt: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(),
    ...fields,
  }
}

function plan(sessions) {
  return {
    schemaVersion: 1,
    migratorVersion: '0.1.0',
    generatedAt: '2026-12-25T00:00:00Z',
    sources: [{ source: 't3', label: 'T3 Code', detected: true, inspectedPaths: [], foundPaths: [] }],
    projects: [],
    sessions,
    bots: [],
    repoInitScripts: [],
    skipped: [],
    warnings: [],
  }
}

test('fitPlan shortens an over-long title instead of losing the whole plan', () => {
  const fitted = fitPlan(plan([session(1, { title: '🦊'.repeat(400), branch: 'b'.repeat(300) })]))
  assert.ok(fitted.sessions[0].title.length <= 200)
  assert.ok(fitted.sessions[0].title.isWellFormed())
  assert.equal(fitted.sessions[0].branch, undefined)
})

test('fitPlan keeps the newest sessions and says how many it left out', () => {
  const fitted = fitPlan(plan(Array.from({ length: 10_050 }, (_, n) => session(n))))
  assert.equal(fitted.sessions.length, 10_000)
  assert.equal(fitted.sessions[0].title, 'Session 10049')
  assert.ok(fitted.skipped.some((s) => s.label === '50 older sessions'))
})

test('fitPlan keeps many long transcripts under what Kettu reads', () => {
  const transcript = Array.from({ length: 25 }, () => ({ role: 'user', text: '字'.repeat(8000) }))
  const fitted = fitPlan(plan(Array.from({ length: 60 }, (_, n) => session(n, { transcript }))))
  assert.equal(fitted.sessions.length, 60)
  assert.equal(fitted.sessions[0].transcript.length, 25)
  assert.equal(fitted.sessions.at(-1).transcript.length, 10)
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) < MAX_TRANSCRIPT_BYTES * 1.5)
  assert.ok(fitted.skipped.some((s) => /last messages/.test(s.reason)))
})
