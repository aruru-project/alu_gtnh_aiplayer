import { spawn } from 'node:child_process'
import { EventEmitter, on } from 'node:events'
import { existsSync } from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { isRecord } from '../util.ts'
import { classifySubscriptionError, LlmError } from './errors.ts'
import type { GenerateRequest, ImageAttachment, RemoteModel, Usage } from './types.ts'

interface TurnOptions {
  cwd: string
  model: string
  effort?: string
  fastMode?: boolean
  id?: string
  lifetime: NonNullable<GenerateRequest['sessionLifetime']>
  signal: AbortSignal
  prompt: string
  images: ImageAttachment[]
  schema: Record<string, unknown>
  env: NodeJS.ProcessEnv
}

const servers = new Map<string, CodexServer>()

export function codexCommand(env: NodeJS.ProcessEnv, cwd = process.cwd()): [string, ...string[]] {
  if (process.platform !== 'win32') return ['codex']
  const pathKey = Object.keys(env).sort().find(key => key.toUpperCase() === 'PATH')
  for (const entry of (pathKey ? env[pathKey] ?? '' : '').split(delimiter).filter(Boolean)) {
    const dir = resolve(cwd, entry.replace(/^"(.*)"$/, '$1'))
    const exe = join(dir, 'codex.exe')
    if (existsSync(exe)) return [exe]
    if (!existsSync(join(dir, 'codex.cmd'))) continue
    const modules = basename(dir).toLowerCase() === '.bin' ? dirname(dir) : join(dir, 'node_modules')
    const script = join(modules, '@openai', 'codex', 'bin', 'codex.js')
    if (existsSync(script)) return [process.execPath, script]
  }
  return ['codex']
}

