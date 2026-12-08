/** Input tokens split the way the API reports them, plus output. */
export type TokenLensTotals = {
  /** Uncached input tokens. */
  fresh: number
  /** Input tokens written to the prompt cache. */
  cacheWrite: number
  /** Input tokens read from the prompt cache. */
  cacheRead: number
  /** Generated tokens (thinking included). */
  output: number
  /** API requests counted. */
  requests: number
}

export type TokenLensTool = {
  name: string
  calls: number
  /** Estimated tokens of the results (characters / 4, images ~1.6K). */
  resultTokens: number
  /** Estimated tokens of the call inputs the model wrote. */
  inputTokens: number
  /** Calls made inside subagents. */
  subCalls: number
}

export type TokenLensBig = {
  tool: string
  detail: string
  tokens: number
  /** 'main' or the subagent's description. */
  who: string
  at: number
}

export type TokenLensAgent = {
  id: string
  description: string
  type: string
  model: string
  totals: TokenLensTotals
  /** Largest single request's input (context) size. */
  peakContext: number
  isFinished: boolean
  startedAt: number
  toolCalls: number
  /** Heaviest tool by result tokens inside the agent. */
  topTool: string
}

export type TokenLensPoint = {
  /** Epoch ms. */
  t: number
  /** Context size of the request: fresh + cache write + cache read. */
  ctx: number
  cw: number
  out: number
}

export type TokenLensTurn = {
  t: number
  prompt: string
  requests: number
  output: number
  cacheWrite: number
  fresh: number
  cacheRead: number
  /** Context size at the turn's last request. */
  endContext: number
  /** Estimated tool result tokens in the turn. */
  toolResults: number
  subagents: number
}

export type TokenLensRow = { name: string; tokens: number }

export type TokenLensWindowTool = { name: string; callTokens: number; resultTokens: number }

export type TokenLensWindow = {
  used: number
  max: number
  percent: number
  model: string
  categories: TokenLensRow[]
  messages: TokenLensRow[]
  toolsInWindow: TokenLensWindowTool[]
  attachments: TokenLensRow[]
  mcpServers: TokenLensRow[]
  mcpTools: TokenLensRow[]
  systemTools: TokenLensRow[]
  skills: TokenLensRow[]
  promptSections: TokenLensRow[]
  memory: TokenLensRow[]
  agentsListed: TokenLensRow[]
}

export type TokenLensModel = { model: string; totals: TokenLensTotals }

export type TokenLensView = {
  updatedAt: number
  error?: string
  transcript: string
  main: TokenLensTotals
  sub: TokenLensTotals
  byModel: TokenLensModel[]
  tools: TokenLensTool[]
  biggest: TokenLensBig[]
  agents: TokenLensAgent[]
  growth: TokenLensPoint[]
  turns: TokenLensTurn[]
  compactions: number
  context?: { tokens: number; window: number; percent: number }
  costUsd?: number
  window?: TokenLensWindow
}

declare module 'claude-code' {
  interface PluginState {
    'token-lens': {
      view: Shaped<TokenLensView | null>
      tab: string
    }
  }
}
