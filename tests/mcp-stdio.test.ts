import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport as LegacyTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { expect, it } from 'vitest'
import { tempDir } from './helpers.ts'
import { readBundle } from '../src/skill-bundle.ts'

async function fixture() {
  const directory = await tempDir('mcp-wire')
  const skill = join(directory, '.claude', 'skills', 'incident', 'SKILL.md')
  await mkdir(join(directory, '.git'))
  await mkdir(join(directory, '.claude', 'skills', 'incident'), { recursive: true })
  const content = '---\nname: incident\ndescription: Inspect incident records.\n---\nOriginal instructions.\n'
  await writeFile(skill, content)
  const entry = join(directory, 'server.mjs')
  await writeFile(entry, [
    `import { runStdio } from ${JSON.stringify(new URL('../src/mcp.ts', import.meta.url).href)};`,
    `await runStdio(${JSON.stringify({ cwd: directory, cacheMs: 60_000, config: { home: directory, dshHome: join(directory, '.dsh'), sync: false } })});`,
  ].join('\n'))
  return { directory, skill, entry, content }
}

it.each(['v1', 'v2-legacy', 'v2-auto', 'v2-modern'] as const)(
  '%s exchanges tools and resources over a real stdio process',
  async mode => {
    const { directory, entry, skill, content } = await fixture()
    const params = { command: process.execPath, args: ['--experimental-transform-types', entry], cwd: directory }
    const modern = mode === 'v2-modern' || mode === 'v2-auto'
    const client = mode === 'v1'
      ? new LegacyClient({ name: 'legacy-check', version: '1' })
      : new Client({ name: 'v2-check', version: '1' }, {
          versionNegotiation: {
            mode: mode === 'v2-modern' ? { pin: '2026-07-28' } : mode === 'v2-auto' ? 'auto' : 'legacy',
          },
        })
    const transport = mode === 'v1' ? new LegacyTransport(params) : new StdioClientTransport(params)
    try {
      await client.connect(transport)
      if (client instanceof Client) expect(client.getProtocolEra()).toBe(modern ? 'modern' : 'legacy')
      const tools = (await client.listTools()).tools.map(tool => tool.name).toSorted()
      expect(tools).toEqual(['find_skills', 'list_skills', 'open_skill'])
      const found = await client.callTool({ name: 'find_skills', arguments: { query: 'incident' } })
      expect(found.structuredContent).toMatchObject({ matches: [{ name: 'incident' }] })
      expect((await client.listResources()).resources.map(resource => resource.uri)).toEqual(['skill://incident'])
      expect((await client.readResource({ uri: 'skill://incident' })).contents).toHaveLength(1)
      const args = { name: 'incident', expected_sha256: createHash('sha256').update(content).digest('hex') }
      expect((await client.callTool({ name: 'open_skill', arguments: args })).isError).toBeFalsy()
      const resource = join(directory, '.claude', 'skills', 'incident', 'resource.txt')
      await writeFile(resource, 'reviewed resource')
      const reviewed = (await readBundle(join(directory, '.claude', 'skills', 'incident'))).manifest
      const bundleArgs = { ...args, expected_bundle_sha256: reviewed.sha256 }
      expect((await client.callTool({ name: 'open_skill', arguments: bundleArgs })).isError).toBeFalsy()
      await writeFile(resource, 'changed resource')
      const bundleChanged = await client.callTool({ name: 'open_skill', arguments: bundleArgs })
      expect(bundleChanged.isError).toBe(true)
      expect(JSON.stringify(bundleChanged)).not.toContain('Original instructions.')
      await writeFile(skill, content + 'CHANGED BODY')
      const changed = await client.callTool({ name: 'open_skill', arguments: args })
      expect(changed.isError).toBe(true)
      expect(JSON.stringify(changed)).not.toContain('CHANGED BODY')
      await writeFile(skill, '---\nname: incident\ndescription: Disabled.\ndisable-model-invocation: true\n---\nSECRET BODY\n')
      expect((await client.callTool({ name: 'open_skill', arguments: { name: 'incident' } })).isError).toBe(true)
      await expect(client.readResource({ uri: 'skill://incident' })).rejects.toThrow(/disabled/)
    } finally {
      await client.close()
      await transport.close()
    }
  },
)

it('answers initialize after a discovery probe on the same connection', async () => {
  const { entry, directory } = await fixture()
  const child = spawn(process.execPath, ['--experimental-transform-types', entry], { cwd: directory })
  let output = ''
  child.stdout.on('data', bytes => { output += String(bytes) })
  const send = (message: object): void => { child.stdin.write(`${JSON.stringify(message)}\n`) }
  const reply = async (id: number): Promise<Record<string, unknown>> => {
    for (;;) {
      const line = output.split('\n').slice(0, -1).find(text => (JSON.parse(text) as { id?: number }).id === id)
      if (line !== undefined) return JSON.parse(line) as Record<string, unknown>
      if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode} before answering request ${id}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'probe', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    } } })
    expect(await reply(1)).toHaveProperty('result')
    send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } })
    expect(await reply(2)).toHaveProperty('result')
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })
    expect(await reply(3)).toHaveProperty('result.tools')
    const ended = new Promise<number | null>(resolve => { child.once('exit', resolve) })
    child.stdin.end()
    expect(await ended).toBe(0)
  } finally {
    if (child.exitCode === null) child.kill()
  }
})

it('exits on stdin EOF even before a protocol opening', async () => {
  const { entry, directory } = await fixture()
  const child = spawn(process.execPath, ['--experimental-transform-types', entry], { cwd: directory })
  let output = ''
  child.stdout.on('data', bytes => { output += String(bytes) })
  try {
    const ended = new Promise<number | null>((resolve, reject) => {
      child.once('exit', resolve)
      child.once('error', reject)
    })
    child.stdin.end()
    expect(await ended).toBe(0)
    expect(output).toBe('')
  } finally {
    if (child.exitCode === null) child.kill()
  }
})
