import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveSource, syncSource } from '../src/sources.ts'

const run = promisify(execFile)
const roots: string[] = []

async function git(cwd: string, ...args: string[]): Promise<void> {
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd })
}

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('synced sources keep the committed bytes', () => {
  // Git for Windows ships core.autocrlf=true, which rewrites LF to CRLF on checkout.
  it.each([['no attributes', undefined], ['text=auto', '* text=auto\n']])('ignores a global autocrlf setting (%s)', async (_, attributes) => {
    const root = await mkdtemp(join(tmpdir(), 'sa-eol-'))
    roots.push(root)
    const repo = join(root, 'repo')
    const home = join(root, 'home')
    await mkdir(repo, { recursive: true })
    await mkdir(home, { recursive: true })
    const body = '---\nname: eol\ndescription: line endings\n---\n\nOne.\nTwo.\n'
    await writeFile(join(repo, 'SKILL.md'), body)
    if (attributes !== undefined) await writeFile(join(repo, '.gitattributes'), attributes)
    await git(repo, 'init', '-q')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-qm', 'one')

    await writeFile(join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n\teol = crlf\n')
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('XDG_CONFIG_HOME', home)

    const source = resolveSource(repo, join(root, 'cache'))
    const synced = await syncSource(source)
    expect(synced.status, synced.error).toBe('cloned')
    expect(await readFile(join(source.dir, 'SKILL.md'), 'utf8')).toBe(body)
  })

  it('keeps updating a cache an earlier version checked out with CRLF', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sa-eol-old-'))
    roots.push(root)
    const repo = join(root, 'repo')
    const home = join(root, 'home')
    await mkdir(repo, { recursive: true })
    await mkdir(home, { recursive: true })
    await writeFile(join(repo, 'SKILL.md'), 'One.\nTwo.\n')
    await git(repo, 'init', '-q')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-qm', 'one')
    await writeFile(join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n')
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('XDG_CONFIG_HOME', home)

    const source = resolveSource(repo, join(root, 'cache'))
    await mkdir(join(root, 'cache'), { recursive: true })
    // What an earlier version did: a plain clone under the user's Git settings.
    await run('git', ['clone', '-q', '--', repo, source.dir])
    const skill = join(source.dir, 'SKILL.md')
    expect(await readFile(skill, 'utf8')).toContain('\r\n')
    const later = new Date(Date.now() + 60_000)
    await utimes(skill, later, later)

    await writeFile(join(repo, 'SKILL.md'), 'One.\nThree.\n')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-qm', 'two')
    const synced = await syncSource(source)
    expect(synced.status, synced.error).toBe('updated')
    expect(await readFile(skill, 'utf8')).toContain('Three.')
  })
})
