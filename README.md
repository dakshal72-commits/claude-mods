# claude-mods

Mods for Claude Code, aimed at using less of your plan.

## fresh-chat-nudge

Watches how full the chat's context window is and says when starting a new chat is the better move.

- At 50% full: a toast and a status line, and Claude says a new chat soon is a good idea.
- At 80% full: Claude opens its next reply by saying to start a new chat now.
- Both times the reply ends with a handoff prompt in one copyable block: the goal, what is done, the next steps, the files, branches and tickets involved, the skills to load, and the decisions made, so the new chat can carry on.
- Resets after a compact or clear.
- `/handoff` writes the same handoff prompt whenever you ask, at any context level.

## subagent-router

Has Claude hand lookups and other information-gathering to subagents, on a model chosen by difficulty: Haiku for simple pulls, Sonnet for multi-step lookups, Opus for hard investigations. Never Fable.

- A subagent asked to run on Fable is moved to Opus.
- A subagent with no model named gets Sonnet (Haiku for search agents, Opus for planning).
- A fork is refused while the chat is on Fable, since a fork runs on the parent's model.
- Browser and computer-use tasks go to subagents too, on Sonnet at least.
- Browser work is told to read pages as text instead of screenshots, and to prefer saved searches, exports and direct URLs over clicking through.
- A toast names the model each subagent landed on.

## effort-advisor

Looks at each prompt you send and asks, when it would help, whether to change the effort for that one prompt. The chat's own effort setting is left alone.

- A quick prompt while the chat is above low effort: asks to run it at low.
- A hard prompt (why, investigate, design, plan, review and the like) while the chat is below high effort: asks to run it at high.
- Not counted as quick: go-aheads ("yes", "sure", "do it"), which usually start the work Claude just offered; short requests to build, fix, add or change something; and reports that something broke ("didn't work", "still crashes").
- Not counted as hard: a short "why" (8 words or fewer), "plan" as a noun ("the staffing plan"), "analyst". Pasted text is left out of the word checks.
- The question has four answers: use it, keep the current level, always do this for prompts of that kind, or stop asking. "Keep" also stops the question for that kind for 10 minutes. "Always" and "stop asking" are remembered on that computer.
- `/effort-advisor` shows what it does on its own; `/effort-advisor reset` makes it ask again.
- The sorting is a simple word check, not a model call, so it costs nothing and will sometimes guess wrong.

## read-only-mode

Say "read only" (or "don't change anything") and Claude can look but not change anything until you say "go ahead", "you can change it" or "read only off".

- While it is on, file edits, `git commit`/`push`/`merge`, `gh pr`/`gh issue` changes, and Jira or Confluence writes are blocked. Reading and searching still work.
- A toast and the status line show when it turns on or off. It turns off when the chat ends or is cleared.
- Only your own messages switch it, not messages from other sessions or tools.

## token-lens

A pane beside the chat that shows, live, where the session's tokens go. In the desktop app it opens by itself in the side panel; `/tokens` opens it again.

- **Overview**: the context now, and the whole session split into fresh input, cache write, cache read and output, for the main chat and for subagents. A chart of the context size of each request and the new tokens each request added. The heaviest tools and the largest results.
- **Tools**: every tool with its calls and the estimated tokens of its results and inputs, and the 15 largest single results (each is re-read on every later request until a compact).
- **Subagents**: each subagent with its model, requests, tokens and heaviest tool; totals by model.
- **Prompts**: which of your prompts cost the most new tokens, and the recent ones.
- **Window**: what fills the context window now, finer than /context: messages split into tool results, tool calls, replies and reminders; tool calls still in the window; MCP tools by server; built-in tool schemas; skills; system prompt sections; memory files.
- Request totals are what the API reported, read from the session's transcript every few seconds. Tool result sizes are estimates (characters ÷ 4). The dollar figure is a list-price estimate, not your bill.

## Install

At the prompt of a Claude Code terminal session, one line per mod:

```
/plugin install fresh-chat-nudge --marketplace dakshal72-commits/claude-mods
```

```
/plugin install subagent-router --marketplace dakshal72-commits/claude-mods
```

```
/plugin install effort-advisor --marketplace dakshal72-commits/claude-mods
```

```
/plugin install read-only-mode --marketplace dakshal72-commits/claude-mods
```

```
/plugin install token-lens --marketplace dakshal72-commits/claude-mods
```

Answer `y` to add the marketplace, then choose the user scope so the mod loads in every chat.

From a shell instead:

```
claude plugin install fresh-chat-nudge --marketplace dakshal72-commits/claude-mods
claude plugin install subagent-router --marketplace dakshal72-commits/claude-mods
claude plugin install effort-advisor --marketplace dakshal72-commits/claude-mods
claude plugin install read-only-mode --marketplace dakshal72-commits/claude-mods
claude plugin install token-lens --marketplace dakshal72-commits/claude-mods
```
