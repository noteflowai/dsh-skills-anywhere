import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import z from '@deepseek-ai/schemastery'
import { describe, expect, it } from 'vitest'
import * as Plugin from '../src/index.ts'
import { Config, readLive, resolveConfig } from '../src/config.ts'
import { liveSettings } from '../src/web.ts'
import { REPORT_PATH, type ReportView } from '../src/web-protocol.ts'
import { tempDir, writeSkill } from './helpers.ts'

/** A volatile config reference as `@deepseek-ai/cosmokit` builds it: same protocol symbol, updated in place by the Loader. */
function volatile<T>(initial: T): { get(): T; [key: symbol]: unknown; set(value: T): void } {
  let current = initial
  const write = Symbol.for('cosmokit.volatile.write')
  return Object.assign(Object.create(null) as object, {
    get: () => current,
    [write]: (value: T) => { current = value },
    set: (value: T) => { current = value },
  }) as never
}

/** dsh 0.3's settings service: no `installSection`, but `configure` for the plugin's own page policy. */
class FakeSettings03 extends Service {
  readonly policies: { auto?: boolean }[] = []
  constructor(ctx: Context) {
    super(ctx, 'settings')
  }

  configure(policy: { auto?: boolean }): () => void {
    this.policies.push(policy)
    return () => { this.policies.splice(this.policies.indexOf(policy), 1) }
  }
}

interface FetchRoute { readonly path: string; readonly fetch: (request: Request) => Promise<Response> }
class FakeConnection extends Service {
  readonly routes = new Map<string, FetchRoute>()
  constructor(ctx: Context) {
    super(ctx, 'connection')
  }

  get fetch() {
    return { register: (route: FetchRoute) => { this.routes.set(route.path, route); return async () => { this.routes.delete(route.path) } } }
  }

  async report(cwd: string): Promise<ReportView> {
    const route = this.routes.get(REPORT_PATH)!
    const response = await route.fetch(new Request(`http://127.0.0.1${REPORT_PATH}`, { method: 'POST', body: JSON.stringify({ cwd }) }))
    return ((await response.json()) as { value: ReportView }).value
  }
}

describe('volatile config (dsh 0.3)', () => {
  it('readLive unwraps a volatile reference and passes plain values through', () => {
    expect(readLive(volatile(['a']))).toEqual(['a'])
    expect(readLive(['b'])).toEqual(['b'])
    expect(readLive(undefined)).toBeUndefined()
    // A plain object that merely has a `get` function is not a reference.
    expect(readLive({ get: () => 1 } as never)).toHaveProperty('get')
  })

  it('resolveConfig and liveSettings read volatile fields', () => {
    const config = { catalog: volatile({ limit: 2, pin: ['a'], hide: [] }), excludeSkills: volatile(['x']) } as never
    const resolved = resolveConfig(config)
    expect(resolved.catalog.limit).toBe(2)
    expect([...resolved.catalog.pin]).toEqual(['a'])
    expect(resolved.excludeSkills).toEqual(['x'])
    expect(liveSettings(config)).toEqual({ catalog: { limit: 2, pin: ['a'], hide: [] }, excludeSkills: ['x'] })
  })

  it('marks exactly the editable fields volatile when the installed Schemastery supports it', () => {
    const dict = (Config as unknown as { dict: Record<string, { meta: { volatile?: boolean } }> }).dict
    const supported = typeof (z.number() as { volatile?: unknown }).volatile === 'function'
    for (const key of ['catalog', 'excludeSkills']) expect(dict[key]!.meta.volatile === true).toBe(supported)
    // Fields that need a remount are never volatile.
    for (const key of ['agents', 'sources', 'claudePlugins', 'ranks', 'watch']) expect(dict[key]!.meta.volatile).toBeFalsy()
  })

  it('applies a saved change to the running provider on loader/volatile-update', async () => {
    const home = await tempDir('home')
    const project = await tempDir('project')
    const root = join(home, '.codex', 'skills')
    await writeSkill(root, 'alpha', 'Alpha')
    await writeSkill(root, 'beta', 'Beta')
    const catalog = volatile({ limit: 1, pin: [] as string[], hide: [] as string[] })
    const excludeSkills = volatile([] as string[])
    const config = { home, dshHome: join(home, '.dsh'), watch: false, sync: false, catalog, excludeSkills }

    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    await ctx.plugin(FakeSettings03)
    await ctx.plugin(FakeConnection)
    // The Loader hands the plugin its already parsed config, references included.
    await ctx.plugin({ name: 'skills-anywhere-live', inject: Plugin.inject, apply: (inner: Context) => { Plugin.apply(inner, config as never) } })
    const settings = ctx.get('settings') as FakeSettings03
    const connection = ctx.get('connection') as FakeConnection

    // The plugin ships its own page, so the host must not generate one, and there is no installSection to call.
    expect(settings.policies).toEqual([{ auto: false }])

    const modelCatalog = async () => (await ctx.skills.list({ cwd: project })).filter(skill => skill.invocation.modelInvocable).map(skill => skill.name)
    expect(await modelCatalog()).toEqual(['alpha'])

    // The Loader commits the saved fields into the references, then emits the event.
    ;(catalog as unknown as { set(value: unknown): void }).set({ limit: 1, pin: ['beta'], hide: [] })
    ;(ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit('loader/volatile-update', [])
    const pinned = await connection.report(project)
    expect(pinned.catalog.pin).toEqual(['beta'])
    expect(pinned.skills.map(skill => [skill.name, skill.state])).toEqual([['alpha', 'hidden'], ['beta', 'visible']])
    expect(await modelCatalog()).toEqual(['beta'])

    ;(catalog as unknown as { set(value: unknown): void }).set({ limit: 0, pin: [], hide: ['beta'] })
    ;(excludeSkills as unknown as { set(value: unknown): void }).set(['alpha'])
    ;(ctx as unknown as { emit(event: string, ...args: unknown[]): void }).emit('loader/volatile-update', [])
    expect((await ctx.skills.list({ cwd: project })).map(skill => skill.name)).toEqual(['beta'])
    expect(await modelCatalog()).toEqual([])

    await ctx.fiber.dispose()
    expect(connection.routes.size).toBe(0)
  })
})
