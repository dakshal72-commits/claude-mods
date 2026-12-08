import { atom, read, update } from 'claude-code'
import type { ElementTable, EngineInterface, Register } from 'claude-code'

import type {
  TokenLensAgent,
  TokenLensBig,
  TokenLensPoint,
  TokenLensRow,
  TokenLensTool,
  TokenLensTotals,
  TokenLensTurn,
  TokenLensView,
  TokenLensWindow,
} from '../types'

// token-lens: a pane beside the chat that shows where this session's tokens go.
// It reads the session's own transcript (and its subagents' transcripts) every
// few seconds, adds up the usage the API reported on each request, and asks the
// engine for the /context breakdown of the live window.

const PANE = 'token-lens'
const TITLE = 'Tokens'
const TICK_MS = 3000
const WINDOW_MS = 20000
const CHUNK = 2 * 1024 * 1024
const IMAGE_TOKENS = 1600

const view = atom({ plugin: 'token-lens', key: 'view' } as const, null, { shape: 'view-1' })
const tab = atom({ plugin: 'token-lens', key: 'tab' } as const, 'overview')

const TABS = [
  ['overview', 'Overview'],
  ['tools', 'Tools'],
  ['agents', 'Subagents'],
  ['prompts', 'Prompts'],
  ['window', 'Window'],
] as const

// ---------------------------------------------------------------- parsing state
// Module variables start over on a reload; the transcript is then read again
// from the top, so nothing is lost.

type ToolUse = { name: string; detail: string; who: string }
type FileCursor = { offset: number }
type AgentAcc = TokenLensAgent & { byTool: Map<string, number>; metaDone: boolean }

type Acc = {
  path: string
  cursors: Map<string, FileCursor>
  seen: Set<string>
  toolUses: Map<string, ToolUse>
  main: TokenLensTotals
  sub: TokenLensTotals
  byModel: Map<string, TokenLensTotals>
  tools: Map<string, TokenLensTool>
  biggest: TokenLensBig[]
  agents: Map<string, AgentAcc>
  growth: TokenLensPoint[]
  turns: TokenLensTurn[]
  compactions: number
}

let acc: Acc = fresh('')
let isBusy = false
let isDirty = true
let isWindowDirty = true
let windowAt = 0
let lastWindow: TokenLensWindow | undefined

function fresh(path: string): Acc {
  return {
    path,
    cursors: new Map(),
    seen: new Set(),
    toolUses: new Map(),
    main: zero(),
    sub: zero(),
    byModel: new Map(),
    tools: new Map(),
    biggest: [],
    agents: new Map(),
    growth: [],
    turns: [],
    compactions: 0,
  }
}

function zero(): TokenLensTotals {
  return { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0 }
}

function addUsage(t: TokenLensTotals, u: Usage) {
  t.fresh += u.input_tokens ?? 0
  t.cacheWrite += u.cache_creation_input_tokens ?? 0
  t.cacheRead += u.cache_read_input_tokens ?? 0
  t.output += u.output_tokens ?? 0
  t.requests += 1
}

type Usage = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

type Block = {
  type?: string
  id?: string
  name?: string
  input?: unknown
  text?: string
  tool_use_id?: string
  content?: unknown
}

type Row = {
  type?: string
  subtype?: string
  isSidechain?: boolean
  isMeta?: boolean
  isCompactSummary?: boolean
  timestamp?: string
  requestId?: string
  message?: { id?: string; model?: string; usage?: Usage; content?: unknown }
}

function utf8Len(s: string): number {
  let n = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
  }
  return n
}

function estimate(c: unknown): number {
  if (typeof c === 'string') return Math.ceil(c.length / 4)
  if (Array.isArray(c)) {
    let n = 0
    for (const b of c as Block[]) {
      if (b?.type === 'text') n += Math.ceil((b.text ?? '').length / 4)
      else if (b?.type === 'image') n += IMAGE_TOKENS
      else n += Math.ceil(JSON.stringify(b ?? '').length / 4)
    }
    return n
  }
  if (c == null) return 0
  return Math.ceil(JSON.stringify(c).length / 4)
}

function oneLine(s: string, max = 70): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function detailOf(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const o = input as Record<string, unknown>
  const keys = ['description', 'command', 'file_path', 'path', 'pattern', 'url', 'query', 'skill', 'action', 'text', 'prompt']
  for (const k of keys) {
    const v = o[k]
    if (typeof v === 'string' && v.trim() !== '') {
      if (k === 'file_path' || k === 'path') return oneLine(v.split('/').slice(-2).join('/'))
      return oneLine(v)
    }
  }
  for (const v of Object.values(o)) if (typeof v === 'string' && v.trim() !== '') return oneLine(v)
  return ''
}

function shortTool(name: string): string {
  if (!name.startsWith('mcp__')) return name
  const [, server = '', ...rest] = name.split('__')
  const s = /^[0-9a-f]{8}-/.test(server) ? server.slice(0, 6) : server.replace(/^claude-/, '')
  return `${s}·${rest.join('__')}`
}

