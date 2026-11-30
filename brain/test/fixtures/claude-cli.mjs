// Offline mock Claude CLI speaking the Agent SDK stream-json control and turn protocol.
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { resume: { type: 'string' }, effort: { type: 'string' } }, strict: false, allowPositionals: true })
const sessionId = values.resume ?? randomUUID()

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + '\n')
}

function writePid(name) {
  writeFileSync(`${name}.tmp`, String(process.pid))
  renameSync(`${name}.tmp`, name)
}

function takeFault(expected) {
  if (!existsSync('fault')) return undefined
  const value = readFileSync('fault', 'utf8').trim()
  if (!expected.includes(value)) return undefined
  unlinkSync('fault')
  return value
}

createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    const fault = takeFault(['init-exit0', 'hang-init'])
    if (fault === 'init-exit0') process.exit(0)
    if (fault === 'hang-init') {
      writePid('hang-pid')
      return
    }
    send({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          account: { apiProvider: 'firstParty', subscriptionType: 'pro' },
          models: [{ value: 'sonnet', displayName: 'Claude Sonnet', description: 'Sonnet', supportedEffortLevels: ['low', 'high'] }],
        },
      },
    })
    return
  }
  if (msg.type !== 'user') return
  const prompt = msg.message?.content?.[0]?.text ?? ''
  appendFileSync('turns.jsonl', JSON.stringify({ pid: process.pid, sessionId, prompt, effort: values.effort }) + '\n')
  const fault = takeFault(['turn-crash', 'hang-turn', 'idle-exit0', 'idle-exit1'])
  if (fault === 'turn-crash') process.exit(1)
  if (fault === 'hang-turn') {
    writePid('hang-pid')
    return
  }
  if (fault === 'idle-exit0' || fault === 'idle-exit1') writePid('idle-pid')
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    structured_output: { text: 'ok', calls: [] },
    usage: { input_tokens: 1, output_tokens: 1 },
  })
  if (fault === 'idle-exit0' || fault === 'idle-exit1') {
    setTimeout(() => process.exit(fault === 'idle-exit1' ? 1 : 0), 20)
  }
})
