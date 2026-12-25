import type { MigratedTranscriptTurn } from './contract.js'
import { detectSecretInText } from './security.js'

/** What Kettu keeps of one session's transcript. */
export const MAX_TRANSCRIPT_TURNS = 200
export const MAX_TRANSCRIPT_CHARS = 200_000
export const MAX_TURN_CHARS = 8000

/** `1 session`, `2 sessions`. */
export const counted = (n: number, thing: string): string => `${n} ${thing}${n === 1 ? '' : 's'}`

/** What an agent or its harness adds under the user's name, one block after another. */
const INJECTED =
  /^(?:# AGENTS\.md instructions[\s\S]*?(?:<\/INSTRUCTIONS>|$)|<(INSTRUCTIONS|user_instructions|environment_context|environments|additional_context|agent_message_board|user_shell_command|turn_aborted|subagent_notification|internal_context|recommended_plugins|permissions instructions|task-notification|system-reminder|local-command-(?:caveat|stdout|stderr)|command-message)>[\s\S]*?(?:<\/\1>|$))\s*/i
const COMMAND = /^<command-name>([^<]*)<\/command-name>\s*/i
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>\s*/i

/** A user's message as they typed it; empty when none of it is theirs. */
export function typedText(raw: string): string {
  let text = raw.trim()
  for (let next = text.replace(INJECTED, ''); next !== text; next = text.replace(INJECTED, '')) {
    text = next
  }
  const command = COMMAND.exec(text)
  if (!command) return text
  const args = COMMAND_ARGS.exec(text)?.[1]?.trim() ?? ''
  return `${command[1]!.trim()} ${args}`.trim()
}

/** Collects turns from the newest to the oldest, so a long conversation keeps its latest part. */
export class TranscriptBuilder {
  /** Messages left out because they look like they hold a secret. */
  omitted = 0
  private readonly newestFirst: MigratedTranscriptTurn[] = []
  private chars = 0

  /** Adds an older turn; false once the transcript is full. */
  addOlder(role: MigratedTranscriptTurn['role'], raw: string, timestamp?: string): boolean {
    const text = role === 'user' ? typedText(raw) : raw.trim()
    if (!text) return true
    if (detectSecretInText(text)) {
      this.omitted++
      return true
    }
    const clipped = text.slice(0, MAX_TURN_CHARS)
    if (
      this.newestFirst.length >= MAX_TRANSCRIPT_TURNS ||
      this.chars + clipped.length > MAX_TRANSCRIPT_CHARS
    ) {
      return false
    }
    this.chars += clipped.length
    this.newestFirst.push({ role, text: clipped, ...(timestamp ? { timestamp } : {}) })
    return true
  }

  turns(): MigratedTranscriptTurn[] {
    return [...this.newestFirst].reverse()
  }
}
