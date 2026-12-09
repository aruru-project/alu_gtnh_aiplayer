import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isRecord } from '../util.ts'
import { CodexClient } from './codex-server.ts'
import { claudeEfforts, ClaudeWorkers, listClaudeModels } from './claude-workers.ts'
import { LlmError } from './errors.ts'
import { withoutImages } from './messages.ts'
import type { Adapter, AdapterDeps, AssistantMessage, CliSession, GenerateRequest, GenerateResult, ImageAttachment, Message, ProviderConfig, Usage } from './types.ts'

const schema = fileURLToPath(new URL('./cli-reply.schema.json', import.meta.url))
const replySchema = JSON.parse(readFileSync(schema, 'utf8'))
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
type Cli = 'codex' | 'claude'

export async function pruneSessionCursors(dataDir: string, histories: readonly (readonly { messages: Message[] }[])[]): Promise<void> {
  const cwd = join(dataDir, 'aiplayer-cli-sessions')
  const keep = new Set<string>()
  for (const turns of histories) {
    const lastTurn = turns.findLast(t => t.messages.some(m => m.role === 'assistant'))
    const last = lastTurn?.messages.findLast(m => m.role === 'assistant')
    if (last?.cliSession) keep.add(last.cliSession.revision)
  }
  const cutoff = Date.now() - 24 * 60 * 60_000
  let entries
  try {
    entries = await readdir(cwd, { withFileTypes: true })
  } catch (e) {
    if (isRecord(e) && e.code === 'ENOENT') return
    throw e
  }
  for (const entry of entries) {
    if (!entry.isFile() || !uuid.test(entry.name) || keep.has(entry.name)) continue
    const path = join(cwd, entry.name)
    try {
      const s = await lstat(path)
      if (s.isFile() && s.size === 0 && s.mtimeMs < cutoff) await unlink(path)
    } catch (e) {
      if (!isRecord(e) || e.code !== 'ENOENT') throw e
    }
  }
}

const excludedEnv = new Set(['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDECODE'])

function subscriptionEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !excludedEnv.has(key.toUpperCase())))
}

// Compare the brain's committed history with the exact point recorded by the CLI.
// Image bytes become placeholders when a turn is saved, so compare both sides in that form.
function historyHash(config: ProviderConfig, req: GenerateRequest, messages: Message[]) {
  const hash = createHash('sha256').update(JSON.stringify([config.kind, config.id, config.model, req.system, req.tools]))
  for (const { role, content } of withoutImages(messages)) hash.update(JSON.stringify([role, content.filter(p => p.type !== 'opaque')]))
  return hash.digest('hex')
}

function continuation(config: ProviderConfig, req: GenerateRequest) {
  const index = req.messages.findLastIndex(m => m.role === 'assistant')
  const message = req.messages[index]
  const cursor = message?.role === 'assistant' ? message.cliSession : undefined
  if (!cursor || !uuid.test(cursor.id) || !uuid.test(cursor.revision) || cursor.hash !== historyHash(config, req, req.messages.slice(0, index + 1))) return
  return { cursor, index }
}

function makeInput(req: GenerateRequest, start: number) {
  const images: ImageAttachment[] = []
  function attach(image: ImageAttachment) {
    images.push(image)
    return { imageNumber: images.length, label: image.label }
  }
  const history = req.messages.slice(start).map(m => ({
    role: m.role,
    content: m.content.filter(p => p.type !== 'opaque').map(p => {
      if (p.type === 'image') return attach(p.image)
      if (p.type === 'tool_result' && p.images) return { ...p, images: p.images.map(attach) }
      return p
    }),
  }))
  const previous = req.messages[start - 1]
  const input = start ? { previousCalls: previous?.content.filter(p => p.type === 'tool_call').map(({ id, name }) => ({ id, name })), history }
    : { system: req.system, tools: req.tools, history }
  const prompt = (start ? 'Continue with these new game messages. ' : 'Act as the Minecraft agent described in system. Continue the supplied history by one assistant step. ') +
    'Return text and/or game tool calls matching the response schema. Use an empty calls array for a text-only reply. arguments is a JSON object encoded as a string. The brain executes the calls.\n' + JSON.stringify(input)
  return { prompt, images }
}

interface Reply { id: string; value: unknown; usage: Usage }

function parseMessage(value: unknown): AssistantMessage {
  if (!isRecord(value) || typeof value.text !== 'string' || !Array.isArray(value.calls)) throw new LlmError('bad_request', 'CLI 回复格式错误')
  const message: AssistantMessage = { role: 'assistant', content: [] }
  if (value.text) message.content.push({ type: 'text', text: value.text })
  for (const call of value.calls) {
    if (!isRecord(call) || typeof call.name !== 'string' || typeof call.arguments !== 'string') throw new LlmError('bad_request', 'CLI 工具调用格式错误')
    const part = { type: 'tool_call', id: randomUUID(), name: call.name } as const
    try {
      message.content.push({ ...part, input: JSON.parse(call.arguments) })
    } catch {
      message.content.push({ ...part, input: {}, invalid: { reason: 'Invalid JSON arguments', raw: call.arguments } })
    }
  }
  return message
}

