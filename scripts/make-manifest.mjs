import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const version = process.argv[2] || pkg.version
const bundlePath = resolve(root, 'dist/kettu-migrate.mjs')
const bytes = readFileSync(bundlePath)
const sha256 = createHash('sha256').update(bytes).digest('hex')
const sizeBytes = statSync(bundlePath).size

const manifest = {
  schemaVersion: 1,
  version,
  minNodeVersion: '22.5.0',
  generatedAt: new Date().toISOString(),
  sources: ['orca', 't3', 'paseo'],
  bundle: {
    filename: 'kettu-migrate.mjs',
    sizeBytes,
    sha256,
  },
}

writeFileSync(resolve(root, 'dist/manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
writeFileSync(resolve(root, 'dist/SHA256SUMS.txt'), `${sha256}  kettu-migrate.mjs\n`)
console.log(`Wrote dist/manifest.json (v${version}, sha256=${sha256.slice(0, 12)}..., ${sizeBytes} bytes)`)
