import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { createClient, listRemoteModels } from '../src/llm/registry.ts'
import type { GenerateRequest, ProviderConfig } from '../src/llm/types.ts'
import { tmpDir, waitFor } from './helpers.ts'

const config: ProviderConfig = { id: 'p', label: 'p', kind: 'claude-subscription', model: 'default', baseUrl: '', apiKey: '' }
const req: GenerateRequest = { system: 'remember', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] }

// The SDK is an optional dependency: a deploy without a Claude subscription runs the tests without it.
function sdkOrSkip(): { skip?: string } {
  try {
    createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')
    return {}
  } catch {
    return { skip: 'the optional Claude Agent SDK is not installed' }
  }
}
const sdk = sdkOrSkip()

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function useRealSdkMock(t: test.TestContext) {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@anthropic-ai/claude-agent-sdk' && !context.parentURL?.endsWith('/fixtures/claude-sdk.ts')) {
        return { shortCircuit: true, url: new URL('./fixtures/claude-sdk.ts', import.meta.url).href }
      }
      return next(specifier, context)
    },
  })
  t.after(() => hooks.deregister())
  const { dir } = tmpDir()
  const cwd = join(dir, 'aiplayer-cli-sessions')
  mkdirSync(cwd, { recursive: true })
  const retries: string[] = []
  const client = createClient(config, {
    dataDir: dir,
    retry: { sleep: async () => {}, onRetry: ({ error }) => retries.push(error.kind) },
  })
  t.after(async () => {
    client.close?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  return { dir, cwd, client, retries }
}

test('Claude subscription lists selectable models without sending a turn', sdk, async t => {
  const { dir, cwd } = useRealSdkMock(t)
  assert.deepEqual(await listRemoteModels(config, { dataDir: dir }), {
    ok: true, models: [{ id: 'sonnet', label: 'Claude Sonnet', effortLevels: ['low', 'high'] }],
  })
  assert.equal(existsSync(join(cwd, 'turns.jsonl')), false)
})

test('a saved effort reaches the Claude CLI on a resumed session', sdk, async t => {
  const { dir, cwd, client } = useRealSdkMock(t)
  const first = await client.generate(req)
  client.close?.()
  const next = createClient({ ...config, options: { effort: 'high' } }, { dataDir: dir })
  try {
    const reply = await next.generate({ ...req, messages: [...req.messages, first.message, ...req.messages] })
    assert.equal(reply.message.cliSession?.id, first.message.cliSession?.id)
    const turns = readFileSync(join(cwd, 'turns.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(turns.map(turn => turn.effort), [undefined, 'high'])
  } finally {
    next.close?.()
  }
})

test('a new Claude client resumes the saved session in a new CLI process', sdk, async t => {
  const { dir, cwd, client } = useRealSdkMock(t)
  const first = await client.generate(req)
  const id = first.message.cliSession?.id
  assert.ok(id)
  client.close?.()

  const restarted = createClient(config, { dataDir: dir })
  try {
    const next = await restarted.generate({ ...req, messages: [...req.messages, first.message, ...req.messages] })
    assert.equal(next.message.cliSession?.id, id)
  } finally {
    restarted.close?.()
  }
  const turns = readFileSync(join(cwd, 'turns.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(turns.length, 2)
  assert.notEqual(turns[0].pid, turns[1].pid)
  assert.match(turns[1].prompt, /Continue with these new game messages/)
})

test('Claude retries when subprocess exits code 0 before accountInfo responds', sdk, async t => {
  const { cwd, client, retries } = useRealSdkMock(t)
  writeFileSync(join(cwd, 'fault'), 'init-exit0')
  const reply = await client.generate(req)
  assert.deepEqual(retries, ['server'])
  assert.ok(reply.message.cliSession?.id)
})

test('Claude recovers from mid-turn crash on a continuing session with full committed history', sdk, async t => {
  const { cwd, client, retries } = useRealSdkMock(t)
  const first = await client.generate(req)
  writeFileSync(join(cwd, 'fault'), 'turn-crash')
  const next = await client.generate({ ...req, messages: [...req.messages, first.message, ...req.messages] })
  assert.deepEqual(retries, ['server'])
  assert.notEqual(next.message.cliSession?.id, first.message.cliSession?.id)
  const logs = readFileSync(join(cwd, 'turns.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(logs.length, 3)
  assert.equal(logs[1].sessionId, logs[0].sessionId)
  assert.match(logs[1].prompt, /Continue with these new game messages/)
  assert.match(logs[2].prompt, /"system":"remember"/)
  assert.match(logs[2].prompt, /"role":"assistant"/)
})

for (const fault of ['idle-exit0', 'idle-exit1'] as const) {
  test(`Claude recovers when idle subprocess exits between turns (${fault})`, sdk, async t => {
    const { cwd, client, retries } = useRealSdkMock(t)
    writeFileSync(join(cwd, 'fault'), fault)
    const first = await client.generate(req)
    const pid = Number(readFileSync(join(cwd, 'idle-pid'), 'utf8'))
    assert.ok(pid > 0)
    await waitFor('idle Claude CLI to exit', () => !isAlive(pid))
    const next = await client.generate({ ...req, messages: [...req.messages, first.message, ...req.messages] })
    assert.deepEqual(retries, ['server'])
    assert.notEqual(next.message.cliSession?.id, first.message.cliSession?.id)
    const logs = readFileSync(join(cwd, 'turns.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.match(logs.at(-1).prompt, /"system":"remember"/)
    assert.match(logs.at(-1).prompt, /"role":"assistant"/)
  })
}

for (const fault of ['hang-init', 'hang-turn'] as const) {
  test(`Claude cancels blocked ${fault} without retrying and terminates the child process`, sdk, async t => {
    const { cwd, client, retries } = useRealSdkMock(t)
    writeFileSync(join(cwd, 'fault'), fault)
    const cancel = new AbortController()
    const pending = client.generate({ ...req, signal: cancel.signal })
    await waitFor('Claude mock CLI to hang', () => existsSync(join(cwd, 'hang-pid')))
    const pid = Number(readFileSync(join(cwd, 'hang-pid'), 'utf8'))
    assert.ok(pid > 0)
    cancel.abort()
    await assert.rejects(pending, { kind: 'aborted' })
    assert.deepEqual(retries, [])
    await waitFor('cancelled Claude CLI to exit', () => !isAlive(pid))
  })
}