async function listSubscriptionModels(cli: Cli, config: ProviderConfig, deps: AdapterDeps & { signal?: AbortSignal }) {
  const timeout = AbortSignal.timeout(config.timeoutMs ?? 30_000)
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout
  const cwd = join(deps.dataDir ?? tmpdir(), 'aiplayer-cli-sessions')
  try {
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const list = cli === 'claude' ? listClaudeModels : CodexClient.listModels
    return await list(cwd, subscriptionEnv(), signal)
  } catch (error) {
    if (signal.aborted) throw new LlmError(deps.signal?.aborted ? 'aborted' : 'timeout', `读取 ${cli} 订阅模型列表已取消或超时`)
    throw error
  }
}

export function subscription(cli: Cli): Adapter {
  return {
    label: cli === 'claude' ? 'Claude Code（Claude 订阅）' : 'Codex（ChatGPT 订阅）', baseUrlExample: '',
    options: [{
      key: 'effort', label: '思考强度', type: 'enum', default: 'default', values: ['default', ...(cli === 'claude' ? claudeEfforts : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])],
      description: 'default 使用订阅客户端的默认强度。拉取模型后可查看该型号支持的档位。',
    }, ...(cli === 'codex' ? [{
      key: 'fastMode', label: 'Fast 模式', type: 'boolean' as const, default: false,
      description: '开启后使用优先处理，订阅用量消耗更快。关闭时沿用 Codex 客户端的速度设置。',
    }] : [])],
    listModels: (config, deps) => listSubscriptionModels(cli, config, deps),
    create(config, deps) {
      const cwd = join(deps.dataDir ?? tmpdir(), 'aiplayer-cli-sessions')
      const effort = cli === 'codex' && config.options?.effort !== 'default' ? config.options?.effort : undefined
      if (effort !== undefined && (typeof effort !== 'string' || !effort.trim())) throw new LlmError('bad_request', '无效的 Codex 思考强度')
      const backend = cli === 'claude' ? new ClaudeWorkers(config.options?.effort) : new CodexClient()
      const processCursors = new WeakSet<CliSession>()
      return { close: () => backend.close(), async generate(req): Promise<GenerateResult> {
        const timeout = AbortSignal.timeout(Math.max(config.timeoutMs ?? 120_000, req.minTimeoutMs ?? 0))
        const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout
        let reply: Reply | undefined
        let consumedId: string | undefined
        try {
          await mkdir(cwd, { recursive: true, mode: 0o700 })
          const singleTurn = req.sessionLifetime === 'singleTurn'
          let previous = singleTurn ? undefined : continuation(config, req)
          // Codex retains turn/start effort on the thread. Restore CLI defaults on a fresh thread with the committed history.
          if (previous?.cursor.codexEffortSet && !effort) previous = undefined
          if (previous && req.sessionLifetime === 'process') {
            if (!processCursors.delete(previous.cursor)) previous = undefined
          } else if (previous) {
            // Consume exactly once, before advancing the remote conversation. If a turn
            // failed, raced, or crashed, retry from committed game history on a new thread.
            try {
              await unlink(join(cwd, previous.cursor.revision))
            } catch (err) {
              if (!isRecord(err) || err.code !== 'ENOENT') throw err
              previous = undefined
            }
          }
          const runTurn = (id?: string, start = 0) => {
            const input = makeInput(req, start)
            return backend.turn({ id, cwd, effort, fastMode: cli === 'codex' && config.options?.fastMode === true, model: config.model, ...input, signal, lifetime: req.sessionLifetime ?? 'history', schema: replySchema, env: subscriptionEnv() })
          }
          consumedId = previous?.cursor.id
          try {
            reply = await runTurn(previous?.cursor.id, previous ? previous.index + 1 : 0)
          } catch (error) {
            if (!previous || !(error instanceof Error) || !/no conversation found|(?:session|thread|rollout)[^\n]{0,160}(?:not found|does not exist)|no rollout found/i.test(error.message)) throw error
            previous = undefined
            reply = await runTurn()
          }
          signal.throwIfAborted()
          if (!uuid.test(reply.id) || (previous && previous.cursor.id !== reply.id)) throw new LlmError('bad_request', 'CLI 返回了意外的会话 ID')
          if (!Number.isFinite(reply.usage.inputTokens) || !Number.isFinite(reply.usage.outputTokens)) throw new LlmError('bad_request', 'CLI 用量格式错误')
          const message = parseMessage(reply.value)
          let releaseSession: (() => void) | undefined
          if (!singleTurn) {
            const cursor: CliSession = { id: reply.id, revision: randomUUID(), hash: historyHash(config, req, [...req.messages, message]) }
            if (effort) cursor.codexEffortSet = true
            if (req.sessionLifetime === 'process') {
              processCursors.add(cursor)
              releaseSession = () => {
                if (processCursors.delete(cursor)) backend.discard(cursor.id, cwd)
              }
            } else {
              await writeFile(join(cwd, cursor.revision), '', { flag: 'wx', mode: 0o600, signal })
              signal.throwIfAborted()
            }
            message.cliSession = cursor
          }
          return { message, model: config.model, usage: reply.usage, stopReason: message.content.some(p => p.type === 'tool_call') ? 'tool_use' : 'end', ...(releaseSession && { releaseSession }) }
        } catch (error) {
          const unusedId = reply?.id ?? consumedId
          if (unusedId) backend.discard(unusedId, cwd)
          if (signal.aborted) throw new LlmError(req.signal?.aborted ? 'aborted' : 'timeout', `${cli} 请求已取消或超时`)
          if (error instanceof LlmError) throw error
          throw new LlmError('bad_request', error instanceof Error ? error.message : String(error))
        }
      } }
    },
  }
}
