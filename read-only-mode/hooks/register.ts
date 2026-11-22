import type { Register } from 'claude-code'

// Phrases in the person's own message that turn read-only on or off.
// "off" is checked first, so "read only off" turns it off.
const OFF = /\b(go ahead|you can change it|read[- ]only off|turn off read[- ]only)\b/i
const ON = /\b(read[- ]only|don'?t (change|touch|edit) anything|do not (change|touch|edit) anything|make no changes)\b/i

// Bash commands that change a repository or GitHub.
const BASH_WRITE =
  /\bgit\s+(commit|push|merge|rebase|reset|tag)(?![-\w])|\bgh\s+(pr|issue)\s+(create|merge|edit|close|reopen|comment|review)\b/

// Jira / Confluence tools that write. Read tools (get, search, list) pass.
const MCP_WRITE = /__(create|edit|update|transition|addOrEdit|delete|executeWrite|executeDestructive)/i

const isAtlassian = (tool: string): boolean =>
  /Jira|Confluence|execute(Write|Destructive)/.test(tool)

const NOTE_ON =
  '[read-only-mode] The user asked for read only. Edits, commits, pushes, merges and Jira/Confluence writes ' +
  'are blocked until they say "go ahead" or "read only off". Investigate and report; do not try to work around the block.'

export const register: Register = on => {
  let isOn = false

  on('prompt.submit', ($, e, next) => {
    // Only the person's own messages (typed, or from their phone) switch it.
    const isPerson = e.origin.kind === 'composer' || e.origin.kind === 'bridge'

    if (!isPerson || e.isMeta) {
      return next(e)
    }

    if (isOn && OFF.test(e.text)) {
      isOn = false
      $.ui.status(undefined)
      $.ui.toast('Read only is OFF.')
      return next(e)
    }

    if (!isOn && ON.test(e.text)) {
      isOn = true
      $.ui.status('Read only: ON')
      $.ui.toast('Read only is ON: no edits, commits, pushes or Jira writes.')
      return next({ ...e, context: [...(e.context ?? []), NOTE_ON] })
    }

    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', ($, e, next) => {
    if (!isOn) {
      return next(e)
    }

    const why = `Read only is ON, so ${e.tool} is blocked. Tell the user what you would change; they can say "go ahead" to allow changes.`

    if (e.tool === 'Edit' || e.tool === 'Write' || e.tool === 'NotebookEdit') {
      return { deny: why }
    }

    if (e.tool === 'Bash' && BASH_WRITE.test(e.command)) {
      return { deny: why }
    }

    if (e.tool.startsWith('mcp__') && isAtlassian(e.tool) && MCP_WRITE.test(e.tool)) {
      return { deny: why }
    }

    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'read-only-mode: its guard failed.' }))

  on('session.end', ($, e, next) => {
    isOn = false
    $.ui.status(undefined)
    return next(e)
  })
}
