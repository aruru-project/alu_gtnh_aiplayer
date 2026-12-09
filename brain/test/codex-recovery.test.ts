import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createClient, listRemoteModels } from '../src/llm/registry.ts'
import type { GenerateRequest, LlmClient } from '../src/llm/types.ts'
import { tmpDir, waitFor } from './helpers.ts'

const req: GenerateRequest = { system: 'remember', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] }

function controlRpcDeadline(t: TestContext) {
  const deadline = new AbortController()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 30_000 && !deadline.signal.aborted ? deadline.signal : timeout(ms))
  return () => deadline.abort(new DOMException('RPC deadline', 'TimeoutError'))
}

function setup(t: TestContext) {
  const { dir } = tmpDir()
  const bin = join(dir, 'bin')
  const cwd = join(dir, 'aiplayer-cli-sessions')
  const script = process.platform === 'win32' ? join(bin, 'node_modules/@openai/codex/bin/codex.js') : join(bin, 'codex')
  mkdirSync(dirname(script), { recursive: true })
  copyFileSync(new URL('./fixtures/codex-rpc.cjs', import.meta.url), script)
  chmodSync(script, 0o755)
  if (process.platform === 'win32') writeFileSync(join(bin, 'codex.cmd'), '')
  const path = process.env.PATH
  process.env.PATH = bin + delimiter + path
  const clients: LlmClient[] = []
  t.after(async () => {
    process.env.PATH = path
    for (const client of clients) client.close?.()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const open = (retries: string[] = [], effort?: string, fastMode?: boolean) => {
    const client = createClient({ id: 'p', kind: 'codex-subscription', label: 'p', baseUrl: '', apiKey: '', model: 'default', options: { effort, fastMode } },
      { dataDir: dir, retry: { sleep: async () => {}, onRetry: ({ error }) => retries.push(error.kind) } })
    clients.push(client)
    return client
  }
  const faultFile = join(cwd, 'fault')
  return {
    dir, cwd, open,
    fault: (fault: string) => writeFileSync(faultFile, fault),
    received: () => waitFor('fixture received the turn', () => !existsSync(faultFile)),
  }
}

test('Codex panel lists every catalog page with model IDs and per-model effort, without a turn', async t => {
  const h = setup(t)
  const config = { id: 'p', kind: 'codex-subscription', label: 'p', baseUrl: '', apiKey: '', model: '' } as const
  assert.deepEqual(await listRemoteModels(config, { dataDir: h.dir }), { ok: true, models: [
    { id: 'alpha', label: 'Alpha', supportsFast: false, effortLevels: ['high'] },
    { id: 'beta', label: 'Beta', supportsFast: true, effortLevels: ['ultra'] },
  ] })
  assert.equal(existsSync(join(h.cwd, 'requests.jsonl')), false)
})

test('Fast applies only to the requested turns while the same thread keeps its effort', async t => {
  const h = setup(t)
  const normal = h.open([], 'high')
  const fast = h.open([], 'high', true)
  const messages = [...req.messages]
  const ids = []
  for (const client of [normal, fast, fast, normal]) {
    const { message } = await client.generate({ ...req, messages })
    ids.push(message.cliSession?.id)
    messages.push(message, ...req.messages)
  }
  assert.equal(new Set(ids).size, 1)
  const turns = readFileSync(join(h.cwd, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(turns.map(turn => turn.tier), [undefined, 'priority', 'priority', undefined])
  assert.ok(turns.every(turn => turn.effort === 'high' && turn.threadTier === undefined))
})

test('Codex sends the selected effort on each turn and restores defaults without losing game history', async t => {
  const h = setup(t)
  const high = h.open([], 'high')
  const first = await high.generate(req)
  const second = await high.generate({ ...req, messages: [...req.messages, first.message, ...req.messages] })
  const prior = [...req.messages, first.message, ...req.messages, second.message, ...req.messages]
  const third = await h.open([], 'ultra').generate({ ...req, messages: prior })
  const reset = await h.open([], 'default').generate({ ...req, messages: [...prior, third.message, ...req.messages] })
  assert.equal(second.message.cliSession?.id, first.message.cliSession?.id)
  assert.equal(third.message.cliSession?.id, second.message.cliSession?.id)
  assert.notEqual(reset.message.cliSession?.id, third.message.cliSession?.id)
  const turns = readFileSync(join(h.cwd, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(turns.map(turn => turn.effort), ['high', 'high', 'ultra', undefined])
  assert.match(turns[3].prompt, /"role":"assistant"/)
})

for (const fault of ['exit', 'stream-exit', 'timeout']) {
  test(`Codex recovers from RPC ${fault} by retrying with the committed history`, async t => {
    const h = setup(t)
    const retries: string[] = []
    const client = h.open(retries)
    const first = await client.generate(req)
    h.fault(fault)
    const expire = fault === 'timeout' ? controlRpcDeadline(t) : undefined
    const pending = client.generate({ ...req, messages: [...req.messages, first.message, ...req.messages] })
    if (expire) {
      await h.received()
      expire()
    }
    const next = await pending
    assert.deepEqual(retries, [fault === 'timeout' ? 'timeout' : 'server'])
    assert.notEqual(next.message.cliSession?.id, first.message.cliSession?.id)
    const logs = readFileSync(join(h.cwd, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(logs.length, 3)
    assert.equal(logs[1].threadId, logs[0].threadId)
    assert.match(logs[1].prompt, /Continue with these new game messages/)
    assert.match(logs[2].prompt, /"system":"remember"/)
    assert.match(logs[2].prompt, /"role":"assistant"/)
  })
}

for (const hung of ['cleanup', 'turn/start']) {
  test(`compaction survives another client's hanging ${hung} RPC`, async t => {
    const h = setup(t)
    const workRetries: string[] = []
    const work = h.open(workRetries)
    const talk = h.open()
    await talk.generate(req)
    const expire = controlRpcDeadline(t)

    h.fault('hold')
    const compact = work.generate({ ...req, sessionLifetime: 'singleTurn', noRetryOnTimeout: true })
    // Observe early rejections even while the test drives a second request.
    const compacted = Promise.allSettled([compact])
    await h.received()
    if (hung === 'cleanup') {
      writeFileSync(join(h.cwd, 'ignore-cleanup'), '')
      h.fault('wait-interrupt')
      const cancel = new AbortController()
      const stopped = assert.rejects(talk.generate({ ...req, signal: cancel.signal }), { kind: 'aborted' })
      await h.received()
      // A round trip guarantees that the app-server has acknowledged both started turns.
      await talk.generate(req)
      cancel.abort()
      await stopped
      const log = join(h.cwd, 'cleanup.jsonl')
      await waitFor('interrupt and unsubscribe', () => {
        const calls = existsSync(log) ? readFileSync(log, 'utf8') : ''
        return calls.includes('turn/interrupt') && calls.includes('thread/unsubscribe')
      })
      expire()
      await talk.generate({ ...req, system: 'finish held' })
    } else {
      h.fault('timeout')
      const timedOut = assert.rejects(talk.generate({ ...req, noRetryOnTimeout: true }), { kind: 'timeout' })
      await h.received()
      expire()
      await timedOut
    }
    const [result] = await compacted
    if (result.status === 'rejected') throw result.reason
    assert.equal(result.value.stopReason, 'end')
    assert.deepEqual(workRetries, hung === 'cleanup' ? [] : ['server'])
  })
}

test('Codex unsubscribes the unexpected thread returned by resume', async t => {
  const h = setup(t)
  const original = h.open()
  const first = await original.generate(req)
  const older = await original.generate(req)
  original.close?.()
  const unexpected = randomUUID()
  writeFileSync(join(h.cwd, 'unexpected-id'), unexpected)
  await assert.rejects(h.open().generate({ ...req, messages: [...req.messages, first.message, ...req.messages] }), /恢复了其他会话/)
  const log = join(h.cwd, 'cleanup.jsonl')
  await waitFor('unexpected thread unloaded', () => existsSync(log) && readFileSync(log, 'utf8').includes(unexpected))

  // An erroneous resume reply can also name a thread that another line already owns.
  const work = h.open()
  const active = await work.generate(req)
  assert.ok(active.message.cliSession)
  writeFileSync(join(h.cwd, 'unexpected-id'), active.message.cliSession.id)
  await assert.rejects(h.open().generate({ ...req, messages: [...req.messages, older.message, ...req.messages] }), /恢复了其他会话/)
  const continued = await work.generate({ ...req, messages: [...req.messages, active.message, ...req.messages] })
  assert.equal(continued.message.cliSession?.id, active.message.cliSession.id)
  assert.ok(!readFileSync(log, 'utf8').includes(active.message.cliSession.id))
})
