// In-process stand-in for the SDK stream. The caller controls the next result and when it arrives.
import { randomUUID } from 'node:crypto'

export const queries: { id: string; closed: boolean; cwd: string; persistSession: boolean }[] = []
export const stream = {
  beforeResult: (): void | Promise<void> => {},
  value: (): unknown => ({ text: 'ok', calls: [] }),
}

export function query({ options }: { options: { cwd: string; persistSession: boolean; resume?: string } }) {
  const state = { id: options.resume ?? randomUUID(), closed: false, cwd: options.cwd, persistSession: options.persistSession }
  queries.push(state)
  return {
    accountInfo: async () => ({ apiProvider: 'firstParty', subscriptionType: 'pro' }),
    next: async () => {
      await stream.beforeResult()
      return { done: false, value: { type: 'result', subtype: 'success', session_id: state.id,
        structured_output: stream.value(), usage: { input_tokens: 1, output_tokens: 1 } } }
    },
    close: () => { state.closed = true },
  }
}
