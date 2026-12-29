import { basename, isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  MigratedProject,
  MigratedSession,
  MigrationWarning,
  SkippedItem,
} from '../contract.js'
import {
  canonicalizePath,
  isDirectory,
  isFile,
  listColumns,
  listTables,
  makeSessionDedupeKey,
  normalizeHarnessId,
  openSqliteReadOnly,
  resolveGitAttribution,
} from '../fs-utils.js'
import { defaultConfigDir, NativeSessions } from '../native-files.js'
import { detectSecretInText, isCredentialPath } from '../security.js'
import {
  counted,
  NO_HISTORY,
  omittedReason,
  TranscriptBuilder,
  typedText,
  usableTitle,
} from '../transcript.js'
import {
  addProjectPath,
  isInside,
  type OrcaCatalog,
  type OrcaPlace,
  record,
  type Row,
  splitWorktreeId,
  str,
} from './orca-profile.js'

export interface OrcaSessionScan {
  appDataDir: string
  native: NativeSessions
  homeDir: string
  /** Null when Orca's own list of projects could not be read. */
  catalog: OrcaCatalog | null
  projectMap: Map<string, MigratedProject>
  sessions: MigratedSession[]
  skipped: SkippedItem[]
  warnings: MigrationWarning[]
  /** Reads a database of an earlier layout; false when it is none of those either. */
  readEarlier: (db: DatabaseSync) => boolean
}

interface Chat {
  id: string
  /** The history that counts now; null in a chat Orca has not moved to its new tables yet. */
  epoch: string | null
  record: Row
  activeAt: number
}

interface ChatMessage {
  role: 'user' | 'assistant'
  text: string
  at?: string
  images?: number
}

interface ChatStore {
  chats: () => Iterable<Chat>
  /** What the user sees of a chat, the newest first. */
  messagesOf: (chat: Chat) => Iterable<ChatMessage>
  firstPromptOf: (chat: Chat) => string | null
  countOf: (chat: Chat) => number | undefined
}

/** Chats that belong to no project run in this workspace. */
const FLOATING_WORKSPACE = 'global-floating-terminal'