function promptText(c: unknown): string {
  let s = ''
  if (typeof c === 'string') s = c
  else if (Array.isArray(c)) s = (c as Block[]).filter(b => b?.type === 'text').map(b => b.text ?? '').join(' ')
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(s)
  if (cmd) return (cmd[1] ?? '').trim()
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
  if (/^\s*<(local-command|bash-|task-notification|side-sessions|ci-monitor)/.test(s)) return ''
  s = s.replace(/<[^>]+>/g, ' ')
  return oneLine(s, 80)
}

function noteBig(big: TokenLensBig) {
  const list = acc.biggest
  if (list.length >= 15 && big.tokens <= (list[list.length - 1]?.tokens ?? 0)) return
  list.push(big)
  list.sort((a, b) => b.tokens - a.tokens)
  if (list.length > 15) list.length = 15
}

function toolOf(name: string): TokenLensTool {
  let t = acc.tools.get(name)
  if (!t) {
    t = { name, calls: 0, resultTokens: 0, inputTokens: 0, subCalls: 0 }
    acc.tools.set(name, t)
  }
  return t
}

function agentOf(id: string): AgentAcc {
  let a = acc.agents.get(id)
  if (!a) {
    a = {
      id,
      description: id,
      type: '',
      model: '',
      totals: zero(),
      peakContext: 0,
      isFinished: false,
      startedAt: 0,
      toolCalls: 0,
      topTool: '',
      byTool: new Map(),
      metaDone: false,
    }
    acc.agents.set(id, a)
  }
  return a
}

function currentTurn(): TokenLensTurn | undefined {
  return acc.turns[acc.turns.length - 1]
}

function handleLine(line: string, who: string) {
  let d: Row
  try {
    d = JSON.parse(line) as Row
  } catch {
    return
  }
  const isMain = who === 'main'
  if (isMain && d.isSidechain) return
  const t = d.timestamp ? Date.parse(d.timestamp) || 0 : 0

  if (d.type === 'system' && d.subtype === 'compact_boundary' && isMain) {
    acc.compactions += 1
    return
  }

  const m = d.message
  if (!m) return

  if (d.type === 'assistant') {
    const id = m.id ?? d.requestId
    const u = m.usage
    if (u && id && m.model !== '<synthetic>' && !acc.seen.has(`${who}:${id}`)) {
      acc.seen.add(`${who}:${id}`)
      const ctx = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
      const model = m.model ?? '?'
      let byModel = acc.byModel.get(model)
      if (!byModel) acc.byModel.set(model, (byModel = zero()))
      addUsage(byModel, u)
      if (isMain) {
        addUsage(acc.main, u)
        acc.growth.push({ t, ctx, cw: u.cache_creation_input_tokens ?? 0, out: u.output_tokens ?? 0 })
        const turn = currentTurn()
        if (turn) {
          turn.requests += 1
          turn.output += u.output_tokens ?? 0
          turn.cacheWrite += u.cache_creation_input_tokens ?? 0
          turn.fresh += u.input_tokens ?? 0
          turn.cacheRead += u.cache_read_input_tokens ?? 0
          turn.endContext = ctx
        }
      } else {
        addUsage(acc.sub, u)
        const a = agentOf(who)
        addUsage(a.totals, u)
        if (!a.model) a.model = model
        if (!a.startedAt) a.startedAt = t
        a.peakContext = Math.max(a.peakContext, ctx)
      }
    }
    if (Array.isArray(m.content)) {
      for (const b of m.content as Block[]) {
        if (b?.type !== 'tool_use' || !b.id || !b.name) continue
        if (acc.toolUses.has(b.id)) continue
        acc.toolUses.set(b.id, { name: b.name, detail: detailOf(b.input), who })
        const tool = toolOf(b.name)
        tool.calls += 1
        tool.inputTokens += estimate(b.input)
        if (isMain) {
          if (b.name === 'Agent' || b.name === 'Task') {
            const turn = currentTurn()
            if (turn) turn.subagents += 1
          }
        } else {
          tool.subCalls += 1
          agentOf(who).toolCalls += 1
        }
      }
    }
    return
  }

  if (d.type === 'user') {
    const c = m.content
    if (Array.isArray(c) && (c as Block[]).some(b => b?.type === 'tool_result')) {
      for (const b of c as Block[]) {
        if (b?.type !== 'tool_result' || !b.tool_use_id) continue
        const key = `r:${b.tool_use_id}`
        if (acc.seen.has(key)) continue
        acc.seen.add(key)
        const use = acc.toolUses.get(b.tool_use_id)
        const name = use?.name ?? '?'
        const tokens = estimate(b.content)
        toolOf(name).resultTokens += tokens
        if (isMain) {
          const turn = currentTurn()
          if (turn) turn.toolResults += tokens
        } else {
          const a = agentOf(who)
          a.byTool.set(name, (a.byTool.get(name) ?? 0) + tokens)
        }
        const whoLabel = isMain ? 'main' : agentOf(who).description
        noteBig({ tool: name, detail: use?.detail ?? '', tokens, who: whoLabel, at: t })
      }
      return
    }
    if (isMain && !d.isMeta && !d.isCompactSummary) {
      const prompt = promptText(c)
      if (prompt) {
        acc.turns.push({
          t,
          prompt,
          requests: 0,
          output: 0,
          cacheWrite: 0,
          fresh: 0,
          cacheRead: 0,
          endContext: 0,
          toolResults: 0,
          subagents: 0,
        })
      }
    }
  }
}

