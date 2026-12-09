/** Explicit live test: uses the currently signed-in subscription. */
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '../src/llm/registry.ts'
import type { LlmClient, Message } from '../src/llm/types.ts'
import { HistoryStore } from '../src/store/history.ts'

const cli = process.argv[2]
if (cli !== 'claude' && cli !== 'codex') throw new Error('Usage: node test/live-subscription.ts codex|claude')
const dataDir = await mkdtemp(join(tmpdir(), 'aiplayer-resume-'))
const children: ChildProcess[] = []
channel('tracing:child_process.spawn:end').subscribe(event => {
  if (event && typeof event === 'object' && 'process' in event && event.process instanceof ChildProcess &&
    event.process.spawnargs.includes(cli === 'codex' ? 'app-server' : '--output-format')) children.push(event.process)
})
const openClient = () => createClient({
  kind: cli === 'claude' ? 'claude-subscription' : 'codex-subscription',
  id: 'test', label: cli, model: 'default', baseUrl: '', apiKey: '',
}, { dataDir })
const generate = (client: LlmClient, messages: Message[]) => client.generate({
  system: 'Use the inventory tool when asked to check stock. Otherwise answer from the conversation. Use digits for counts.',
  tools: [{ name: 'inventory', description: 'Read current stock.', inputSchema: { type: 'object', properties: {} } }], messages,
})
async function waitForExit(child: ChildProcess) {
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit', { signal: AbortSignal.timeout(10000) })
}
async function all<T>(pending: Promise<T>[]) {
  return (await Promise.allSettled(pending)).map(r => {
    if (r.status === 'rejected') throw r.reason
    return r.value
  })
}

const lines = [{ file: 'talk.json', count: 53, client: openClient() }, { file: 'work.json', count: 27, client: openClient() }]
try {
  const observations = await all(lines.map(async line => {
    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'Check stock now.' }] }]
    const first = await generate(line.client, messages)
    const id = first.message.cliSession?.id
    assert.ok(id)
    const call = first.message.content.find(p => p.type === 'tool_call' && p.name === 'inventory')
    assert.ok(call?.type === 'tool_call')
    messages.push(first.message, { role: 'user', content: [{ type: 'tool_result', toolCallId: call.id, content: line.count + ' logs' }] })
    return { id, messages }
  }))
  assert.notEqual(observations[0].id, observations[1].id)
  const count = cli === 'codex' ? 1 : 2
  assert.equal(children.length, count)
  const original = [...children]
  await all(lines.map(async (line, i) => {
    const { id, messages } = observations[i]
    const second = await generate(line.client, messages)
    assert.equal(second.message.cliSession?.id, id)
    new HistoryStore(dataDir, { file: line.file }).appendTurn({ id: 1, startedAt: Date.now(), messages: [...messages, second.message] })
  }))
  assert.equal(children.length, count)
  assert.ok(original.every(p => p.pid && p.exitCode === null && p.signalCode === null))
  for (const line of lines) line.client.close?.()
  await all(original.map(waitForExit))
  await all(lines.map(async (line, i) => {
    line.client = openClient()
    const loaded = new HistoryStore(dataDir, { file: line.file }).get().turns[0].messages
    const third = await generate(line.client, [...loaded, { role: 'user', content: [{ type: 'text', text: 'How many logs did you see earlier? Reply with the number only.' }] }])
    assert.equal(third.message.cliSession?.id, observations[i].id)
    assert.ok(third.message.content.some(p => p.type === 'text' && p.text.includes(String(line.count))))
  }))
  assert.equal(children.length, 2 * count)
  console.log(cli, 'two independent threads', observations.map(o => o.id), 'worker PIDs', original.map(p => p.pid), 'after restart', children.slice(count).map(p => p.pid))
} finally {
  for (const line of lines) line.client.close?.()
  await all(children.map(waitForExit))
  await rm(dataDir, { recursive: true, force: true })
}
