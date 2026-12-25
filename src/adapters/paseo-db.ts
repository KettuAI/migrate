// Reads Paseo's `paseo.db`: the messages of every agent and, in its newest versions, the agents and
// workspaces too, which are JSON files before that.

import type { DatabaseSync } from 'node:sqlite'
import { listColumns, listTables } from '../fs-utils.js'
import type { TranscriptBuilder } from '../transcript.js'

type Json = Record<string, unknown>

const MESSAGE_COLUMNS: Record<string, string[]> = {
  timeline_scopes: ['id', 'agent_id', 'subagent_id'],
  timeline_rows: ['scope_id', 'seq_start', 'retired_by', 'item_type', 'row'],
  timeline_text: ['scope_id', 'seq_start', 'seq', 'text_json'],
}

/** The agent's own messages, without those of its subagents and those a rewind took back. */
const OWN_MESSAGES =
  'FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ' +
  "AND item_type IN ('user_message', 'assistant_message')"

const SPOKEN_START = '<spoken-input>'
const SPOKEN_END = '</spoken-input>'
const SPOKEN_NOTE = '<instruction>This message was spoken by the user.'

const asRecord = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null

function parseRecord(json: unknown): Json | null {
  try {
    return asRecord(JSON.parse(String(json)))
  } catch {
    return null
  }
}

/** What the user said, without the note to the agent that Paseo stores around a voice message. */
function withoutVoiceNote(text: string): string {
  const end = text.lastIndexOf(SPOKEN_END)
  if (!text.startsWith(SPOKEN_START) || end < 0) return text
  const rest = text.slice(end + SPOKEN_END.length).trim()
  return rest === '' || rest.startsWith(SPOKEN_NOTE) ? text.slice(SPOKEN_START.length, end) : text
}

export class PaseoDatabase {
  /** What is stored here in a shape this reader does not know. */
  readonly unknown: string[] = []
  private readonly tables: Set<string>
  private readonly hasMessages: boolean

  constructor(private readonly db: DatabaseSync) {
    this.tables = listTables(db)
    // Every version that has this file keeps the messages in it.
    this.hasMessages = Object.entries(MESSAGE_COLUMNS).every(([table, columns]) => {
      const present = listColumns(db, table)
      return columns.every((column) => present.has(column))
    })
    if (!this.hasMessages) this.unknown.push('messages')
    for (const table of ['agents', 'workspaces']) {
      if (this.tables.has(table) && !listColumns(db, table).has('record_json')) {
        this.unknown.push(table)
      }
    }
  }

  /** The stored agents, archived ones included. `null` stands for one that cannot be read. */
  agents(): Iterable<Json | null> {
    return this.records('agents')
  }

  /** The stored workspaces, archived ones included. `null` stands for one that cannot be read. */
  workspaces(): Iterable<Json | null> {
    return this.records('workspaces')
  }

  /** Paseo moves its workspaces in here once, and does not look at their files after that. */
  get ownsWorkspaces(): boolean {
    return this.importMarker('workspace_registry_meta') !== null
  }

  /**
   * True while the files of the agents are only the leftover of a move in here. Once Paseo has put
   * them aside, new files come from an older version the user went back to.
   */
  get agentFilesAreLeftover(): boolean {
    return this.importMarker('agent_storage_meta')?.legacyDir === 'pending'
  }

  countMessages(agentId: string): number {
    const scope = this.scopeOf(agentId)
    if (scope === null) return 0
    const row = this.db.prepare(`SELECT COUNT(*) AS n ${OWN_MESSAGES}`).get(scope)
    return Number(row?.n ?? 0)
  }

  /**
   * Adds the agent's own messages, the newest first, and returns how many could not be read. The
   * text of a reply is stored apart from it, in the chunks it was streamed in.
   */
  readHistory(agentId: string, transcript: TranscriptBuilder): number {
    const scope = this.scopeOf(agentId)
    if (scope === null) return 0
    const chunks = this.db.prepare(
      'SELECT text_json FROM timeline_text WHERE scope_id = ? AND seq_start = ? ORDER BY seq',
    )
    const rows = this.db
      .prepare(`SELECT seq_start, item_type, row ${OWN_MESSAGES} ORDER BY seq_start DESC`)
      .iterate(scope) as Iterable<{ seq_start: number; item_type: string; row: string }>
    let unreadable = 0
    for (const row of rows) {
      const parsed = parseRecord(row.row)
      const item = asRecord(parsed?.item)
      if (!item) {
        unreadable++
        continue
      }
      let text = typeof item.text === 'string' ? item.text : ''
      const role = row.item_type === 'user_message' ? 'user' : 'assistant'
      if (role === 'user') {
        text = withoutVoiceNote(text)
      } else if (!text) {
        try {
          text = (chunks.all(scope, row.seq_start) as Array<{ text_json: string }>)
            .map((chunk) => String(JSON.parse(chunk.text_json)))
            .join('')
        } catch {
          unreadable++
          continue
        }
      }
      const at = typeof parsed?.timestamp === 'string' ? parsed.timestamp : undefined
      if (!transcript.addOlder(role, text, at)) break
    }
    return unreadable
  }

  private *records(table: 'agents' | 'workspaces'): Iterable<Json | null> {
    if (!this.tables.has(table) || this.unknown.includes(table)) return
    const rows = this.db.prepare(`SELECT record_json FROM ${table} ORDER BY rowid`).iterate()
    for (const row of rows as Iterable<Json>) yield parseRecord(row.record_json)
  }

  private importMarker(table: 'agent_storage_meta' | 'workspace_registry_meta'): Json | null {
    if (!this.tables.has(table)) return null
    const row = this.db
      .prepare(`SELECT value FROM ${table} WHERE key = 'legacy_json_import_v1'`)
      .get()
    return row ? (parseRecord(row.value) ?? {}) : null
  }

  private scopeOf(agentId: string): number | null {
    if (!this.hasMessages) return null
    const row = this.db
      .prepare('SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL')
      .get(agentId)
    return row ? Number(row.id) : null
  }
}