// ---------------------------------------------------------------- reading files

async function readNew($: EngineInterface, path: string, who: string): Promise<boolean> {
  let cur = acc.cursors.get(path)
  if (!cur) acc.cursors.set(path, (cur = { offset: 0 }))
  const { size } = await $.fs.stat(path)
  if (size < cur.offset) cur.offset = 0
  let didRead = false
  for (let guard = 0; cur.offset < size && guard < 64; guard++) {
    const length = Math.min(CHUNK, size - cur.offset)
    const text = await $.fs.read(path, { offset: cur.offset, length })
    const nl = text.lastIndexOf('\n')
    if (nl < 0) {
      if (length === CHUNK) {
        cur.offset += length // one line over the chunk: skip it
        continue
      }
      break // a line still being written
    }
    const body = text.slice(0, nl + 1)
    for (const line of body.split('\n')) if (line) handleLine(line, who)
    cur.offset += utf8Len(body)
    didRead = true
  }
  return didRead
}

async function readAgents($: EngineInterface): Promise<boolean> {
  const dir = `${acc.path.replace(/\.jsonl$/, '')}/subagents`
  if (!(await $.fs.exists(dir))) return false
  let changed = false
  const entries = await $.fs.list(dir)
  for (const ent of entries) {
    const m = /^agent-(.+)\.jsonl$/.exec(ent.name)
    if (!m) continue
    const id = m[1] ?? ''
    const a = agentOf(id)
    if (!a.metaDone) {
      try {
        const meta = JSON.parse(await $.fs.read(`${dir}/agent-${id}.meta.json`)) as {
          description?: string
          agentType?: string
          finished?: boolean
        }
        if (meta.description) a.description = oneLine(meta.description, 60)
        if (meta.agentType) a.type = meta.agentType
        if (meta.finished) {
          a.isFinished = true
          a.metaDone = true
        }
        changed = true
      } catch {
        // no meta yet
      }
    }
    const cur = acc.cursors.get(`${dir}/${ent.name}`)
    if (cur && cur.offset === ent.size) continue
    if (await readNew($, `${dir}/${ent.name}`, id)) changed = true
  }
  return changed
}

// ---------------------------------------------------------------- the live window

async function windowOf($: EngineInterface): Promise<TokenLensWindow | undefined> {
  const usage = await $.session.usage({ breakdown: 'summary' })
  const b = usage.context.breakdown
  if (!b) return undefined
  const rows = (list: readonly { name: string; tokens: number }[] | undefined, n: number): TokenLensRow[] =>
    [...(list ?? [])].sort((x, y) => y.tokens - x.tokens).slice(0, n).map(r => ({ name: r.name, tokens: r.tokens }))
  const servers = new Map<string, number>()
  for (const t of b.mcpTools) if (t.isLoaded) servers.set(t.serverName, (servers.get(t.serverName) ?? 0) + t.tokens)
  const mb = b.messageBreakdown
  return {
    used: b.totalTokens,
    max: b.rawMaxTokens,
    percent: b.percentage,
    model: b.modelLabel ?? b.model,
    categories: b.categories
      .filter(c => c.kind !== 'free')
      .map(c => ({ name: c.kind === 'deferred' ? `${c.name} (not loaded)` : c.name, tokens: c.tokens })),
    messages: mb
      ? [
          { name: 'Tool results', tokens: mb.toolResultTokens },
          { name: 'Tool calls', tokens: mb.toolCallTokens },
          { name: "Claude's replies", tokens: mb.assistantMessageTokens },
          { name: 'Your messages', tokens: mb.userMessageTokens },
          { name: 'Attachments & reminders', tokens: mb.attachmentTokens },
          { name: 'Context moved from system prompt', tokens: mb.redirectedContextTokens },
          { name: 'Other', tokens: mb.unattributedTokens },
        ].filter(r => r.tokens > 0)
      : [],
    toolsInWindow: (mb?.toolCallsByType ?? [])
      .slice(0, 12)
      .map(t => ({ name: t.name, callTokens: t.callTokens, resultTokens: t.resultTokens })),
    attachments: rows(mb?.attachmentsByType, 8),
    mcpServers: [...servers].map(([name, tokens]) => ({ name, tokens })).sort((x, y) => y.tokens - x.tokens),
    mcpTools: rows(b.mcpTools.filter(t => t.isLoaded), 8),
    systemTools: rows(b.systemTools, 8),
    skills: rows(b.skills?.skillFrontmatter, 8),
    promptSections: rows(b.systemPromptSections, 8),
    memory: rows(
      b.memoryFiles.map(f => ({ name: f.path.split('/').slice(-2).join('/'), tokens: f.tokens })),
      8,
    ),
    agentsListed: rows(
      b.agents.map(a => ({ name: a.agentType, tokens: a.tokens })),
      6,
    ),
  }
}

