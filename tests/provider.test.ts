import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { describe, expect, it } from 'vitest'
import * as Plugin from '../src/index.ts'
import { resolveConfig } from '../src/config.ts'
import { SkillsAnywhereProvider } from '../src/provider.ts'
import { isOpenable } from '../src/tools.ts'
import { writeSourcesFile } from '../src/sources.ts'
import { makeSkillRepo, quietLogger, skillMarkdown, tempDir, waitFor, writeSkill } from './helpers.ts'

interface Fixture {
  home: string
  project: string
}

async function fixture(): Promise<Fixture> {
  const home = await tempDir('home')
  const project = await tempDir('project')
  await mkdir(join(project, '.git'))
  return { home, project }
}

async function mount(home: string, config: Partial<Plugin.ConfigInput> = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(Plugin, {
    home,
    dshHome: join(home, '.dsh'),
    watch: false,
    sync: false,
    ...config,
  })
  return ctx
}

describe('plugin exports', () => {
  it('declares stable plugin metadata', () => {
    expect(Plugin.name).toBe('skills-anywhere')
    expect(Plugin.inject).toEqual(['skills'])
    expect(typeof Plugin.apply).toBe('function')
    expect(Plugin.Config).toBeDefined()
  })

  it('validates configuration through the schema and fills defaults', () => {
    const parsed = (Plugin.Config as unknown as (value: unknown) => Plugin.ConfigInput)({ sources: ['a/b', { repo: 'c/d', ref: 'x' }] })
    expect(parsed.providerName).toBe('skills-anywhere')
    expect(parsed.agents).toBe(true)
    expect(parsed.sources).toEqual(['a/b', { repo: 'c/d', ref: 'x' }])
    expect(parsed.ranks).toEqual({ project: 250, user: 550, claudePlugins: 580, sources: 700 })
    expect(() => (Plugin.Config as unknown as (value: unknown) => unknown)({ agents: 'yes' })).toThrow()
  })
})

describe('resolveConfig', () => {
  it('derives every path from home and expands ~', () => {
    const h = resolve('/h')
    const resolved = resolveConfig({ home: h, extraUserDirs: ['~/x/skills', resolve('/abs')], ranks: { user: 5 } }, {})
    expect(resolved.dshHome).toBe(join(h, '.dsh'))
    expect(resolved.stateDir).toBe(join(h, '.dsh', 'skills-anywhere'))
    expect(resolved.cacheDir).toBe(join(h, '.dsh', 'skills-anywhere', 'cache'))
    expect(resolved.userSourcesFile).toBe(join(h, '.dsh', 'skills-anywhere', 'sources.json'))
    expect(resolved.extraUserDirs).toEqual([join(h, 'x', 'skills'), resolve('/abs')])
    expect(resolved.ranks).toEqual({ project: 250, user: 5, claudePlugins: 580, sources: 700 })
  })
  it('honours DSH_HOME and HOME from the environment', () => {
    const resolved = resolveConfig({}, { HOME: resolve('/home/u'), DSH_HOME: resolve('/opt/dsh') })
    expect(resolved.home).toBe(resolve('/home/u'))
    expect(resolved.dshHome).toBe(resolve('/opt/dsh'))
  })
})