function millis(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function iso(value: unknown): string | undefined {
  const ms = millis(value)
  return ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined
}

/** The text of a stored message; null for anything else, such as a tool call. */
function messageOf(body: Row): { role: 'user' | 'assistant'; texts: string[]; images: number } | null {
  if (body.kind !== 'message' || (body.role !== 'user' && body.role !== 'assistant')) return null
  // A notice that mail from other agents came in is written under the user's name.
  if (record(record(body.from).orchestration).message === 'mail-notice') return null
  const blocks = Array.isArray(body.blocks) ? body.blocks.map(record) : []
  const texts = blocks.flatMap((block) =>
    block.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
  )
  return { role: body.role, texts, images: blocks.filter((b) => b.type === 'image-ref').length }
}

/** Chats the user deleted stay in the database until Orca clears them out. */
const notDeleted = (tables: Set<string>): string =>
  tables.has('agent_session_store_meta')
    ? ' WHERE NOT EXISTS (SELECT 1 FROM agent_session_store_meta AS m ' +
      "WHERE m.key = 'journal.forgotten-chat:' || r.session_id)"
    : ''

/** `agent-session-domain.db`: each chat's items as they are now, one row each. */
function openDomain(db: DatabaseSync, tables: Set<string>, older: ChatStore | null): ChatStore {
  const chats = db.prepare(
    'SELECT r.session_id, r.record_json, c.epoch, c.last_activity_at FROM agent_session_records AS r ' +
      `LEFT JOIN journal_chat_state AS c ON c.session_id = r.session_id${notDeleted(tables)}`,
  )
  const cleared = db.prepare(
    'SELECT MAX(sequence) AS sequence FROM journal_items ' +
      'WHERE session_id = ? AND epoch = ? AND hidden = 0 AND context_clear = 1',
  )
  const shown =
    'FROM journal_items WHERE session_id = ? AND epoch = ? AND hidden = 0 AND root = 1 ' +
    "AND kind = 'message' AND message_role IN ('user', 'assistant') AND sequence > ?"
  const newestFirst = db.prepare(
    `SELECT item_id, payload_json ${shown} ORDER BY sequence DESC, sequence_index DESC, ordinal DESC`,
  )
  const oldestPrompts = db.prepare(
    `SELECT payload_json ${shown} AND message_role = 'user' ` +
      'ORDER BY sequence, sequence_index, ordinal LIMIT 5',
  )
  const count = db.prepare(`SELECT COUNT(*) AS n ${shown}`)
  // The end of a reply that was still being written is kept beside its row.
  const tail = tables.has('journal_text_tail')
    ? db.prepare(
        'SELECT text FROM journal_text_tail ' +
          'WHERE session_id = ? AND epoch = ? AND item_id = ? AND seq > ? ORDER BY seq',
      )
    : null
  /** Only what came after the last /clear is still part of the conversation. */
  const start = (chat: Chat): number =>
    Number((cleared.get(chat.id, chat.epoch) as Row | undefined)?.sequence ?? -1)
  return {
    *chats() {
      for (const row of chats.iterate() as Iterable<Row>) {
        yield {
          id: String(row.session_id),
          epoch: str(row.epoch),
          record: record(row.record_json),
          activeAt: millis(row.last_activity_at),
        }
      }
    },
    *messagesOf(chat) {
      if (chat.epoch === null) {
        yield* older?.messagesOf(chat) ?? []
        return
      }
      for (const row of newestFirst.iterate(chat.id, chat.epoch, start(chat)) as Iterable<Row>) {
        const payload = record(row.payload_json)
        const message = messageOf(record(payload.body))
        if (!message) continue
        let text = message.texts.join('\n\n')
        if (tail && message.role === 'assistant' && message.texts.length === 1) {
          const after = Number(payload.revision ?? 0)
          const parts = tail.all(chat.id, chat.epoch, String(row.item_id), after) as Row[]
          text += parts.map((part) => String(part.text)).join('')
        }
        yield { role: message.role, text, at: iso(payload.observedAt), images: message.images }
      }
    },
    firstPromptOf(chat) {
      if (chat.epoch === null) return null
      for (const row of oldestPrompts.iterate(chat.id, chat.epoch, start(chat)) as Iterable<Row>) {
        const message = messageOf(record(record(row.payload_json).body))
        const text = typedText(message?.texts.join('\n\n') ?? '')
        if (text && !detectSecretInText(text)) return text
      }
      return null
    },
    countOf: (chat) =>
      chat.epoch === null
        ? older?.countOf(chat)
        : Number((count.get(chat.id, chat.epoch, start(chat)) as Row).n),
  }
}

/** `agent-session-journal.db`: every change to a chat, one row each, which replay into its items. */
function openJournal(db: DatabaseSync, tables: Set<string>): ChatStore {
  const epochOf = db.prepare('SELECT epoch FROM journal_sessions WHERE session_id = ?')
  const rows = db.prepare(
    'SELECT row_json FROM journal_rows WHERE session_id = ? AND epoch = ? ORDER BY seq',
  )
  const replay = (chat: Chat): ChatMessage[] => {
    const epoch = str((epochOf.get(chat.id) as Row | undefined)?.epoch)
    if (!epoch) return []
    // A Map keeps the place of an item that is written again.
    const items = new Map<string, ChatMessage>()
    const echoes = new Set<string>()
    const change = (kind: unknown, itemId: string, entry: Row, at: unknown): void => {
      if (kind === 'tombstone') {
        items.delete(itemId)
        return
      }
      const body = record(entry.body)
      if (body.contextClear != null) items.clear()
      const message = messageOf(body)
      if (message) {
        items.set(itemId, {
          role: message.role,
          text: message.texts.join('\n\n'),
          at: items.get(itemId)?.at ?? iso(at),
          images: message.images,
        })
      }
    }
    for (const { row_json } of rows.iterate(chat.id, epoch) as Iterable<Row>) {
      const row = record(row_json)
      if (row.kind === 'submission') {
        change('item', `orca:${encodeURIComponent(String(row.clientMessageId))}`, row, row.ts)
      } else if (row.kind === 'dispatch') {
        const echo = str(row.providerItemId)
        if (echo) echoes.add(echo)
      } else if (row.kind === 'lifecycle-batch') {
        for (const mutation of Array.isArray(row.mutations) ? row.mutations.map(record) : []) {
          if (mutation.agentId == null) {
            change(mutation.kind, String(mutation.itemId), mutation, mutation.observedAt ?? row.ts)
          }
        }
      } else if (row.agentId == null && (row.kind === 'item' || row.kind === 'tombstone')) {
        // Marks for a stop or the queue are tombstones too, of items that never were.
        change(row.kind, String(row.itemId), row, row.ts)
      }
    }
    // The agent repeats what the user sent, so each such message is there twice.
    const sent = new Set<string>()
    for (const [id, item] of items) if (id.startsWith('orca:')) sent.add(item.text.trim())
    return [...items]
      .filter(
        ([id, item]) =>
          item.role !== 'user' ||
          id.startsWith('orca:') ||
          (!echoes.has(id) && !sent.has(item.text.trim())),
      )
      .map(([, item]) => item)
  }
  return {
    *chats() {
      const records = db.prepare(
        `SELECT r.session_id, r.record_json FROM agent_session_records AS r${notDeleted(tables)}`,
      )
      for (const row of records.iterate() as Iterable<Row>) {
        yield { id: String(row.session_id), epoch: null, record: record(row.record_json), activeAt: 0 }
      }
    },
    messagesOf: (chat) => replay(chat).reverse(),
    firstPromptOf: () => null,
    countOf: () => undefined,
  }
}

const has = (columns: Set<string>, ...names: string[]): boolean =>
  names.every((name) => columns.has(name))

function isDomain(db: DatabaseSync): boolean {
  return (
    has(listColumns(db, 'agent_session_records'), 'session_id', 'record_json') &&
    has(listColumns(db, 'journal_chat_state'), 'session_id', 'epoch', 'last_activity_at') &&
    has(
      listColumns(db, 'journal_items'),
      ...['session_id', 'epoch', 'item_id', 'ordinal', 'sequence', 'sequence_index', 'hidden', 'root'],
      ...['kind', 'message_role', 'context_clear', 'payload_json'],
    )
  )
}

function isJournal(db: DatabaseSync): boolean {
  return (
    has(listColumns(db, 'agent_session_records'), 'session_id', 'record_json') &&
    has(listColumns(db, 'journal_sessions'), 'session_id', 'epoch') &&
    has(listColumns(db, 'journal_rows'), 'session_id', 'epoch', 'seq', 'row_json')
  )
}

/** The agent's own IDs of a chat, the newest first: resuming or moving a chat can give it another. */
function nativeIds(chat: Row, harnessId: string): string[] {
  const chain = Array.isArray(chat.providerHandleChain) ? chat.providerHandleChain.map(record) : []
  const ids = chain.reverse().flatMap((link) => {
    const handle = record(link.handle)
    const agent = str(handle.agent) ?? str(handle.provider)
    // A chat can have changed its agent; the IDs of the one before mean nothing to this one.
    if (agent && normalizeHarnessId(agent) !== harnessId) return []
    const id = str(handle.sessionId) ?? str(handle.threadId) ?? str(handle.nativeId)
    return id ? [id] : []
  })
  return [...new Set(ids)]
}

/** The config folder a chat ran with; null for the usual one. */
function configDirOf(
  chat: Row,
  harnessId: string,
  scan: OrcaSessionScan,
): { dir: string | null; isolated: boolean } {
  const launched = record(record(chat.launchedAccount).accountHome)
  const path = str(launched.path) ?? str(record(chat.accountHome).path)
  if (!path || !isAbsolute(path)) return { dir: null, isolated: false }
  const dir = canonicalizePath(path)
  if (isInside(scan.appDataDir, dir) || isCredentialPath(dir)) {
    return { dir: null, isolated: true }
  }
  const usual = defaultConfigDir(harnessId, scan.homeDir)
  return { dir: usual && dir !== canonicalizePath(usual) ? dir : null, isolated: false }
}

/** Finds the newest ID the agent can still resume, looking only where Kettu will. */
function findRecord(
  ids: string[],
  harnessId: string,
  config: { dir: string | null; isolated: boolean },
  native: NativeSessions,
): { nativeId: string | null; configDir: string | null; resumable: boolean; seen: boolean } {
  for (const id of ids) {
    for (const configDir of new Set([config.dir, null])) {
      const found = native.has(harnessId, configDir, id)
      // What an agent unknown here keeps in Orca's own folder is out of reach for sure.
      if (found === true || (found === null && !config.isolated)) {
        return { nativeId: id, configDir, resumable: true, seen: found === true }
      }
    }
  }
  return { nativeId: ids[0] ?? null, configDir: config.dir, resumable: false, seen: false }
}

type Outcome = 'done' | 'empty' | 'remote' | 'hidden' | 'unlisted' | 'withoutFolder' | 'truncated' | 'clipped' | 'images'

function readChat(chat: Chat, store: ChatStore, scan: OrcaSessionScan, note: (k: Outcome, n?: number) => void): Outcome {
  const { catalog, projectMap } = scan
  const location = record(chat.record.location)
  const isRemote = (str(location.executionHostId) ?? 'local') !== 'local'
  if (isRemote || str(location.wslDistro)) return 'remote'

  const workspaceId = str(location.workspaceId) ?? ''
  const worktree = splitWorktreeId(workspaceId)
  let place: OrcaPlace | undefined
  if (catalog && workspaceId !== FLOATING_WORKSPACE) {
    place = worktree
      ? catalog.repos.get(worktree.repoId)
      : catalog.folders.get(workspaceId.replace(/^folder:/, ''))
    if (!place) return 'unlisted'
    if (place.state === 'hidden' || place.state === 'remote') return place.state
  }
  const workspacePath = worktree?.path ?? place?.path
  const rawCwd = str(chat.record.launchDirectory) ?? workspacePath
  if (!rawCwd || !isAbsolute(rawCwd) || isCredentialPath(rawCwd)) return 'withoutFolder'
  const cwd = canonicalizePath(rawCwd)

  const harnessId = normalizeHarnessId(str(chat.record.provider))
  const { nativeId, configDir, resumable, seen } = findRecord(
    nativeIds(chat.record, harnessId),
    harnessId,
    configDirOf(chat.record, harnessId, scan),
    scan.native,
  )
  const transcript = new TranscriptBuilder()
  if (!seen) {
    for (const message of store.messagesOf(chat)) {
      if (!transcript.addOlder(message.role, message.text, message.at)) break
      note('images', message.images)
    }
    if (transcript.truncated) note('truncated')
    note('clipped', transcript.clipped)
  }
  if (transcript.omitted > 0) {
    scan.skipped.push({
      source: 'orca',
      category: 'credential',
      label: `Orca chat ${chat.id}`,
      reason: omittedReason(transcript.omitted),
    })
  }
  const turns = transcript.turns()
  if (!resumable && turns.length === 0) return 'empty'

  const attr = resolveGitAttribution(cwd)
  const projectRoot = place?.projectRoot ?? canonicalizePath(attr.projectRoot)
  if (!catalog && isDirectory(cwd)) addProjectPath(projectMap, cwd)
  const isWorktree =
    attr.isWorktree ||
    (worktree !== null && place !== undefined && canonicalizePath(worktree.path) !== place.path)
  const model = str(record(chat.record.options).model)
  const name =
    str(chat.record.conversationName) ?? str(record(chat.record.providerConversationTitle).title)
  const createdAt = millis(chat.record.createdAt)
  scan.sessions.push({
    dedupeKey: makeSessionDedupeKey(harnessId, configDir, nativeId, `orca:${chat.id}`),
    source: 'orca',
    harnessId,
    canonicalConfigDir: configDir,
    nativeSessionId: nativeId,
    title:
      usableTitle(name) ??
      (store.firstPromptOf(chat) ?? turns.find((turn) => turn.role === 'user')?.text)?.slice(0, 80) ??
      `Orca chat (${basename(cwd)})`,
    cwd,
    projectRoot,
    externalWorktree: isWorktree,
    ...(attr.branch ? { branch: attr.branch } : {}),
    tier: resumable ? 'A' : 'C',
    ...(model ? { model } : {}),
    createdAt: iso(createdAt),
    updatedAt: iso(Math.max(chat.activeAt, millis(chat.record.updatedAt), createdAt)),
    turnCount: store.countOf(chat) ?? (resumable ? undefined : turns.length),
    ...(turns.length > 0 ? { transcript: turns } : {}),
  })
  return 'done'
}

const LEFT_OUT: ReadonlyArray<[Outcome, string, string]> = [
  ['hidden', 'chat', 'Their projects are hidden in Orca'],
  ['remote', 'chat', 'They ran on another host, not on this computer'],
  ['unlisted', 'chat', 'Their projects are not in the active Orca profile'],
  ['withoutFolder', 'chat', 'Orca no longer knows their folder'],
  ['empty', 'empty session', NO_HISTORY],
  ['truncated', 'session', 'Only their latest messages were kept'],
  ['clipped', 'long message', 'Cut to fit the message length limit'],
  ['images', 'image', 'Attached images are not migrated'],
]

/** Reads the chats, which all profiles of Orca keep in one database. */
export function scanOrcaSessions(scan: OrcaSessionScan): void {
  const journalPath = join(scan.appDataDir, 'agent-session-journal.db')
  const domainPath = join(scan.appDataDir, 'agent-session-domain.db')
  const dbPath = [domainPath, journalPath].find((path) => isFile(path))
  if (!dbPath) return
  const handles: Array<ReturnType<typeof openSqliteReadOnly>> = []
  try {
    const handle = openSqliteReadOnly(dbPath)
    handles.push(handle)
    const tables = listTables(handle.db)
    let store: ChatStore | null = null
    if (isDomain(handle.db)) {
      let older: ChatStore | null = null
      if (dbPath !== journalPath && isFile(journalPath)) {
        try {
          const journal = openSqliteReadOnly(journalPath)
          handles.push(journal)
          if (isJournal(journal.db)) older = openJournal(journal.db, listTables(journal.db))
        } catch {
          // Only chats that Orca has not moved yet need it, and those then count as empty.
        }
      }
      store = openDomain(handle.db, tables, older)
    } else if (isJournal(handle.db)) {
      store = openJournal(handle.db, tables)
    } else if (!scan.readEarlier(handle.db)) {
      scan.warnings.push({
        source: 'orca',
        code: 'orca-sessions-unknown',
        message: 'This version of Orca stores its chats in a way that is not supported yet',
        path: dbPath,
      })
    }
    if (!store) return

    const outcomes = new Map<Outcome, number>()
    const note = (k: Outcome, n = 1): void => { if (n > 0) outcomes.set(k, (outcomes.get(k) ?? 0) + n) }
    let unreadable = 0
    for (const chat of store.chats()) {
      try {
        if (!str(chat.record.provider)) throw new Error('Not a chat record')
        note(readChat(chat, store, scan, note))
      } catch {
        unreadable++
      }
    }
    for (const [outcome, thing, reason] of LEFT_OUT) {
      const n = outcomes.get(outcome)
      if (!n) continue
      scan.skipped.push({
        source: 'orca',
        category: 'unsupported',
        label: counted(n, thing),
        reason,
      })
    }
    if (unreadable > 0) {
      scan.warnings.push({
        source: 'orca',
        code: 'orca-session-damaged',
        message: `${counted(unreadable, 'chat')} could not be read`,
        path: dbPath,
      })
    }
  } catch (err) {
    scan.warnings.push({
      source: 'orca',
      code: 'session-journal-read-error',
      message: err instanceof Error ? err.message : String(err),
      path: dbPath,
    })
  } finally {
    for (const handle of handles) handle.cleanup()
  }
}
