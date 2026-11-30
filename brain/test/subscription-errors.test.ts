import assert from 'node:assert/strict'
import { test } from 'node:test'
import { claudeResultError } from '../src/llm/claude-workers.ts'
import { codexRpcError } from '../src/llm/codex-server.ts'

test('both subscription backends signal context compaction from structured and older text-only failures', () => {
  for (const error of [
    claudeResultError({ subtype: 'error_during_execution', terminal_reason: 'prompt_too_long', errors: [] }),
    claudeResultError({ subtype: 'success', terminal_reason: 'blocking_limit', result: 'Action required' }),
    claudeResultError({ subtype: 'success', terminal_reason: 'rapid_refill_breaker', result: 'Action required' }),
    claudeResultError({ subtype: 'success', result: 'Prompt is too long' }, 'invalid_request'),
    codexRpcError({ message: 'Request rejected', codexErrorInfo: 'contextWindowExceeded' }),
    codexRpcError({ message: 'Your input exceeds the context window of this model.' }),
  ]) {
    assert.equal(error.kind, 'context_length')
    assert.equal(error.retryable, false)
  }
})

test('overload and temporary transport failures enter backoff, exhausted subscriptions and invalid requests stop', () => {
  for (const [error, kind] of [
    [claudeResultError({ subtype: 'success', result: 'API Error: 529 overloaded' }), 'overloaded'],
    [claudeResultError({ subtype: 'success', result: 'Request failed', api_error_status: 503 }), 'overloaded'],
    [claudeResultError({ subtype: 'error_during_execution', errors: [] }, 'overloaded'), 'overloaded'],
    [claudeResultError({ subtype: 'error_during_execution', terminal_reason: 'api_error', errors: [] }), 'server'],
    [codexRpcError({ message: 'Unavailable', codexErrorInfo: 'serverOverloaded' }), 'overloaded'],
    [codexRpcError({ message: 'Disconnected', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } }), 'network'],
    [codexRpcError({ message: 'Throttled', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }), 'rate_limit'],
  ] as const) {
    assert.equal(error.kind, kind)
    assert.equal(error.retryable, true)
  }
  for (const [error, kind] of [
    [claudeResultError({ subtype: 'success', result: 'Usage limit reached', api_error_status: 429 }), 'rate_limit'],
    [claudeResultError({ subtype: 'success', terminal_reason: 'api_error', result: 'Invalid model', api_error_status: 400 }), 'bad_request'],
    [codexRpcError({ message: 'No more requests', codexErrorInfo: 'usageLimitExceeded' }), 'rate_limit'],
    [codexRpcError({ message: 'Invalid config', code: -32602 }), 'bad_request'],
  ] as const) {
    assert.equal(error.kind, kind)
    assert.equal(error.retryable, false)
  }
})
