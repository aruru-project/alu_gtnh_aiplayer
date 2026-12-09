#!/usr/bin/env node
const { randomUUID } = require('node:crypto')
const { appendFileSync, existsSync, readFileSync, unlinkSync } = require('node:fs')
const { createInterface } = require('node:readline')

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + '\n')
}

let finishHeld
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  switch (method) {
    case 'account/read': return send({ id, result: { account: { type: 'chatgpt' } } })
    case 'config/read': return send({ id, result: { config: {} } })
    case 'model/list': {
      const second = params.cursor === 'page-two'
      return send({ id, result: {
        data: [{ id: 'catalog-row', model: second ? 'beta' : 'alpha', displayName: second ? 'Beta' : 'Alpha',
          serviceTiers: second ? [{ id: 'priority', name: 'Fast' }] : [],
          supportedReasoningEfforts: [{ reasoningEffort: second ? 'ultra' : 'high' }] }],
        nextCursor: second ? null : 'page-two',
      } })
    }
    case 'thread/start': return send({ id, result: { thread: { id: randomUUID() } } })
    case 'thread/resume': {
      const threadId = existsSync('unexpected-id') ? readFileSync('unexpected-id', 'utf8') : params.threadId
      return send({ id, result: { thread: { id: threadId } } })
    }
    case 'thread/unsubscribe':
    case 'turn/interrupt':
      appendFileSync('cleanup.jsonl', JSON.stringify({ method, threadId: params.threadId }) + '\n')
      if (!existsSync('ignore-cleanup')) send({ id, result: {} })
      return
    case 'turn/start': {
      const { threadId, input } = params
      appendFileSync('requests.jsonl', JSON.stringify({ threadId, effort: params.effort, tier: params.serviceTierForTurn, threadTier: params.serviceTier, prompt: input[0].text }) + '\n')
      const fault = existsSync('fault') ? readFileSync('fault', 'utf8') : ''
      if (fault) unlinkSync('fault')
      if (fault === 'timeout') return
      if (fault === 'exit') return process.exit(1)
      const turnId = randomUUID()
      const notify = (method, fields) => send({ method, params: { threadId, turnId, ...fields } })
      send({ id, result: { turn: { id: turnId } } })
      if (fault === 'wait-interrupt') return
      const finish = () => {
        notify('item/completed', { item: { type: 'agentMessage', text: JSON.stringify({ text: 'ok', calls: [] }) } })
        if (fault === 'stream-exit') return process.exit(1)
        notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 1, outputTokens: 1 } } })
        notify('turn/completed', { turn: { id: turnId, status: 'completed' } })
      }
      if (fault === 'hold') { finishHeld = finish; return }
      if (input[0].text.includes('finish held') && finishHeld) {
        finishHeld()
        finishHeld = undefined
      }
      return finish()
    }
    default: send({ id, result: {} })
  }
})
