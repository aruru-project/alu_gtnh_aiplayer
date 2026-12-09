import { PassThrough } from 'node:stream'
import type { EffortLevel, Query, SDKAssistantMessage, SDKResultError, SDKResultSuccess, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { GenerateRequest, ImageAttachment } from './types.ts'
import { classifySubscriptionError, LlmError } from './errors.ts'

interface Worker {
  query: Query
  input: PassThrough
  idleId?: string
  timer?: NodeJS.Timeout
}

type FailedResult = Pick<SDKResultSuccess, 'subtype' | 'terminal_reason' | 'result' | 'api_error_status'>
  | Pick<SDKResultError, 'subtype' | 'terminal_reason' | 'errors'>

export function claudeResultError(event: FailedResult, assistantError?: SDKAssistantMessage['error']) {
  const detail = event.subtype === 'success' ? event.result : event.errors.join('\n')
  const message = detail || event.terminal_reason || event.subtype
  switch (event.terminal_reason) {
    case 'blocking_limit':
    case 'rapid_refill_breaker':
    case 'prompt_too_long': return new LlmError('context_length', message)
  }
  if (assistantError === 'billing_error') {
    return new LlmError('rate_limit', message, { retryable: false })
  }
  const error = classifySubscriptionError(message, event.subtype === 'success' ? event.api_error_status : undefined)
  if (error.kind !== 'bad_request') return error
  switch (assistantError) {
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
    case 'account_on_hold':
    case 'verification_required':
    case 'cloud_credential_error': return new LlmError('auth', message)
    case 'overloaded': return new LlmError('overloaded', message)
    case 'rate_limit': return new LlmError('rate_limit', message)
    case 'server_error': return new LlmError('server', message)
    default: return !assistantError && event.terminal_reason === 'api_error' && error.status === undefined
      ? new LlmError('server', message) : error
  }
}

function loadSdk() {
  return import('@anthropic-ai/claude-agent-sdk').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND' &&
        error.message.includes("'@anthropic-ai/claude-agent-sdk'")) {
      throw new LlmError('bad_request', '当前版本缺少 Claude Agent SDK。请用 AIPLAYER_CLAUDE_SDK=yes 重新部署，或在源码的 brain/ 目录运行 npm ci --omit=dev --include=optional。', { cause: error })
    }
    throw error
  })
}

async function requireSubscription(session: Query) {
  const account = await session.accountInfo()
  if (!account || account.apiProvider !== 'firstParty' || !account.subscriptionType || account.apiKeySource) {
    throw new LlmError('auth', '请用运行 brain 的账号登录 Claude 订阅')
  }
}

export async function listClaudeModels(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const { query } = await loadSdk()
  signal.throwIfAborted()
  const input = new PassThrough({ objectMode: true })
  const session = query({ prompt: input, options: {
    cwd, env, persistSession: false, settingSources: [], strictMcpConfig: true, tools: [], permissionMode: 'dontAsk',
  } })
  const cancel = () => session.close()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    await requireSubscription(session)
    const models = await session.supportedModels()
    return models.map(({ value, displayName, supportsEffort, supportedEffortLevels }) => ({
      id: value, label: displayName, effortLevels: supportsEffort === false ? [] : (supportedEffortLevels ?? (supportsEffort ? undefined : [])),
    }))
  } finally {
    signal.removeEventListener('abort', cancel)
    input.end()
    session.close()
  }
}

export const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly EffortLevel[]

export class ClaudeWorkers {
  private readonly effort?: EffortLevel

  constructor(effort: unknown) {
    if (effort === undefined || effort === 'default') return
    this.effort = claudeEfforts.find(level => level === effort)
    if (!this.effort) throw new LlmError('bad_request', '无效的 Claude 思考强度')
  }

  private readonly idle = new Map<string, Worker>()
  private readonly workers = new Set<Worker>()
  // Each line owns one client. Helpers share that client but have independent sessions.
  private lineWorker?: Worker
  private retired = false

  discard(id: string) {
    const worker = this.idle.get(id)
    if (!worker) return
    this.idle.delete(id)
    this.stop(worker)
  }

