import { readFileSync, chmodSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))

const shared = {
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  minify: true,
  define: {
    __KETTU_MIGRATE_VERSION__: JSON.stringify(pkg.version),
  },
}

await build({
  ...shared,
  entryPoints: [resolve(root, 'src/cli.ts')],
  outfile: resolve(root, 'dist/kettu-migrate.mjs'),
  banner: {
    js: '#!/usr/bin/env node\n',
  },
})

await build({
  ...shared,
  entryPoints: [resolve(root, 'src/index.ts')],
  outfile: resolve(root, 'dist/lib.mjs'),
})

const cliPath = resolve(root, 'dist/kettu-migrate.mjs')
chmodSync(cliPath, 0o755)

// Verify zero non-node:* external imports in shipped single-file bundle
const code = readFileSync(cliPath, 'utf8')
const importMatches = [...code.matchAll(/(?:^|\n)\s*import\s+[^'"]*['"]([^'"]+)['"]/g)]
const nonNode = importMatches.map((m) => m[1]).filter((spec) => !spec.startsWith('node:'))
if (nonNode.length > 0) {
  throw new Error(`Bundle contains disallowed non-builtin imports: ${nonNode.join(', ')}`)
}

const bytes = statSync(cliPath).size
console.log(`Built dist/kettu-migrate.mjs (${(bytes / 1024).toFixed(1)} KiB, zero external runtime imports)`)
