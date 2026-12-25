import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

interface SecretPattern {
  name: string
  regex: RegExp
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  { name: 'private-key-block', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'anthropic-api-key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'openai-api-key', regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: 'github-pat', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: 'github-fine-grained-pat', regex: /\bgithub_pat_[A-Za-z0-9_]{24,}\b/ },
  { name: 'slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { name: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'linear-api-key', regex: /\blin_api_[A-Za-z0-9]{24,}\b/ },
  { name: 'bearer-token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}\b/ },
  {
    name: 'generic-secret-assignment',
    regex: /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*['"]?[A-Za-z0-9._~+/-]{16,}['"]?/i,
  },
]

const CREDENTIAL_SEGMENTS = [
  'codex-accounts',
  'claude-accounts',
  'auth.json',
  'credentials.json',
  'tokens.json',
  'cookies',
  'keychain',
  '.env',
  '.npmrc',
  '.netrc',
]

/**
 * Returns the matched secret rule name when text appears to hold a live token,
 * private key, or credential assignment; otherwise returns null.
 */
export function detectSecretInText(text: string): string | null {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.regex.test(text)) {
      return pattern.name
    }
  }
  return null
}

/**
 * Returns true if a path refers to a credential store or isolated CLI auth home
 * that must never be migrated.
 */
export function isCredentialPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  const parts = normalized.split('/').filter(Boolean)
  for (const part of parts) {
    if (CREDENTIAL_SEGMENTS.includes(part)) return true
    if (part.endsWith('.pem') || part.endsWith('.key') || part.endsWith('.p12')) return true
    if (part.startsWith('.env.')) return true
  }
  return false
}

/**
 * Verifies that `candidate` stays inside `rootDir` after resolving symlinks
 * and relative path segments. Rejects path traversal and symlink escapes.
 */
export function isSafeSubpath(rootDir: string, candidate: string): boolean {
  try {
    const resolvedRoot = realpathSync(resolve(rootDir))
    const resolvedCandidate = resolve(resolvedRoot, candidate)
    // Reject dangling symlinks or escaping links
    lstatSync(resolvedCandidate)
    const realCandidate = realpathSync(resolvedCandidate)
    const rel = relative(resolvedRoot, realCandidate)
    if (rel === '') return true
    return !rel.startsWith('..') && rel !== '..' && !isAbsolute(rel) && !rel.startsWith(`..${sep}`)
  } catch {
    return false
  }
}
