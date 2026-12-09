import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile, mkdir, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClaudeWorkers } from '../src/llm/claude-workers.ts'
import { pruneSessionCursors, subscription } from '../src/llm/subscription.ts'
import { HistoryStore } from '../src/store/history.ts'
import type { Message, ProviderConfig } from '../src/llm/types.ts'

const provider: ProviderConfig = { id: 'p', label: 'p', kind: 'claude-subscription', model: 'default', baseUrl: '', apiKey: '' }
const answer = async (opts: { id?: string }) => ({
  id: opts.id ?? randomUUID(), value: { text: 'ok', calls: [] }, usage: { inputTokens: 1, outputTokens: 1 },
})

test('helper reuses its own session once, including racing continuations, without a file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cursor-helper-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  t.mock.method(ClaudeWorkers.prototype, 'turn', answer)
  const client = subscription('claude').create(provider, { dataDir: dir })
  const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'start' }] }]
  const released: string[] = []
  t.mock.method(ClaudeWorkers.prototype, 'discard', (id: string) => released.push(id))
  const generate = () => client.generate({ system: '', tools: [], messages, sessionLifetime: 'process' })
  const first = await generate()
  messages.push(first.message, { role: 'user', content: [{ type: 'text', text: 'continue' }] })
  const next = await Promise.all([generate(), generate()])
  assert.equal(next.filter(r => r.message.cliSession?.id === first.message.cliSession?.id).length, 1)
  first.releaseSession?.()
  assert.deepEqual(released, [])
  for (const result of next) {
    result.releaseSession?.()
    result.releaseSession?.()
  }
  assert.deepEqual(released.sort(), next.map(r => r.message.cliSession!.id).sort())
  assert.deepEqual(await readdir(join(dir, 'aiplayer-cli-sessions')), [])
})

test('collect abandoned revision files but preserve both history tips after a long idle or restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cursor-history-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'aiplayer-cli-sessions')
  await mkdir(cwd)
  const [talk, work, orphan, nonempty, fresh] = Array.from({ length: 5 }, () => randomUUID())
  for (const revision of [talk, work, orphan, nonempty, fresh, 'notes']) {
    const file = join(cwd, revision)
    await writeFile(file, revision === nonempty ? 'keep' : '')
    if (revision !== fresh) await utimes(file, new Date(0), new Date(0))
  }
  const turn = (revision: string) => ({ messages: [{ role: 'assistant', content: [], cliSession: { id: randomUUID(), revision, hash: '' } }] as Message[] })
  await pruneSessionCursors(dir, [[turn(orphan), turn(talk)], [turn(work)]])
  assert.deepEqual((await readdir(cwd)).sort(), [talk, work, nonempty, fresh, 'notes'].sort())
})

test('the subscription prompt carries the closing instruction and omits mixed-case API overrides', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'subscription-closing-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const key = 'AnThRoPiC_bAsE_uRl'
  t.mock.method(ClaudeWorkers.prototype, 'turn', async (opts: Parameters<ClaudeWorkers['turn']>[0]) => {
    assert.ok(Object.keys(opts.env).every(name => name.toUpperCase() !== key.toUpperCase()))
    assert.match(opts.prompt, /empty calls array/)
    assert.match(opts.prompt, /Summarize the work without calling tools/)
    return answer(opts)
  })
  const saved = process.env[key]
  process.env[key] = 'http://example.invalid'
  t.after(() => {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  })
  const client = subscription('claude').create(provider, { dataDir: dir })
  await client.generate({ system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize the work without calling tools.' }] }], tools: [] })
})

test('a saved line resumes after restart and loses its old marker after a history clear', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cursor-resume-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  t.mock.method(ClaudeWorkers.prototype, 'turn', answer)
  const cwd = join(dir, 'aiplayer-cli-sessions')
  const client = () => subscription('claude').create(provider, { dataDir: dir })
  const user: Message = { role: 'user', content: [{ type: 'text', text: 'go' }] }
  const first = await client().generate({ system: '', tools: [], messages: [user] })
  assert.ok(first.message.cliSession)
  new HistoryStore(dir).appendTurn({ id: 1, startedAt: 1, messages: [user, first.message] })
  await utimes(join(cwd, first.message.cliSession.revision), 0, 0)
  const store = new HistoryStore(dir)
  await pruneSessionCursors(dir, [store.get().turns])
  const second = await client().generate({ system: '', tools: [], messages: [...store.get().turns[0].messages, user] })
  assert.equal(second.message.cliSession?.id, first.message.cliSession.id)
  assert.ok(second.message.cliSession)
  store.appendTurn({ id: 2, startedAt: 2, messages: [user, second.message] })
  await utimes(join(cwd, second.message.cliSession.revision), 0, 0)
  store.clear()
  await pruneSessionCursors(dir, [store.get().turns])
  assert.deepEqual(await readdir(cwd), [])
})