  close() {
    // The agent may still be finishing a turn using its old model after a settings change.
    this.retired = true
    for (const worker of this.idle.values()) this.stop(worker)
    this.idle.clear()
  }

  private stop(worker: Worker) {
    if (!this.workers.delete(worker)) return
    if (this.lineWorker === worker) this.lineWorker = undefined
    clearTimeout(worker.timer)
    worker.input.end()
    worker.query.close()
  }

  async turn(opts: {
    cwd: string; model: string; id?: string; lifetime: NonNullable<GenerateRequest['sessionLifetime']>; signal: AbortSignal
    prompt: string; images: ImageAttachment[]; schema: Record<string, unknown>; env: NodeJS.ProcessEnv
  }) {
    const { cwd, model, id, lifetime, signal } = opts
    const { query } = await loadSdk()
    signal.throwIfAborted()
    const cached = id ? this.idle.get(id) : undefined
    if (id && !cached && lifetime === 'process') throw new LlmError('bad_request', 'Claude helper session not found')
    if (id) this.idle.delete(id)
    const input = cached?.input ?? new PassThrough({ objectMode: true })
    const worker: Worker = cached ?? { input, query: query({ prompt: input, options: {
      cwd, env: opts.env, resume: id, model: model === 'default' ? undefined : model,
      ...(this.effort && { effort: this.effort }),
      persistSession: lifetime === 'history', settingSources: [], strictMcpConfig: true, tools: [], permissionMode: 'dontAsk',
      extraArgs: { 'disable-slash-commands': null }, outputFormat: { type: 'json_schema', schema: opts.schema },
    } }) }
    worker.idleId = undefined
    if (lifetime === 'history') {
      if (this.lineWorker?.idleId) this.discard(this.lineWorker.idleId)
      this.lineWorker = worker
    }
    clearTimeout(worker.timer)
    this.workers.add(worker)
    const cancel = () => this.stop(worker)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if (!cached) await requireSubscription(worker.query)
      signal.throwIfAborted()
      const message: SDKUserMessage = {
        type: 'user', session_id: id ?? '', parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text: opts.prompt }, ...opts.images.map(image => ({
          type: 'image' as const, source: { type: 'base64' as const, media_type: image.mediaType, data: image.data },
        }))] },
      }
      worker.input.write(message)
      let assistantError: SDKAssistantMessage['error']
      // A for-await loop would close the Query iterator when returning the first result.
      for (;;) {
        const { value: event, done } = await worker.query.next()
        signal.throwIfAborted()
        if (done) throw new LlmError('server', 'Claude 会话在返回结果前退出')
        if (event.type === 'assistant' && event.parent_tool_use_id === null) assistantError = event.error
        if (event.type !== 'result') continue
        if (event.subtype !== 'success' || event.is_error) {
          throw claudeResultError(event, assistantError)
        }
        if (id && event.session_id !== id) throw new LlmError('bad_request', 'Claude 恢复了其他会话')
        const u = event.usage
        const read = u.cache_read_input_tokens ?? 0
        const write = u.cache_creation_input_tokens ?? 0
        const reply = { id: event.session_id, value: event.structured_output, usage: {
          inputTokens: u.input_tokens + read + write, outputTokens: u.output_tokens, cacheReadTokens: read, cacheWriteTokens: write,
        } }
        if (lifetime === 'singleTurn' || this.retired || (lifetime === 'history' && this.lineWorker !== worker)) this.stop(worker)
        else {
          const oldest = this.idle.keys().next()
          if (this.idle.size >= 4 && !oldest.done) this.discard(oldest.value)
          this.idle.set(event.session_id, worker)
          worker.idleId = event.session_id
          worker.timer = setTimeout(() => this.discard(event.session_id), 30 * 60_000).unref()
        }
        return reply
      }
    } catch (error) {
      this.stop(worker)
      if (!signal.aborted && error instanceof Error && !(error instanceof LlmError) &&
          /Claude Code process (?:exited|terminated)|Query closed before (?:response received|initialize was sent|spawn)|Cannot write to terminated process|ProcessTransport is not ready for writing|Failed to write to process stdin|\b(?:EPIPE|ECONNRESET)\b/i.test(error.message)) {
        throw new LlmError('server', error.message, { cause: error })
      }
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
}
