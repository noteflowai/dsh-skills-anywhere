import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveSource, syncSource, type ResolvedSource } from '../src/sources.ts'

const run = promisify(execFile)
const roots: string[] = []
const BODY = '---\nname: eol\ndescription: line endings\n---\n\nOne.\nTwo.\n'

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd })
  return stdout.trim()
}

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** An upstream with LF bytes and a HOME whose Git settings rewrite LF to CRLF (the Git for Windows default). */
async function fixture(): Promise<{ repo: string; sha: string; cache: string }> {
  const root = await mkdtemp(join(tmpdir(), 'sa-reclone-'))
  roots.push(root)
  const repo = join(root, 'repo')
  const home = join(root, 'home')
  await mkdir(repo, { recursive: true })
  await mkdir(home, { recursive: true })
  await writeFile(join(repo, 'SKILL.md'), BODY)
  await git(repo, 'init', '-q')
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-qm', 'one')
  const sha = await git(repo, 'rev-parse', 'HEAD')
  await writeFile(join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n')
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('XDG_CONFIG_HOME', home)
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(home, '.gitconfig'))
  return { repo, sha, cache: join(root, 'cache') }
}

/** What an earlier version left behind: a plain clone under the user's Git settings. */
async function oldCache(repo: string, source: ResolvedSource): Promise<string> {
  await mkdir(dirname(source.dir), { recursive: true })
  await run('git', ['clone', '-q', '--', repo, source.dir])
  const bytes = await readFile(join(source.dir, 'SKILL.md'), 'utf8')
  expect(bytes).toContain('\r\n')
  return bytes
}

async function commit(repo: string, body: string): Promise<string> {
  await writeFile(join(repo, 'SKILL.md'), body)
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-qm', 'next')
  return git(repo, 'rev-parse', 'HEAD')
}

async function leftovers(source: ResolvedSource): Promise<string[]> {
  const names = await readdir(dirname(source.dir))
  return names.filter(name => name.includes('.tmp-') || name.includes('.old-'))
}

async function localSetting(dir: string, key: string): Promise<string> {
  const { stdout } = await run('git', ['config', '--local', '--get', key], { cwd: dir })
  return stdout.trim()
}

describe('caches made before 0.19.3 are re-cloned once to the committed bytes', () => {
  it('re-clones a clean old cache on the next sync and delivers the committed LF bytes', async () => {
    const { repo, cache } = await fixture()
    const source = resolveSource(repo, cache)
    await oldCache(repo, source)
    const next = BODY.replace('Two.', 'Three.')
    const nextSha = await commit(repo, next)

    const log: string[] = []
    const synced = await syncSource(source, { log: message => log.push(message) })
    expect(synced.status, synced.error).toBe('updated')
    expect(synced.sha).toBe(nextSha)
    expect((await readFile(join(source.dir, 'SKILL.md'))).equals(Buffer.from(next))).toBe(true)
    expect(await localSetting(source.dir, 'core.autocrlf')).toBe('false')
    expect(await localSetting(source.dir, 'core.eol')).toBe('lf')
    expect(log).toContain(`skills-anywhere: re-cloned ${source.display} @ ${nextSha.slice(0, 12)} to keep committed line endings`)
    expect(await leftovers(source)).toEqual([])
  })

  it('migrates a pinned cache already at its ref, then reports unchanged without re-cloning again', async () => {
    const { repo, sha, cache } = await fixture()
    const source = resolveSource({ repo, ref: sha }, cache)
    await oldCache(repo, source)

    const first = await syncSource(source)
    expect(first, first.error).toMatchObject({ status: 'updated', sha })
    expect((await readFile(join(source.dir, 'SKILL.md'))).equals(Buffer.from(BODY))).toBe(true)

    const log: string[] = []
    const second = await syncSource(source, { log: message => log.push(message) })
    expect(second).toMatchObject({ status: 'unchanged', sha })
    expect(log.some(message => message.includes('re-cloned'))).toBe(false)
  })

  it('keeps a pinned old cache and its status when the re-clone fails', async () => {
    const { repo, sha, cache } = await fixture()
    const source = resolveSource({ repo, ref: sha }, cache)
    const before = await oldCache(repo, source)
    await rm(repo, { recursive: true, force: true })

    const log: string[] = []
    const synced = await syncSource(source, { log: message => log.push(message), timeoutMs: 20_000 })
    expect(synced).toMatchObject({ status: 'unchanged', sha })
    expect(await readFile(join(source.dir, 'SKILL.md'), 'utf8')).toBe(before)
    expect(log.some(message => message.startsWith(`skills-anywhere: re-clone of ${source.display} failed: `))).toBe(true)
    expect(await leftovers(source)).toEqual([])
  })

  it('leaves an old cache with an untracked file alone and names the manual step', async () => {
    const { repo, cache } = await fixture()
    const source = resolveSource(repo, cache)
    await oldCache(repo, source)
    const mine = join(source.dir, 'notes', 'mine.txt')
    await mkdir(dirname(mine), { recursive: true })
    await writeFile(mine, 'keep me\n')

    const log: string[] = []
    const synced = await syncSource(source, { log: message => log.push(message) })
    expect(synced.status, synced.error).toBe('unchanged')
    expect(await readFile(mine, 'utf8')).toBe('keep me\n')
    expect(log.some(message => message.includes('has local changes'))).toBe(true)
    expect(log.some(message => message.includes('re-cloned'))).toBe(false)
    await expect(localSetting(source.dir, 'core.autocrlf')).rejects.toThrow()
  })

  it('never re-clones a cache made by the current version', async () => {
    const { repo, cache } = await fixture()
    const source = resolveSource(repo, cache)
    expect((await syncSource(source)).status).toBe('cloned')
    const nextSha = await commit(repo, BODY.replace('Two.', 'Four.'))

    const log: string[] = []
    const synced = await syncSource(source, { log: message => log.push(message) })
    expect(synced).toMatchObject({ status: 'updated', sha: nextSha })
    expect(log.some(message => message.includes('re-clone'))).toBe(false)
    expect(log.some(message => message.includes('skills-anywhere: updated '))).toBe(true)
  })
})
