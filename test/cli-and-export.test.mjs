import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const bundlePath = resolve(import.meta.dirname, '..', 'dist', 'kettu-migrate.mjs')

test('built single-file bundle is compact and has zero non-builtin imports', () => {
  assert.equal(existsSync(bundlePath), true)
  const size = statSync(bundlePath).size
  assert.ok(size < 80 * 1024, `Expected bundle < 80 KiB, got ${size} bytes`)

  const code = readFileSync(bundlePath, 'utf8')
  const imports = [...code.matchAll(/(?:^|\n)\s*import\s+[^'"]*['"]([^'"]+)['"]/g)].map((m) => m[1])
  for (const spec of imports) {
    assert.ok(spec.startsWith('node:'), `Disallowed non-node import: ${spec}`)
  }
})

test('CLI executes detect, scan, and export cleanly on a fixture directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-migrate-cli-'))
  try {
    const orcaDir = join(dir, 'orca')
    const botDir = join(orcaDir, 'bots', 'writer')
    mkdirSync(join(botDir, 'memory'), { recursive: true })
    writeFileSync(join(botDir, 'SOUL.md'), '# Writer\nDrafts release notes.\n')
    writeFileSync(join(botDir, 'MEMORY.md'), 'Use concise Simplified Chinese.\n')
    writeFileSync(join(botDir, 'memory', 'secret.md'), `AWS key ${['AKIA', 'IOSFODNN7EXAMPLE'].join('')}\n`)

    const versionOut = execFileSync(process.execPath, [bundlePath, '--version'], { encoding: 'utf8' }).trim()
    assert.match(versionOut, /^\d+\.\d+\.\d+/)

    const detectJson = JSON.parse(
      execFileSync(process.execPath, [bundlePath, 'detect', '--source', 'orca', '--source-dir', orcaDir, '--json'], {
        encoding: 'utf8',
      }),
    )
    assert.equal(detectJson.schemaVersion, 1)
    assert.equal(detectJson.sources[0].detected, true)

    const outBundle = join(dir, 'exported-bundle')
    const exportJson = JSON.parse(
      execFileSync(
        process.execPath,
        [bundlePath, 'export', '--source', 'orca', '--source-dir', orcaDir, '--out', outBundle, '--json'],
        { encoding: 'utf8' },
      ),
    )
    assert.equal(exportJson.botCount, 1)
    assert.equal(existsSync(join(outBundle, 'kettu-migration.json')), true)
    assert.equal(existsSync(join(outBundle, 'bots', 'writer', 'ROLE.md')), true)
    assert.equal(existsSync(join(outBundle, 'bots', 'writer', 'MEMORY.md')), true)
    assert.equal(existsSync(join(outBundle, 'bots', 'writer', 'memory', 'secret.md')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
