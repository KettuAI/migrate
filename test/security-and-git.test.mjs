import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  detectSecretInText,
  isCredentialPath,
  isSafeSubpath,
  resolveGitAttribution,
} from '../dist/lib.mjs'

test('detectSecretInText catches live credential patterns and ignores normal prose', () => {
  assert.equal(detectSecretInText('Normal deployment runbook for staging cluster.'), null)
  assert.equal(detectSecretInText('Run `pnpm vitest run` before opening a PR.'), null)
  assert.ok(detectSecretInText(`key = ${['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz1234'].join('-')}`))
  assert.ok(detectSecretInText(`token: ${['ghp', '1234567890abcdefghij1234567890'].join('_')}`))
  assert.ok(detectSecretInText(`slack: ${['xoxb', '123456789012', '123456789012', 'abcdef123456'].join('-')}`))
  assert.ok(detectSecretInText(`${['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ')}\nMIIEowIBAAK...`))
  assert.ok(detectSecretInText('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def'))
  assert.ok(detectSecretInText('api_key=super_secret_token_value_123456'))
})

test('isCredentialPath flags auth homes and secret files', () => {
  assert.equal(isCredentialPath('/Users/demo/Library/Application Support/orca/codex-accounts/1/home'), true)
  assert.equal(isCredentialPath('/Users/demo/.t3/userdata/auth.json'), true)
  assert.equal(isCredentialPath('/Users/demo/project/.env.local'), true)
  assert.equal(isCredentialPath('/Users/demo/project/src/index.ts'), false)
})

test('isSafeSubpath rejects traversal and escaping symlinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-migrate-safe-'))
  try {
    const inside = join(dir, 'root')
    const outside = join(dir, 'outside.txt')
    mkdirSync(inside, { recursive: true })
    writeFileSync(join(inside, 'ok.md'), 'ok')
    writeFileSync(outside, 'secret')
    symlinkSync(outside, join(inside, 'escape.md'))

    assert.equal(isSafeSubpath(inside, join(inside, 'ok.md')), true)
    assert.equal(isSafeSubpath(inside, join(inside, '..', 'outside.txt')), false)
    assert.equal(isSafeSubpath(inside, join(inside, 'escape.md')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveGitAttribution attributes external git worktrees back to main repo root and branch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-migrate-git-'))
  try {
    const mainRepo = join(dir, 'repos', 'kettu')
    const wtGitDir = join(mainRepo, '.git', 'worktrees', 'feat-auth')
    const externalWt = join(dir, 'external-worktrees', 'kettu-feat-auth')

    mkdirSync(wtGitDir, { recursive: true })
    mkdirSync(externalWt, { recursive: true })
    writeFileSync(join(mainRepo, '.git', 'HEAD'), 'ref: refs/heads/dev\n')
    writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/auth-lock\n')
    writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
    writeFileSync(join(externalWt, '.git'), `gitdir: ${wtGitDir}\n`)

    const mainAttr = resolveGitAttribution(mainRepo)
    assert.equal(mainAttr.projectRoot, mainRepo)
    assert.equal(mainAttr.isWorktree, false)
    assert.equal(mainAttr.branch, 'dev')

    const wtAttr = resolveGitAttribution(externalWt)
    assert.equal(wtAttr.projectRoot, mainRepo)
    assert.equal(wtAttr.isWorktree, true)
    assert.equal(wtAttr.branch, 'feat/auth-lock')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
