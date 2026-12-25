// Writes dist/manifest.json for the bundle, its signature and the checksums of a release.
//
// Kettu runs a bundle only when this manifest carries a signature of the release key it has built
// in and the bundle matches the manifest, so a release needs no new version of Kettu. The key is a
// PKCS#8 PEM in MIGRATE_SIGNING_KEY; without it only `--unsigned` writes a manifest, for a local try.

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
const unsigned = args.includes('--unsigned')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const version = args.find((arg) => !arg.startsWith('-')) ?? pkg.version
if (version !== pkg.version) {
  throw new Error(`The release is ${version}, but package.json says ${pkg.version}`)
}

const bundle = readFileSync(resolve(root, 'dist/kettu-migrate.mjs'))
const sha256 = createHash('sha256').update(bundle).digest('hex')
const manifest = Buffer.from(
  `${JSON.stringify(
    {
      schemaVersion: 1,
      version,
      minNodeVersion: '22.5.0',
      generatedAt: new Date().toISOString(),
      sources: ['orca', 't3', 'paseo'],
      bundle: { filename: 'kettu-migrate.mjs', sizeBytes: bundle.length, sha256 },
    },
    null,
    2,
  )}\n`,
)
writeFileSync(resolve(root, 'dist/manifest.json'), manifest)
writeFileSync(resolve(root, 'dist/SHA256SUMS.txt'), `${sha256}  kettu-migrate.mjs\n`)

if (!unsigned) {
  const pem = process.env.MIGRATE_SIGNING_KEY ?? ''
  if (!pem.trim()) throw new Error('MIGRATE_SIGNING_KEY is not set, and Kettu runs no unsigned release')
  // The name is signed too, so nothing else signed with this key passes as a manifest.
  const message = Buffer.concat([Buffer.from('kettu-migrate/manifest.json\n'), manifest])
  const signature = sign(null, message, createPrivateKey(pem))
  const keys = JSON.parse(readFileSync(resolve(root, 'scripts/release-key.json'), 'utf8'))
  const accepted = Object.values(keys).some((key) => {
    const x = Buffer.from(key, 'base64').toString('base64url')
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' })
    return verify(null, message, publicKey, signature)
  })
  if (!accepted) throw new Error('Kettu would refuse this signature: it is not from a release key it knows')
  writeFileSync(resolve(root, 'dist/manifest.json.sig'), `${signature.toString('base64')}\n`)
}
console.log(`${unsigned ? 'Wrote' : 'Signed'} dist/manifest.json (v${version}, ${bundle.length} bytes)`)