// ---------------------------------------------------------------- building the view

function downsample(points: TokenLensPoint[], max: number): TokenLensPoint[] {
  if (points.length <= max) return points
  const out: TokenLensPoint[] = []
  const step = points.length / max
  for (let i = 0; i < max; i++) {
    const slice = points.slice(Math.floor(i * step), Math.floor((i + 1) * step))
    let best = slice[0]
    if (!best) continue
    let cw = 0
    let o = 0
    for (const p of slice) {
      if (p.ctx > best.ctx) best = p
      cw += p.cw
      o += p.out
    }
    out.push({ t: best.t, ctx: best.ctx, cw, out: o })
  }
  return out
}

function buildView(now: number, ctx: TokenLensView['context'], costUsd: number | undefined): TokenLensView {
  const agents: TokenLensAgent[] = [...acc.agents.values()]
    .filter(a => a.totals.requests > 0 || a.metaDone)
    .sort((x, y) => y.startedAt - x.startedAt)
    .slice(0, 40)
    .map(({ byTool, metaDone: _m, ...a }) => {
      const top = [...byTool].sort((x, y) => y[1] - x[1])[0]
      return { ...a, topTool: top ? `${shortTool(top[0])} ~${fmt(top[1])}` : '' }
    })
  return {
    updatedAt: now,
    transcript: acc.path.split('/').pop() ?? '',
    main: { ...acc.main },
    sub: { ...acc.sub },
    byModel: [...acc.byModel].map(([model, totals]) => ({ model, totals: { ...totals } })),
    tools: [...acc.tools.values()]
      .sort((x, y) => y.resultTokens + y.inputTokens - (x.resultTokens + x.inputTokens))
      .slice(0, 30)
      .map(t => ({ ...t })),
    biggest: acc.biggest.map(b => ({ ...b })),
    agents,
    growth: downsample(acc.growth, 200),
    turns: acc.turns.slice(-40).map(t => ({ ...t })),
    compactions: acc.compactions,
    context: ctx,
    costUsd,
    window: lastWindow,
  }
}

async function refresh($: EngineInterface, isForced: boolean) {
  if (isBusy) return
  isBusy = true
  try {
    const { transcriptPath } = await $.session.info()
    if (!transcriptPath) {
      await update($, view, () => ({ ...buildView(0, undefined, undefined), error: 'This session has no transcript file to read.' }))
      return
    }
    if (transcriptPath !== acc.path) {
      acc = fresh(transcriptPath)
      lastWindow = undefined
      isDirty = true
      isWindowDirty = true
    }
    if (await $.fs.exists(transcriptPath)) {
      if (await readNew($, transcriptPath, 'main')) isDirty = true
    }
    if (await readAgents($)) isDirty = true
    if (isDirty) isWindowDirty = true

    const now = await $.clock.now()
    let didWindow = false
    if ((isForced || isWindowDirty) && (isForced || now - windowAt >= WINDOW_MS || !lastWindow)) {
      try {
        lastWindow = await windowOf($)
      } catch {
        // keep the last breakdown
      }
      windowAt = now
      isWindowDirty = false
      didWindow = true
    }
    if (!isDirty && !didWindow && !isForced) return
    isDirty = false

    const usage = await $.session.usage()
    const c = usage.context
    const ctx = c.tokens !== undefined ? { tokens: c.tokens, window: c.window, percent: c.percent ?? 0 } : undefined
    const next = buildView(now, ctx, usage.cost?.usd)
    await update($, view, () => next)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await update($, view, old => (old ? { ...old, error: message } : null)).catch(() => undefined)
  } finally {
    isBusy = false
  }
}

function startTicking($: EngineInterface) {
  void refresh($, true)
  $.clock.every(TICK_MS, () => {
    void refresh($, false)
  })
}

async function openPane($: EngineInterface) {
  await $.ui.open({ id: PANE, title: TITLE })
}

// ---------------------------------------------------------------- drawing helpers

function fmt(n: number): string {
  const a = Math.abs(n)
  if (a < 1000) return String(Math.round(n))
  if (a < 10_000) return `${(n / 1000).toFixed(1)}K`
  if (a < 1_000_000) return `${Math.round(n / 1000)}K`
  if (a < 10_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  return `${(n / 1_000_000).toFixed(1)}M`
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length)
}

