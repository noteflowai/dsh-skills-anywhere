import { createHash } from 'node:crypto'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it } from 'vitest'
import { createSkillsAnywhereServer, openSkill, type SkillsAnywhereMcp } from '../src/mcp.ts'
import { readBundle } from '../src/skill-bundle.ts'
import { quietLogger, skillMarkdown, tempDir, writeFlatSkill, writeSkill } from './helpers.ts'

const open: { client: Client; mcp: SkillsAnywhereMcp }[] = []

afterEach(async () => {
  for (const entry of open.splice(0)) {
    await entry.client.close()
    await entry.mcp.close()
  }
})

async function harness() {
  const home = await tempDir('bundle-flat-home')
  const project = await tempDir('bundle-flat-project')
  await mkdir(join(project, '.git'))
  const root = join(home, '.claude', 'skills')
  await mkdir(root, { recursive: true })
  const mcp = createSkillsAnywhereServer({
    cwd: project,
    config: { home, dshHome: join(home, '.dsh'), sync: false },
    log: quietLogger(),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await mcp.server.connect(serverTransport)
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(clientTransport)
  open.push({ client, mcp })
  return { home, project, root, client, mcp }
}

function textOf(result: unknown): string {
  const content = (result as { content?: { text?: string }[] }).content ?? []
  return content.map(block => block.text ?? '').join('\n')
}

async function addSibling(root: string): Promise<void> {
  await writeFile(join(root, 'SKILL.md'), skillMarkdown('root-skill', 'A neighbouring skill', { body: 'SIBLING INSTRUCTIONS' }))
}

describe('bundle loads of single-file skills', () => {
  it('openSkill never delivers a neighbouring SKILL.md as the flat skill', async () => {
    const { root, mcp } = await harness()
    const file = await writeFlatSkill(root, 'flat-notes')
    await addSibling(root)
    const skill = (await mcp.refresh()).skills.find(entry => entry.name === 'flat-notes')!
    expect(skill).toMatchObject({ path: file, directory: root })

    const outcome = await openSkill(skill, true, true).then(
      opened => ({ opened, message: '' }),
      (error: Error) => ({ opened: undefined, message: error.message }),
    )
    expect(outcome.opened).toBeUndefined()
    expect(outcome.message).toContain('expected_sha256')
    expect(outcome.message).not.toContain('SIBLING INSTRUCTIONS')
    expect(outcome.message).not.toContain('Instructions for flat-notes.')
    expect(outcome.message).not.toContain(root)
  })

  it.each([true, false])('open_skill refuses bundle arguments without a receipt (sibling SKILL.md: %s)', async (sibling) => {
    const { home, project, root, client } = await harness()
    await writeFlatSkill(root, 'flat-notes')
    if (sibling) await addSibling(root)
    // With a sibling, use the digest that would match the directory bundle.
    const digest = sibling ? (await readBundle(root)).manifest.sha256 : '0'.repeat(64)

    for (const extra of [{ include_bundle: true }, { expected_bundle_sha256: digest }]) {
      const result = await client.callTool({ name: 'open_skill', arguments: { name: 'flat-notes', ...extra } })
      expect(result.isError).toBe(true)
      const everything = JSON.stringify(result)
      expect(textOf(result)).toContain('expected_sha256')
      expect(everything).not.toContain(home)
      expect(everything).not.toContain(project)
      expect(everything).not.toContain('SIBLING INSTRUCTIONS')
      expect(everything).not.toContain('Instructions for flat-notes.')
      expect(result.structuredContent ?? {}).not.toHaveProperty('receipt')
    }
  })

  it('still loads and pins the flat file itself without a bundle', async () => {
    const { root, client } = await harness()
    const file = await writeFlatSkill(root, 'flat-notes')
    await addSibling(root)
    const sha256 = createHash('sha256').update(await readFile(file)).digest('hex')

    for (const extra of [{}, { expected_sha256: sha256 }]) {
      const result = await client.callTool({ name: 'open_skill', arguments: { name: 'flat-notes', ...extra } })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toMatchObject({
        path: file, sha256, receipt: { skill_sha256: sha256, bundle_sha256: null },
      })
      expect(textOf(result)).toContain('Instructions for flat-notes.')
      expect(textOf(result)).not.toContain('SIBLING INSTRUCTIONS')
    }
  })

  it('keeps bundle loads for direct and symlinked SKILL.md directories', async () => {
    const { root, client, mcp } = await harness()
    await writeSkill(root, 'direct-skill')
    const elsewhere = await tempDir('bundle-flat-target')
    await writeSkill(elsewhere, 'linked-skill')
    const target = join(elsewhere, 'linked-skill')
    await symlink(target, join(root, 'linked-skill'), 'junction')

    for (const name of ['direct-skill', 'linked-skill']) {
      const first = await client.callTool({ name: 'open_skill', arguments: { name, include_bundle: true } })
      expect(first.isError).toBeFalsy()
      const digest = (first.structuredContent as { bundle: { sha256: string } }).bundle.sha256
      const pinned = await client.callTool({ name: 'open_skill', arguments: { name, expected_bundle_sha256: digest } })
      expect(pinned.isError).toBeFalsy()
      expect(pinned.structuredContent).toMatchObject({ receipt: { bundle_sha256: digest } })
    }

    // The file and its directory may be named through different sides of the link.
    const linked = (await mcp.refresh()).skills.find(entry => entry.name === 'linked-skill')!
    const opened = await openSkill({ ...linked, directory: target }, true, true)
    expect(opened?.content).toContain('Instructions for linked-skill.')
  })
})