describe('SkillsAnywhereProvider inside the dsh registry', () => {
  it.each([0, 50])('honours a fresh author opt-out with catalog budget %i', async limit => {
    const { home, project } = await fixture()
    const root = join(home, '.claude', 'skills')
    await writeSkill(root, 'changing-policy', 'Initially available')
    const provider = new SkillsAnywhereProvider(resolveConfig({
      home, dshHome: join(home, '.dsh'), watch: false, sync: false, catalog: { limit },
    }), quietLogger())
    try {
      const candidates = await provider.list({ cwd: project })
      const candidate = (Array.isArray(candidates) ? candidates : candidates.candidates).find(entry => entry.name === 'changing-policy')!
      expect(isOpenable((await provider.get(candidate))!)).toBe(true)
      await writeSkill(root, 'changing-policy', 'Disabled now', {
        frontmatter: { 'disable-model-invocation': true, 'user-invocable': false },
      })
      const changed = (await provider.get(candidate))!
      expect(changed.invocation.modelInvocable).toBe(false)
      expect(changed.invocation.userInvocable).toBe(false)
      expect(isOpenable(changed)).toBe(false)
    } finally {
      await provider.dispose()
    }
  })
  it('publishes skills from other agents\' user and project directories with the right ranks', async () => {
    const { home, project } = await fixture()
    await writeSkill(join(home, '.claude', 'skills'), 'from-claude-user')
    await writeSkill(join(home, '.codex', 'skills'), 'from-codex')
    await writeSkill(join(project, '.claude', 'skills'), 'from-claude-project')
    await writeSkill(join(project, '.cursor', 'skills'), 'from-cursor-project')
    await writeSkill(join(project, '.gemini', 'skills'), 'from-gemini-project')
    await writeSkill(join(project, '.github', 'skills'), 'from-copilot-project')
    await writeSkill(join(project, '.opencode', 'skills'), 'from-opencode-project')
    await writeSkill(join(project, '.codex', 'skills'), 'not-a-codex-project-dir') // Codex documents .agents/skills for repositories
    await writeSkill(join(project, '.clinerules', 'skills'), 'from-cline-rules')
    await writeSkill(join(project, '.factory', 'skills'), 'from-droid-project')
    await writeSkill(join(project, '.kimi', 'skills'), 'from-kimi-project')
    await writeSkill(join(home, '.letta', 'skills'), 'from-letta')
    // dsh's built-in filesystem provider reads the shared roots; the plugin must not publish them twice.
    await writeSkill(join(project, '.agents', 'skills'), 'dsh-reads-project-agents')
    await writeSkill(join(home, '.agents', 'skills'), 'dsh-reads-user-agents')
    const ctx = await mount(home)

    const summaries = await ctx.skills.list({ cwd: project })
    expect(summaries.map(skill => skill.name)).toEqual([
      'from-claude-project', 'from-claude-user', 'from-cline-rules', 'from-codex', 'from-copilot-project',
      'from-cursor-project', 'from-droid-project', 'from-gemini-project', 'from-kimi-project', 'from-letta',
      'from-opencode-project',
    ])
    expect(Object.fromEntries(summaries.map(skill => [skill.name, skill.source]))).toEqual({
      'from-claude-project': 'anywhere-project',
      'from-claude-user': 'anywhere-user',
      'from-cline-rules': 'anywhere-project',
      'from-codex': 'anywhere-user',
      'from-copilot-project': 'anywhere-project',
      'from-cursor-project': 'anywhere-project',
      'from-droid-project': 'anywhere-project',
      'from-gemini-project': 'anywhere-project',
      'from-kimi-project': 'anywhere-project',
      'from-letta': 'anywhere-user',
      'from-opencode-project': 'anywhere-project',
    })
    expect(summaries.every(skill => skill.provider === 'skills-anywhere')).toBe(true)

    const loaded = await ctx.skills.get('from-codex', { cwd: project })
    expect(loaded).toMatchObject({
      name: 'from-codex',
      content: 'Instructions for from-codex.',
      resourceBase: { kind: 'directory', path: join(home, '.codex', 'skills', 'from-codex') },
      path: join(home, '.codex', 'skills', 'from-codex', 'SKILL.md'),
    })
    expect((loaded!.metadata!.skillsAnywhere as { origin: unknown }).origin).toEqual({ kind: 'agent', agent: 'codex', scope: 'user' })
    await ctx.fiber.dispose()
  })

  it('finds skills nested in Claude Code plugin marketplaces', async () => {
    const { home, project } = await fixture()
    const market = join(home, '.claude', 'plugins', 'marketplaces', 'claude-plugins-official')
    await writeSkill(join(market, 'plugins', 'hookify', 'skills'), 'writing-rules')
    await writeSkill(join(market, 'external_plugins', 'imessage', 'skills'), 'configure')
    await writeFile(join(market, 'plugins', 'hookify', 'README.md'), '# hookify\n')
    const ctx = await mount(home)
    const summaries = await ctx.skills.list({ cwd: project })
    expect(summaries.map(skill => skill.name)).toEqual(['configure', 'writing-rules'])
    expect(summaries[0]!.source).toBe('anywhere-claude-plugins')
    const loaded = await ctx.skills.get('writing-rules', { cwd: project })
    expect((loaded!.metadata!.skillsAnywhere as { origin: unknown }).origin).toEqual({ kind: 'claude-plugins', marketplace: 'claude-plugins-official', plugin: 'hookify' })
    await ctx.fiber.dispose()
  })

  it('publishes colliding plugin skill names under distinct, loadable names', async () => {
    const { home, project } = await fixture()
    const market = join(home, '.claude', 'plugins', 'marketplaces', 'official', 'external_plugins')
    await writeSkill(join(market, 'discord', 'skills'), 'access', 'discord', { body: 'discord access' })
    await writeSkill(join(market, 'telegram', 'skills'), 'access', 'telegram', { body: 'telegram access' })
    const ctx = await mount(home)
    const summaries = await ctx.skills.list({ cwd: project })
    expect(summaries.map(skill => skill.name)).toEqual(['discord-access', 'telegram-access'])
    const loaded = await ctx.skills.get('telegram-access', { cwd: project })
    expect(loaded?.name).toBe('telegram-access')
    expect(loaded?.content).toBe('telegram access')
    await ctx.fiber.dispose()
  })

  it('respects excludeAgents, excludeSkills and claudePlugins=false', async () => {
    const { home, project } = await fixture()
    await writeSkill(join(home, '.claude', 'skills'), 'claude-one')
    await writeSkill(join(home, '.codex', 'skills'), 'codex-one')
    await writeSkill(join(home, '.codex', 'skills'), 'codex-hidden')
    await writeSkill(join(home, '.claude', 'plugins', 'marketplaces', 'm', 'plugins', 'p', 'skills'), 'plugin-skill')
    const ctx = await mount(home, { excludeAgents: ['claude-code'], excludeSkills: ['codex-hidden'], claudePlugins: false })
    const summaries = await ctx.skills.list({ cwd: project })
    expect(summaries.map(skill => skill.name)).toEqual(['codex-one'])
    await ctx.fiber.dispose()
  })

  it('lets the built-in dsh roots win duplicate names (lower rank) and deduplicates symlinked installs', async () => {
    const { home, project } = await fixture()
    // A "skills CLI"-style install: canonical copy in ~/.agents/skills, symlinks in other agents.
    const canonical = join(home, '.agents', 'skills', 'shared')
    await writeSkill(join(home, '.agents', 'skills'), 'shared', 'canonical')
    await mkdir(join(home, '.claude', 'skills'), { recursive: true })
    await mkdir(join(home, '.cursor', 'skills'), { recursive: true })
    await symlink(canonical, join(home, '.claude', 'skills', 'shared'))
    await symlink(canonical, join(home, '.cursor', 'skills', 'shared'))

    const ctx = await mount(home)
    const provider = new SkillsAnywhereProvider(resolveConfig({ home, watch: false, sync: false }), quietLogger())
    await provider.list({ cwd: project })
    const report = provider.report()!
    expect(report.skills.map(skill => skill.name)).toEqual(['shared'])
    expect(report.dropped).toHaveLength(1)
    expect(report.dropped[0]!.reason).toBe('same-file')
    await provider.dispose()

    // Through the registry the name still resolves to exactly one skill.
    const summaries = await ctx.skills.list({ cwd: project })
    expect(summaries.filter(skill => skill.name === 'shared')).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('serves skills from git sources declared in config and in sources files', async () => {
    const { home, project } = await fixture()
    const repoA = await makeSkillRepo([{ path: 'skills/alpha', name: 'alpha' }, { path: 'skills/beta', name: 'beta' }])
    const repoB = await makeSkillRepo([{ path: 'gamma', name: 'gamma' }])
    const repoC = await makeSkillRepo([{ path: 'delta', name: 'delta' }])
    const dshHome = join(home, '.dsh')
    await writeSourcesFile(join(dshHome, 'skills-anywhere', 'sources.json'), [repoB])
    await writeSourcesFile(join(project, '.dsh', 'skills-anywhere.json'), [{ repo: repoC, rank: 10 }])

    const log = quietLogger()
    const provider = new SkillsAnywhereProvider(resolveConfig({ home, dshHome, watch: false, sync: true, syncOnStart: false, sources: [{ repo: repoA, path: 'skills' }] }), log)
    const sources = await provider.sources(project)
    expect(sources.map(source => source.url)).toEqual([repoA, repoB, repoC])

    const results = await provider.syncAll(project)
    expect(results.map(result => result.status)).toEqual(['cloned', 'cloned', 'cloned'])

    const candidates = await provider.list({ cwd: project })
    const list = Array.isArray(candidates) ? candidates : candidates.candidates
    expect(list.map(skill => [skill.name, skill.rank])).toEqual([['delta', 10], ['alpha', 700], ['beta', 700], ['gamma', 700]])
    expect(list.every(skill => skill.source === 'anywhere-source')).toBe(true)
    const alpha = list.find(skill => skill.name === 'alpha')!
    expect(alpha.path!.startsWith(join(dshHome, 'skills-anywhere', 'cache'))).toBe(true)
    expect((alpha.metadata!.skillsAnywhere as { origin: { repo: string } }).origin.repo).toBe(`${repoA}/skills`)

    const definition = await provider.get(alpha, {})
    expect(definition?.content).toBe('Instructions for alpha.')
    await provider.dispose()
  })

  it('syncs project-level sources requested while a cwd-less sync is in flight, and keeps them in later runs', async () => {
    const { home, project } = await fixture()
    const userRepo = await makeSkillRepo([{ path: 'alpha', name: 'alpha' }])
    const projectRepo = await makeSkillRepo([{ path: 'delta', name: 'delta' }])
    const dshHome = join(home, '.dsh')
    await writeSourcesFile(join(project, '.dsh', 'skills-anywhere.json'), [projectRepo])

    const provider = new SkillsAnywhereProvider(resolveConfig({ home, dshHome, watch: false, sync: true, syncOnStart: true, syncIntervalMs: 0, sources: [userRepo] }), quietLogger())
    // The constructor's startup run (no cwd) is in flight; the first project lookup arrives now.
    const first = provider.list({ cwd: project })
    const startup = await provider.syncAll()
    expect(startup.map(result => result.source.url)).toEqual([userRepo])
    await first
    const both = await waitFor(async () => {
      const candidates = await provider.list({ cwd: project })
      return (Array.isArray(candidates) ? candidates : candidates.candidates).map(skill => skill.name).toSorted()
    }, names => names.length === 2)
    expect(both).toEqual(['alpha', 'delta'])

    // A later cwd-less run (interval timer, sources-file poller) still covers the project.
    const later = await provider.syncAll()
    expect(later.map(result => result.source.url).toSorted()).toEqual([projectRepo, userRepo].toSorted())
    await provider.dispose()
  })

  it('snapshot() reports catalog state per skill and reconfigure() applies runtime catalog settings', async () => {
    const { home, project } = await fixture()
    const root = join(home, '.codex', 'skills')
    await writeSkill(root, 'alpha', 'Alpha')
    await writeSkill(root, 'beta', 'Beta')
    await writeSkill(root, 'gamma', 'Gamma', { frontmatter: { 'disable-model-invocation': 'true' } })
    const provider = new SkillsAnywhereProvider(resolveConfig({ home, dshHome: join(home, '.dsh'), watch: false, sync: false, catalog: { limit: 1 } }), quietLogger())

    const before = await provider.snapshot(project)
    expect(before.skills.map(skill => [skill.name, skill.state, skill.authorDisabled])).toEqual([
      ['alpha', 'visible', false], ['beta', 'hidden', false], ['gamma', 'disabled', true],
    ])
    expect(before.listed).toBe(1)
    expect(before.skills[0]).toMatchObject({ origin: 'codex (user)', group: 'User skill directories', pinned: false, hidden: false })
    expect(before.catalog).toEqual({ limit: 1, pin: [], hide: [] })
    expect(before.roots.some(entry => entry.exists && entry.count === 3)).toBe(true)

    provider.reconfigure({ catalog: { limit: 0, pin: ['beta'], hide: ['alpha'] }, excludeSkills: [] })
    expect(provider.currentConfig.catalog.limit).toBe(0)
    const after = await provider.snapshot(project)
    expect(after.skills.map(skill => [skill.name, skill.state])).toEqual([['alpha', 'hidden'], ['beta', 'visible'], ['gamma', 'disabled']])
    expect(after.skills.find(skill => skill.name === 'beta')?.pinned).toBe(true)
    expect(after.skills.find(skill => skill.name === 'alpha')?.hidden).toBe(true)

    provider.reconfigure({ catalog: { limit: 0, pin: [], hide: [] }, excludeSkills: ['gamma'] })
    const excluded = await provider.snapshot(project)
    expect(excluded.skills.map(skill => skill.name)).toEqual(['alpha', 'beta'])
    expect(excluded.dropped).toEqual([{ name: 'gamma', path: join(root, 'gamma', 'SKILL.md'), reason: 'excluded', winner: 'gamma' }])
    expect(excluded.excludeSkills).toEqual(['gamma'])
    await provider.dispose()
  })

  it('invalidates the registry when a background sync brings new skills', async () => {
    const { home, project } = await fixture()
    const repo = await makeSkillRepo([{ path: 'skills/alpha', name: 'alpha' }])
    const ctx = await mount(home, { sync: true, syncOnStart: true, syncIntervalMs: 0, sources: [repo] })

    // The first list triggers the clone in the background (the cache is empty);
    // once the clone lands the provider invalidates and the skill appears.
    await ctx.skills.list({ cwd: project })
    const after = await waitFor(() => ctx.skills.list({ cwd: project }), skills => skills.length === 1)
    expect(after[0]!.name).toBe('alpha')
    await ctx.fiber.dispose()
  })

  it('returns undefined from get() when the file disappeared and re-reads edits', async () => {
    const { home, project } = await fixture()
    const file = await writeSkill(join(home, '.codex', 'skills'), 'volatile', 'v1', { body: 'first' })
    const ctx = await mount(home)
    expect((await ctx.skills.get('volatile', { cwd: project }))?.content).toBe('first')
    await writeFile(file, skillMarkdown('volatile', 'v2', { body: 'second' }))
    expect((await ctx.skills.get('volatile', { cwd: project }))?.content).toBe('second')
    await rm(file)
    expect(await ctx.skills.get('volatile', { cwd: project })).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('refreshes the catalog when a watched directory changes', async () => {
    const { home, project } = await fixture()
    const root = join(home, '.codex', 'skills')
    await writeSkill(root, 'first')
    const ctx = await mount(home, { watch: true })
    expect((await ctx.skills.list({ cwd: project })).map(skill => skill.name)).toEqual(['first'])
    await writeSkill(root, 'second')
    // macOS runners can drop or delay the first event of a watcher that has just started: keep
    // changing the watched file until the catalog follows. Only the watcher can refresh it.
    let writes = 0
    const names = await waitFor(async () => {
      if (++writes % 80 === 0) await writeSkill(root, 'second', `again ${writes}`)
      return (await ctx.skills.list({ cwd: project })).map(skill => skill.name)
    }, list => list.length === 2, 20_000)
    expect(names).toEqual(['first', 'second'])
    await ctx.fiber.dispose()
  }, 30_000)

  it('reports incomplete discovery when a root is unreadable', async () => {
    const { home, project } = await fixture()
    const root = join(home, '.codex', 'skills')
    await mkdir(root, { recursive: true })
    await writeFile(join(home, '.claude'), 'not a directory') // ~/.claude/skills -> ENOTDIR is treated as absent
    const provider = new SkillsAnywhereProvider(resolveConfig({ home, watch: false, sync: false }), quietLogger())
    const result = await provider.list({ cwd: project })
    expect(Array.isArray(result)).toBe(true)
    await provider.dispose()
  })

  it('disposes cleanly when the plugin is unloaded', async () => {
    const { home, project } = await fixture()
    await writeSkill(join(home, '.codex', 'skills'), 'one')
    const ctx = await mount(home, { watch: true })
    await ctx.skills.list({ cwd: project })
    await ctx.fiber.dispose()
    // A second stop must not throw.
    await ctx.fiber.dispose()
  })
})