function lpad(s: string, n: number): string {
  return s.length >= n ? s : ' '.repeat(n - s.length) + s
}

function clock(t: number): string {
  if (!t) return ''
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function inputOf(t: TokenLensTotals): number {
  return t.fresh + t.cacheWrite + t.cacheRead
}

function shortModel(m: string): string {
  return m.replace(/^claude-/, '').replace(/-\d{8}$/, '')
}

const SPARK = '▁▂▃▄▅▆▇█'

function sparkline(values: number[], width: number): string {
  if (values.length === 0) return ''
  const pts: number[] = []
  const step = values.length / Math.max(1, Math.min(width, values.length))
  for (let i = 0; i < Math.min(width, values.length); i++) {
    const slice = values.slice(Math.floor(i * step), Math.floor((i + 1) * step))
    pts.push(Math.max(...slice))
  }
  const max = Math.max(...pts, 1)
  return pts.map(v => SPARK[Math.min(7, Math.floor((v / max) * 7.999))]).join('')
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function growthSvg(points: TokenLensPoint[], windowSize: number | undefined): string {
  const W = 560
  const H = 190
  const L = 44
  const R = 8
  const top = 18
  const ctxH = 110
  const barTop = top + ctxH + 22
  const barH = 30
  const n = points.length
  const ctxMax = Math.max(...points.map(p => p.ctx), 1)
  const yMax = Math.max(ctxMax * 1.08, 1000)
  const newMax = Math.max(...points.map(p => p.cw + p.out), 1)
  const x = (i: number) => L + (n <= 1 ? 0 : (i / (n - 1)) * (W - L - R))
  const y = (v: number) => top + ctxH - (v / yMax) * ctxH
  const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.ctx).toFixed(1)}`).join(' ')
  const area = `${line} L${x(n - 1).toFixed(1)},${top + ctxH} L${x(0).toFixed(1)},${top + ctxH} Z`
  const bw = Math.max(1, (W - L - R) / Math.max(n, 1) - 0.5)
  const bars = points
    .map((p, i) => {
      const h = ((p.cw + p.out) / newMax) * barH
      return `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${(barTop + barH - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="#E0873A"/>`
    })
    .join('')
  const grid = [0.5, 1]
    .map(f => {
      const v = yMax * f
      return `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#8888" stroke-dasharray="2 3"/><text x="${L - 4}" y="${(y(v) + 3).toFixed(1)}" text-anchor="end">${fmt(v)}</text>`
    })
    .join('')
  const winLine =
    windowSize && windowSize <= yMax
      ? `<line x1="${L}" x2="${W - R}" y1="${y(windowSize)}" y2="${y(windowSize)}" stroke="#D9534F"/>`
      : ''
  const t0 = clock(points[0]?.t ?? 0)
  const t1 = clock(points[n - 1]?.t ?? 0)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system,Segoe UI,sans-serif" font-size="10" fill="#888">
<text x="${L}" y="11" fill="#4A8FE7" font-weight="600">Context size per request</text>
<text x="${W - R}" y="11" text-anchor="end">now ${fmt(points[n - 1]?.ctx ?? 0)} · peak ${fmt(ctxMax)}</text>
${grid}${winLine}
<path d="${area}" fill="#4A8FE7" fill-opacity="0.18"/>
<path d="${line}" fill="none" stroke="#4A8FE7" stroke-width="1.6"/>
<text x="${L}" y="${barTop - 6}" fill="#E0873A" font-weight="600">New tokens per request (cache write + output)</text>
<text x="${W - R}" y="${barTop - 6}" text-anchor="end">max ${fmt(newMax)}</text>
${bars}
<text x="${L}" y="${H - 2}">${esc(t0)}</text><text x="${W - R}" y="${H - 2}" text-anchor="end">${esc(t1)}</text>
</svg>`
}

type Els = ElementTable

// A label on the left, figures on the right, one line.
function line(E: Els, key: string, label: string, right: string, isDim = false) {
  const { Box, Text } = E
  return (
    <Box key={key} flexDirection="row" justifyContent="space-between" gap={1}>
      <Box flexShrink={1} flexGrow={1}>
        <Text wrap="truncate-end" dimColor={isDim}>
          {label}
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Text tabular dimColor={isDim}>
          {right}
        </Text>
      </Box>
    </Box>
  )
}

function heading(E: Els, key: string, text: string, note?: string) {
  const { Box, Text } = E
  return (
    <Box key={key} flexDirection="column" marginTop={1}>
      <Text bold>{text}</Text>
      {note ? <Text dimColor>{note}</Text> : null}
    </Box>
  )
}

function bars(E: Els, key: string, rows: TokenLensRow[], total: number, n = 8) {
  const { Box } = E
  const max = Math.max(total, ...rows.map(r => r.tokens), 1)
  return (
    <Box key={key} flexDirection="column">
      {rows.slice(0, n).map((r, i) => barRow(E, `${key}-${i}`, r.name, r.tokens, max))}
    </Box>
  )
}

function barRow(E: Els, key: string, label: string, tokens: number, max: number) {
  const { Box, Text } = E
  const width = 14
  const filled = Math.max(tokens > 0 ? 1 : 0, Math.round((tokens / max) * width))
  return (
    <Box key={key} flexDirection="row" gap={1}>
      <Box flexShrink={0}>
        <Text color="claude">{'█'.repeat(filled)}</Text>
        <Text dimColor>{'░'.repeat(Math.max(0, width - filled))}</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text wrap="truncate-end">{label}</Text>
      </Box>
      <Box flexShrink={0}>
        <Text tabular>{fmt(tokens)}</Text>
      </Box>
    </Box>
  )
}

function totalsTable(E: Els, v: TokenLensView) {
  const { Box, Text } = E
  const all: TokenLensTotals = {
    fresh: v.main.fresh + v.sub.fresh,
    cacheWrite: v.main.cacheWrite + v.sub.cacheWrite,
    cacheRead: v.main.cacheRead + v.sub.cacheRead,
    output: v.main.output + v.sub.output,
    requests: v.main.requests + v.sub.requests,
  }
  const rows: [string, (t: TokenLensTotals) => number][] = [
    ['Fresh input', t => t.fresh],
    ['Cache write', t => t.cacheWrite],
    ['Cache read', t => t.cacheRead],
    ['Output', t => t.output],
    ['Requests', t => t.requests],
  ]
  const w = 8
  return (
    <Box key="totals" flexDirection="column" overflowX="scroll">
      <Text mono dimColor>
        {pad('', 12) + lpad('Main', w) + lpad('Subagents', w + 2) + lpad('All', w)}
      </Text>
      {rows.map(([label, f]) => (
        <Text key={label} mono>
          {pad(label, 12) + lpad(fmt(f(v.main)), w) + lpad(fmt(f(v.sub)), w + 2) + lpad(fmt(f(all)), w)}
        </Text>
      ))}
    </Box>
  )
}

function growthChart(E: Els, surface: string, v: TokenLensView, columns: number) {
  const { Box, Text } = E
  if (v.growth.length < 2) return <Text key="growth" dimColor>Not enough requests yet for a chart.</Text>
  if (surface === 'desktop' && 'Svg' in E) {
    const Svg = (E as ElementTable<'desktop'>).Svg
    return (
      <Box key="growth" flexDirection="column">
        <Svg
          source={growthSvg(v.growth, v.context?.window)}
          alt={`Context grew from ${fmt(v.growth[0]?.ctx ?? 0)} to ${fmt(v.growth[v.growth.length - 1]?.ctx ?? 0)} tokens over ${v.main.requests} requests.`}
        />
      </Box>
    )
  }
  const width = Math.max(10, Math.min(80, columns - 2))
  return (
    <Box key="growth" flexDirection="column">
      <Text dimColor>Context size per request</Text>
      <Text color="suggestion">{sparkline(v.growth.map(p => p.ctx), width)}</Text>
      <Text dimColor>New tokens per request (cache write + output)</Text>
      <Text color="warning">{sparkline(v.growth.map(p => p.cw + p.out), width)}</Text>
    </Box>
  )
}

function turnWeight(t: TokenLensTurn): number {
  return t.fresh + t.cacheWrite + t.output
}

function turnRow(E: Els, key: string, t: TokenLensTurn) {
  const { Box, Text } = E
  return (
    <Box key={key} flexDirection="column" marginTop={1}>
      {line(E, `${key}-p`, `${clock(t.t)}  ${t.prompt}`, `${fmt(turnWeight(t))} new`)}
      <Text dimColor wrap="truncate-end">
        {`   ${t.requests} req · out ${fmt(t.output)} · cache write ${fmt(t.cacheWrite)} · read ${fmt(t.cacheRead)} · tool results ~${fmt(t.toolResults)}${t.subagents ? ` · ${t.subagents} subagent${t.subagents > 1 ? 's' : ''}` : ''} · ends at ${fmt(t.endContext)}`}
      </Text>
    </Box>
  )
}

// ---------------------------------------------------------------- tabs

function overviewTab(E: Els, surface: string, v: TokenLensView, columns: number) {
  const { Box, Text, Progress } = E
  const subIn = inputOf(v.sub)
  const allIn = inputOf(v.main) + subIn
  const readShare = allIn ? Math.round(((v.main.cacheRead + v.sub.cacheRead) / allIn) * 100) : 0
  const tools = [...v.tools].sort((a, b) => b.resultTokens - a.resultTokens).slice(0, 5)
  const running = v.agents.filter(a => !a.isFinished).length
  return (
    <Box flexDirection="column">
      {v.context ? (
        <Progress
          label="Context now"
          value={v.context.tokens}
          max={v.context.window}
          valueText={`${fmt(v.context.tokens)} / ${fmt(v.context.window)} (${v.context.percent}%)`}
        />
      ) : (
        <Text dimColor>Context: no response yet.</Text>
      )}
      {heading(E, 'h-totals', 'Session so far', `${readShare}% of input came from the cache${v.compactions ? ` · compacted ${v.compactions}×` : ''}`)}
      {totalsTable(E, v)}
      {v.costUsd !== undefined ? (
        <Text dimColor>{`≈ $${v.costUsd.toFixed(2)} at list price (an estimate, not your bill or plan usage)`}</Text>
      ) : null}
      {heading(E, 'h-growth', 'Growth')}
      {growthChart(E, surface, v, columns)}
      {heading(E, 'h-tools', 'Heaviest tools', 'estimated tokens of their results, whole session')}
      {tools.length ? (
        bars(
          E,
          'ov-tools',
          tools.map(t => ({ name: `${shortTool(t.name)} ×${t.calls}`, tokens: t.resultTokens })),
          0,
        )
      ) : (
        <Text dimColor>No tool calls yet.</Text>
      )}
      {heading(E, 'h-big', 'Largest results')}
      {v.biggest.slice(0, 3).map((b, i) =>
        line(E, `ov-big-${i}`, `${shortTool(b.tool)}  ${b.detail}${b.who !== 'main' ? `  [${b.who}]` : ''}`, `~${fmt(b.tokens)}`),
      )}
      {heading(E, 'h-agents', 'Subagents')}
      <Text>
        {v.agents.length
          ? `${v.agents.length} run${v.agents.length > 1 ? 's' : ''}${running ? ` (${running} running)` : ''} · ${fmt(subIn)} input · ${fmt(v.sub.output)} output`
          : 'None this session.'}
      </Text>
      {v.byModel.length > 1 || v.agents.length
        ? v.byModel.map(m =>
            line(E, `ov-m-${m.model}`, shortModel(m.model), `${m.totals.requests} req · in ${fmt(inputOf(m.totals))} · out ${fmt(m.totals.output)}`, true),
          )
        : null}
    </Box>
  )
}

function toolsTab(E: Els, v: TokenLensView) {
  const { Box, Text } = E
  return (
    <Box flexDirection="column">
      {heading(E, 'h-t', 'By tool, whole session', 'calls (in subagents) · result tokens · input tokens the model wrote; estimates')}
      {v.tools.length === 0 ? <Text dimColor>No tool calls yet.</Text> : null}
      {v.tools.map(t =>
        line(
          E,
          `t-${t.name}`,
          `${shortTool(t.name)}  ×${t.calls}${t.subCalls ? ` (${t.subCalls})` : ''}`,
          `~${fmt(t.resultTokens)} · in ~${fmt(t.inputTokens)}`,
        ),
      )}
      {heading(E, 'h-b', 'Largest single results', 'each one is re-read on every later request until a compact')}
      {v.biggest.map((b, i) => (
        <Box key={`b-${i}`} flexDirection="column">
          {line(E, `b-${i}-l`, `${shortTool(b.tool)}  ${b.detail}`, `~${fmt(b.tokens)}`)}
          <Text dimColor>{`   ${clock(b.at)} · ${b.who}`}</Text>
        </Box>
      ))}
    </Box>
  )
}

function agentsTab(E: Els, v: TokenLensView) {
  const { Box, Text } = E
  return (
    <Box flexDirection="column">
      {heading(E, 'h-a', 'Subagents', 'newest first · input = fresh + cache write + cache read')}
      {v.agents.length === 0 ? <Text dimColor>No subagents this session.</Text> : null}
      {v.agents.map(a => (
        <Box key={`a-${a.id}`} flexDirection="column" marginTop={1}>
          {line(E, `a-${a.id}-h`, `${a.isFinished ? '✓' : '…'} ${a.description}`, fmt(inputOf(a.totals) + a.totals.output))}
          <Text dimColor wrap="truncate-end">
            {`   ${shortModel(a.model || '?')} · ${a.type || 'agent'} · ${a.totals.requests} req · ${a.toolCalls} tool calls · ${clock(a.startedAt)}`}
          </Text>
          <Text dimColor wrap="truncate-end">
            {`   fresh ${fmt(a.totals.fresh)} · write ${fmt(a.totals.cacheWrite)} · read ${fmt(a.totals.cacheRead)} · out ${fmt(a.totals.output)} · peak ctx ${fmt(a.peakContext)}`}
          </Text>
          {a.topTool ? <Text dimColor wrap="truncate-end">{`   heaviest tool: ${a.topTool}`}</Text> : null}
        </Box>
      ))}
      {heading(E, 'h-m', 'By model', 'main chat and subagents together')}
      {v.byModel.map(m => (
        <Box key={`m-${m.model}`} flexDirection="column">
          {line(E, `m-${m.model}-h`, shortModel(m.model), `${m.totals.requests} req`)}
          <Text dimColor>{`   fresh ${fmt(m.totals.fresh)} · write ${fmt(m.totals.cacheWrite)} · read ${fmt(m.totals.cacheRead)} · out ${fmt(m.totals.output)}`}</Text>
        </Box>
      ))}
    </Box>
  )
}

function promptsTab(E: Els, v: TokenLensView) {
  const { Box, Text } = E
  const heavy = [...v.turns].sort((a, b) => turnWeight(b) - turnWeight(a)).slice(0, 6)
  const recent = [...v.turns].reverse().slice(0, 10)
  return (
    <Box flexDirection="column">
      {heading(E, 'h-ph', 'Heaviest prompts', 'new tokens = fresh input + cache write + output, main chat only')}
      {heavy.length === 0 ? <Text dimColor>No prompts yet.</Text> : null}
      {heavy.map((t, i) => turnRow(E, `ph-${i}`, t))}
      {heading(E, 'h-pr', 'Recent prompts')}
      {recent.map((t, i) => turnRow(E, `pr-${i}`, t))}
    </Box>
  )
}

function windowTab(E: Els, v: TokenLensView) {
  const { Box, Text } = E
  const w = v.window
  if (!w) return <Text dimColor>Measuring the window…</Text>
  const section = (key: string, title: string, rows: TokenLensRow[], note?: string) =>
    rows.length ? (
      <Box key={key} flexDirection="column">
        {heading(E, `${key}-h`, title, note)}
        {bars(E, key, rows, 0)}
      </Box>
    ) : null
  return (
    <Box flexDirection="column">
      <Text dimColor>{`${fmt(w.used)} of ${fmt(w.max)} (${w.percent}%) · ${w.model} · local estimate, like /context`}</Text>
      {section('w-cat', 'What fills the window', w.categories)}
      {section('w-msg', 'Messages, split', w.messages)}
      {w.toolsInWindow.length ? (
        <Box key="w-tools" flexDirection="column">
          {heading(E, 'w-tools-h', 'Tool calls still in the window', 'results + calls')}
          {bars(
            E,
            'w-tools-b',
            w.toolsInWindow.map(t => ({ name: shortTool(t.name), tokens: t.resultTokens + t.callTokens })),
            0,
            12,
          )}
        </Box>
      ) : null}
      {section('w-att', 'Attachments & reminders', w.attachments)}
      {section('w-mcp', 'MCP tools by server', w.mcpServers.map(r => ({ name: r.name, tokens: r.tokens })), 'loaded schemas; turn off a connector a chat does not need')}
      {section('w-mcpt', 'Largest MCP tool schemas', w.mcpTools.map(r => ({ name: shortTool(r.name), tokens: r.tokens })))}
      {section('w-sys', 'Largest built-in tool schemas', w.systemTools)}
      {section('w-sk', 'Skill listings', w.skills)}
      {section('w-sp', 'System prompt sections', w.promptSections)}
      {section('w-mem', 'Memory files', w.memory)}
      {section('w-ag', 'Agent types listed', w.agentsListed)}
    </Box>
  )
}

// ---------------------------------------------------------------- the mod

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    await $.command.register({ name: 'tokens', description: 'Open the token breakdown pane (token-lens)' })
    const surfaces = await $.session.surfaces()
    if (surfaces.includes('desktop')) await openPane($)
    startTicking($)
    return r
  })

  on('command.run', { command: 'tokens' }, async $ => {
    await openPane($)
    void refresh($, true)
    return { text: 'Token breakdown pane opened.' }
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    void refresh($, true)
    return r
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const E = $.ui.resolve(e) as Els
    const { Box, Text, Button } = E
    const v = await read($, view)
    const current = await read($, tab)
    const columns = e.props.bodyColumns
    if (!v) return <Text dimColor>Reading this session's transcript…</Text>
    const body =
      current === 'tools'
        ? toolsTab(E, v)
        : current === 'agents'
          ? agentsTab(E, v)
          : current === 'prompts'
            ? promptsTab(E, v)
            : current === 'window'
              ? windowTab(E, v)
              : overviewTab(E, e.surface, v, columns)
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          {TABS.map(([id, label]) => (
            <Button
              key={`tab-${id}`}
              label={label}
              variant={current === id ? 'primary' : 'secondary'}
              onPress={() => update($, tab, () => id)}
            />
          ))}
          <Button key="tab-refresh" label="↻" plain onPress={() => refresh($, true)} />
        </Box>
        {v.error ? <Text color="error">{v.error}</Text> : null}
        {body}
        <Text dimColor>{`Updated ${clock(v.updatedAt)} · tool tokens are estimates (characters ÷ 4); request totals are what the API reported`}</Text>
      </Box>
    )
  })
}
