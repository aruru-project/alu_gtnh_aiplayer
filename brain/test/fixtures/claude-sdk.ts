// Wraps the real Claude Agent SDK so tests exercise its transport against the offline mock CLI.
import { delimiter, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { query as realQuery } from '@anthropic-ai/claude-agent-sdk'

const mockCli = fileURLToPath(new URL('./claude-cli.mjs', import.meta.url))
const nodeDir = dirname(process.execPath)

function withNodeOnPath(env: Record<string, string | undefined> | undefined) {
  const next = { ...(env ?? process.env) }
  const pathKey = Object.keys(next).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  const current = next[pathKey]
  next[pathKey] = current ? `${nodeDir}${delimiter}${current}` : nodeDir
  return next
}

export function query(params: Parameters<typeof realQuery>[0]) {
  return realQuery({
    ...params,
    options: { ...params.options, pathToClaudeCodeExecutable: mockCli, executable: 'node', env: withNodeOnPath(params.options?.env) },
  })
}