export function codexRpcError(error: unknown) {
  const message = isRecord(error) && typeof error.message === 'string' ? error.message : 'Codex app-server RPC failed'
  const info = isRecord(error) ? error.codexErrorInfo : undefined
  switch (info) {
    case 'contextWindowExceeded': return new LlmError('context_length', message)
    case 'sessionBudgetExceeded':
    case 'usageLimitExceeded':
    case 'apiKeySpendLimitExceeded':
    case 'projectSpendLimitExceeded':
    case 'organizationSpendLimitExceeded': return new LlmError('rate_limit', message, { retryable: false })
    case 'rateLimitExceeded': return new LlmError('rate_limit', message)
    case 'serverOverloaded': return new LlmError('overloaded', message)
    case 'internalServerError': return new LlmError('server', message)
    case 'unauthorized': return new LlmError('auth', message)
  }
  if (isRecord(info)) {
    for (const key of ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts']) {
      const failure = info[key]
      if (!isRecord(failure)) continue
      if (typeof failure.httpStatusCode === 'number') return classifySubscriptionError(message, failure.httpStatusCode)
      return new LlmError('network', message)
    }
  }
  return classifySubscriptionError(message)
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

class CodexServer {
  readonly child
  readonly ready: Promise<Record<string, unknown>>
  readonly lifetime = new AbortController()
  private readonly stop: (cause: Error) => void
  private readonly notifications = new EventEmitter()
  private readonly pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
  private readonly idle = new Map<string, NodeJS.Timeout>()
  private nextId = 0
  refs = 0

  constructor(cwd: string, env: NodeJS.ProcessEnv) {
    const [executable, ...prefix] = codexCommand(env, cwd)
    this.child = spawn(executable, [...prefix, 'app-server', '--stdio', '--disable', 'shell_tool', '--disable', 'unified_exec',
      '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks', '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
      '-c', 'web_search="disabled"', '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"'],
    { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.stop = (cause: Error) => {
      if (this.lifetime.signal.aborted) return
      const unavailable = 'code' in cause && (cause.code === 'ENOENT' || cause.code === 'EACCES')
      const error = cause instanceof LlmError ? cause : new LlmError(unavailable ? 'bad_request' : 'server', cause.message, { cause })
      this.lifetime.abort(error)
      for (const request of this.pending.values()) request.reject(error)
      this.pending.clear()
      for (const timer of this.idle.values()) clearTimeout(timer)
      this.idle.clear()
      if (servers.get(cwd) === this) servers.delete(cwd)
      this.child.kill()
    }
    this.child.on('error', this.stop)
    this.child.stdin.on('error', this.stop)
    this.child.stderr.resume()
    this.child.once('exit', (code, signal) => this.stop(new Error(`Codex app-server 已退出 (${code ?? signal})`)))
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', line => {
      try {
        const frame: unknown = JSON.parse(line)
        if (!isRecord(frame)) throw new Error('Codex RPC 帧格式错误')
        if ('id' in frame && typeof frame.method === 'string') {
          this.send({ id: frame.id, error: { code: -32601, message: 'Game agent only accepts a structured model reply' } })
        } else if (typeof frame.id === 'number') {
          const request = this.pending.get(frame.id)
          if (frame.error) request?.reject(codexRpcError(frame.error))
          else request?.resolve(frame.result)
        } else if (isRecord(frame.params) && typeof frame.params.threadId === 'string' &&
          ['item/completed', 'thread/tokenUsage/updated', 'turn/completed'].includes(String(frame.method))) {
          this.notifications.emit(frame.params.threadId, frame.method, frame.params)
        }
      } catch (error) {
        this.stop(error instanceof Error ? error : new Error(String(error)))
      }
    })
    lines.once('close', () => this.stop(new Error('Codex app-server 输出流已关闭')))
    this.ready = this.initialize(cwd).catch(error => {
      this.stop(error)
      throw this.lifetime.signal.reason
    })
  }

  private send(frame: object) {
    this.lifetime.signal.throwIfAborted()
    this.child.stdin.write(JSON.stringify(frame) + '\n')
  }

  private async request(method: string, params: object, owner?: AbortController) {
    const id = ++this.nextId
    const result = Promise.withResolvers<unknown>()
    this.pending.set(id, result)
    try {
      this.send({ id, method, params })
      return await untilAborted(result.promise, AbortSignal.timeout(30_000))
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        // Only the caller exceeded its RPC deadline. Peers can retry the transport loss.
        const timeout = new LlmError('timeout', `Codex RPC ${method} 超时`, { cause: error })
        owner?.abort(timeout)
        this.stop(new LlmError('server', `Codex app-server 因 ${method} 超时而关闭`, { cause: timeout }))
        throw timeout
      }
      throw error
    } finally {
      this.pending.delete(id)
    }
  }

  private async initialize(cwd: string) {
    await this.request('initialize', { clientInfo: { name: 'aiplayer', version: '1' }, capabilities: { experimentalApi: true } })
    this.send({ method: 'initialized' })
    const account = await this.request('account/read', {})
    if (!isRecord(account) || !isRecord(account.account) || account.account.type !== 'chatgpt') {
      throw new LlmError('auth', '请用运行 brain 的账号执行 codex login 并选择 ChatGPT 登录')
    }
    // app-server reads the account's config. Explicitly disable each configured MCP
    // connection on game threads, while leaving its on-disk configuration alone.
    const result = await this.request('config/read', { cwd })
    if (!isRecord(result) || !isRecord(result.config)) throw new Error('Codex 配置格式错误')
    const mcp = result.config.mcp_servers
    return { mcp_servers: Object.fromEntries(Object.keys(isRecord(mcp) ? mcp : {}).map(name => [name, { enabled: false }])) }
  }

  static async listModels(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    signal.throwIfAborted()
    // A panel disconnect or RPC timeout must not interrupt game turns.
    const server = new CodexServer(cwd, env)
    const models: RemoteModel[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    try {
      await untilAborted(server.ready, signal)
      do {
        signal.throwIfAborted()
        const page = await untilAborted(server.request('model/list', { cursor, includeHidden: false }), signal)
        if (!isRecord(page) || !Array.isArray(page.data)) throw new LlmError('server', 'Codex 模型列表格式错误')
        for (const row of page.data) {
          if (!isRecord(row) || typeof row.model !== 'string' || !row.model) throw new LlmError('server', 'Codex 未返回模型名')
          if (row.hidden) continue
          models.push({
            id: row.model, label: typeof row.displayName === 'string' ? row.displayName : undefined,
            supportsFast: Array.isArray(row.serviceTiers)
              ? row.serviceTiers.some(tier => isRecord(tier) && tier.id === 'priority')
              : Array.isArray(row.additionalSpeedTiers) && row.additionalSpeedTiers.includes('fast'),
            effortLevels: Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts.flatMap(
              entry => isRecord(entry) && typeof entry.reasoningEffort === 'string' ? [entry.reasoningEffort] : [],
            ) : undefined,
          })
        }
        if (page.nextCursor == null) break
        if (typeof page.nextCursor !== 'string' || !page.nextCursor || seen.has(page.nextCursor)) throw new LlmError('server', 'Codex 模型列表分页异常')
        cursor = page.nextCursor
        seen.add(cursor)
      } while (true)
      return models
    } finally {
      server.stop(new LlmError('aborted', 'Codex 模型列表查询已结束'))
    }
  }

  release() {
    if (--this.refs === 0) {
      this.child.stdin.end()
      this.child.kill()
    }
  }

  private unload(id: string) {
    clearTimeout(this.idle.get(id))
    this.idle.delete(id)
    this.sendCleanup('thread/unsubscribe', { threadId: id })
  }

  private sendCleanup(method: 'thread/unsubscribe' | 'turn/interrupt', params: object) {
    // Cleanup needs a JSON-RPC id, but no caller waits for its acknowledgement.
    if (!this.lifetime.signal.aborted) this.send({ id: ++this.nextId, method, params })
  }

  discard(id: string) {
    if (this.idle.has(id)) this.unload(id)
  }

  async turn(opts: TurnOptions) {
    const owner = new AbortController()
    const signal = AbortSignal.any([opts.signal, owner.signal, this.lifetime.signal])
    const config = await untilAborted(this.ready, signal)
    signal.throwIfAborted()
    let id = opts.id
    const timer = id && this.idle.get(id)
    if (id && timer) {
      clearTimeout(timer)
      this.idle.delete(id)
    } else {
      if (id && opts.lifetime === 'process') throw new LlmError('bad_request', 'Codex helper thread not found')
      const common = { modelProvider: 'openai', model: opts.model === 'default' ? undefined : opts.model, cwd: opts.cwd,
        sandbox: 'read-only', approvalPolicy: 'never', config }
      const opening = id
        ? this.request('thread/resume', { ...common, threadId: id, excludeTurns: true }, owner)
        : this.request('thread/start', { ...common, environments: [], ephemeral: opts.lifetime !== 'history' }, owner)
      const opened = await untilAborted(opening.then(result => {
        if (!isRecord(result) || !isRecord(result.thread) || typeof result.thread.id !== 'string') throw new Error('Codex 未返回会话 ID')
        if (id && id !== result.thread.id) {
          const other = result.thread.id
          if (!this.idle.has(other) && !this.notifications.listenerCount(other)) this.unload(other)
          throw new Error('Codex 恢复了其他会话')
        }
        if (signal.aborted) this.unload(result.thread.id)
        return result.thread.id
      }), signal)
      id = opened
    }

    const threadId = id
    const events = on(this.notifications, threadId, { signal })
    let answer = ''
    let usage: Usage | undefined
    let completed = false
    let turnId: string | undefined
    const interrupt = () => {
      if (turnId) this.sendCleanup('turn/interrupt', { threadId, turnId })
    }
    signal.addEventListener('abort', interrupt, { once: true })
    try {
      signal.throwIfAborted()
      const input = [{ type: 'text', text: opts.prompt, text_elements: [] }, ...opts.images.map(i =>
        ({ type: 'image', url: `data:${i.mediaType};base64,${i.data}` }))]
      const started = this.request('turn/start', {
        threadId, input, effort: opts.effort, serviceTierForTurn: opts.fastMode ? 'priority' : undefined,
        environments: [], outputSchema: opts.schema,
      }, owner).then(result => {
        if (!isRecord(result) || !isRecord(result.turn) || typeof result.turn.id !== 'string') throw new Error('Codex 未返回决策 ID')
        turnId = result.turn.id
        if (signal.aborted) interrupt()
      })
      await untilAborted(started, signal)
      for await (const [method, payload] of events) {
        const params: unknown = payload
        if (!isRecord(params)) continue
        if (method === 'turn/completed') {
          if (!isRecord(params.turn) || params.turn.id !== turnId) continue
          if (params.turn.status !== 'completed') throw codexRpcError(params.turn.error)
          if (!usage || !answer) throw new LlmError('server', 'Codex 未返回完整回复或用量')
          const value: unknown = JSON.parse(answer)
          completed = true
          return { id: threadId, value, usage }
        }
        if (params.turnId !== turnId) continue
        if (method === 'item/completed' && isRecord(params.item) && params.item.type === 'agentMessage' && typeof params.item.text === 'string') {
          answer = params.item.text
        }
        if (method === 'thread/tokenUsage/updated' && isRecord(params.tokenUsage)) {
          const u = params.tokenUsage.last
          if (isRecord(u) && typeof u.inputTokens === 'number' && typeof u.outputTokens === 'number') {
            usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens }
            if (typeof u.cachedInputTokens === 'number') usage.cacheReadTokens = u.cachedInputTokens
            if (typeof u.cacheWriteInputTokens === 'number') usage.cacheWriteTokens = u.cacheWriteInputTokens
          }
        }
      }
      throw new LlmError('server', 'Codex 决策流意外结束')
    } finally {
      signal.removeEventListener('abort', interrupt)
      await events.return?.()
      if (completed && opts.lifetime !== 'singleTurn' && !signal.aborted) {
        const oldest = this.idle.keys().next()
        if (this.idle.size >= 8 && !oldest.done) this.unload(oldest.value)
        this.idle.set(threadId, setTimeout(() => this.unload(threadId), 30 * 60_000).unref())
      } else this.unload(threadId)
    }
  }
}

// Model clients are per line. A process serves all lines of the same brain, with
// separate references for in-flight requests so switching a model can drain them.
export class CodexClient {
  static listModels = CodexServer.listModels
  private server?: CodexServer
  private retired = false

  discard(id: string, cwd: string) {
    servers.get(cwd)?.discard(id)
  }

  close() {
    this.retired = true
    this.server?.release()
    this.server = undefined
  }

  async turn(opts: TurnOptions) {
    opts.signal.throwIfAborted()
    let server = servers.get(opts.cwd)
    if (!server || server.refs === 0 || server.lifetime.signal.aborted) {
      server = new CodexServer(opts.cwd, opts.env)
      servers.set(opts.cwd, server)
    }
    server.refs++
    try {
      if (!this.retired && opts.lifetime !== 'singleTurn' && this.server !== server) {
        this.server?.release()
        this.server = server
        server.refs++
      }
      return await server.turn(opts)
    } catch (error) {
      if (!(error instanceof LlmError)) server.lifetime.signal.throwIfAborted()
      throw error
    } finally {
      server.release()
    }
  }
}
