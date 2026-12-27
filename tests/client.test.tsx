import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SkillsAnywhereCard, apply, inject, reportShows, scopeFromForm } from '../src/client/index.tsx'
import { en, fill, zh, type DictKey } from '../src/client/locale.ts'
import { SETTINGS_NAMESPACE, type CatalogSettings, type ReportView } from '../src/web-protocol.ts'

const t = (key: DictKey): string => en[key]

function scopeWith(status: 'loading' | 'ready' | 'unavailable', value?: CatalogSettings, writable = true) {
  const snapshot = { status, value, user: {}, revision: 3, writable }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: async () => {},
  }
}

const report: ReportView = {
  skills: [],
  dropped: [],
  invalid: [],
  roots: [],
  complete: true,
  catalog: { limit: 50, pin: [], hide: [] },
  excludeSkills: [],
  listed: 0,
}

describe('client plugin', () => {
  function hostWith(hasSettingsScope: boolean) {
    const registered: { name: string; key: string; locale?: string; face?: Record<string, unknown> }[] = []
    const dictionaries: string[] = []
    const effects: (() => void)[] = []
    const waited: string[][] = []
    const base = {
      effect: (callback: () => () => void) => { effects.push(callback()) },
      slots: {
        inject: (_name: string, callback: () => () => void) => { effects.push(callback()) },
        register: (options: { name: string; key: string; locale?: string; inject?: () => Record<string, unknown> }) => {
          registered.push({ name: options.name, key: options.key, ...(options.locale !== undefined ? { locale: options.locale } : {}), ...(options.inject !== undefined ? { face: options.inject() } : {}) })
          return () => {}
        },
      },
      locale: { register: (ns: string) => { dictionaries.push(ns); return () => {} } },
    }
    const settingsScope = { bind: (spec: { namespace: string }) => { expect(spec.namespace).toBe(SETTINGS_NAMESPACE); return scopeWith('ready') } }
    const ctx = {
      ...base,
      // Like Cordis: the callback runs only once every named service exists.
      inject: (deps: string[], callback: (child: unknown) => void) => {
        waited.push(deps)
        if (hasSettingsScope && deps.includes('settingsScope')) callback({ ...base, settingsScope })
      },
    }
    return { ctx: ctx as unknown as Parameters<typeof apply>[0], registered, dictionaries, waited }
  }

  it('activates without the settings scope service, so a host that lacks it can still start', () => {
    expect(inject).toEqual(['slots', 'locale'])
    const { ctx, registered, dictionaries, waited } = hostWith(false)
    expect(() => apply(ctx)).not.toThrow()
    expect(waited).toEqual([['slots', 'locale', 'settingsScope'], ['slots', 'locale', 'configForms']])
    expect(dictionaries).toEqual(['skills-anywhere'])
    expect(registered).toHaveLength(0)
  })

  it('registers one settings card keyed by the namespace when the settings scope exists', () => {
    const { ctx, registered, dictionaries } = hostWith(true)
    apply(ctx)
    expect(dictionaries).toEqual(['skills-anywhere'])
    expect(registered).toHaveLength(1)
    expect(registered[0]).toMatchObject({ name: 'settings.plugin.item', key: SETTINGS_NAMESPACE, locale: 'skills-anywhere' })
    expect(typeof registered[0]!.face?.fetchReport).toBe('function')
    expect(registered[0]!.face?.scope).toBeDefined()
  })

  it('renders nothing until the namespace is ready, then a collapsed card with the title', () => {
    const fetchReport = async () => report
    expect(renderToStaticMarkup(<SkillsAnywhereCard t={t} scope={scopeWith('loading')} fetchReport={fetchReport} />)).toBe('')
    expect(renderToStaticMarkup(<SkillsAnywhereCard t={t} scope={scopeWith('unavailable')} fetchReport={fetchReport} />)).toBe('')
    const html = renderToStaticMarkup(<SkillsAnywhereCard t={t} scope={scopeWith('ready', { catalog: { limit: 50, pin: [], hide: [] }, excludeSkills: [] })} fetchReport={fetchReport} />)
    expect(html).toContain('<li')
    expect(html).toContain('Skills Anywhere')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('Catalog budget')
  })

  describe('dsh 0.3 configuration forms', () => {
    function formHost(options: { served: boolean }) {
      const registered: { name: string; key: string; locale?: string; face?: Record<string, unknown> }[] = []
      const waited: string[][] = []
      const gets: string[] = []
      const mutations: unknown[][] = []
      let snapshot: { status: 'ready'; value: Record<string, unknown>; user: unknown; revision: number; writable: boolean } = { status: 'ready', value: { catalog: { limit: 7, pin: ['a'], hide: [] }, excludeSkills: ['x'] }, user: {}, revision: 4, writable: true }
      let accept = true
      const form = {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        mutate: async (ops: unknown[], revision?: number) => { mutations.push([ops, revision]); return accept },
      }
      const effects: (() => void)[] = []
      const base = {
        effect: (callback: () => () => void) => { effects.push(callback()) },
        slots: {
          inject: (_name: string, callback: () => () => void) => callback(),
          register: (opts: { name: string; key: string; locale?: string; inject?: () => Record<string, unknown> }) => {
            registered.push({ name: opts.name, key: opts.key, ...(opts.locale !== undefined ? { locale: opts.locale } : {}), ...(opts.inject !== undefined ? { face: opts.inject() } : {}) })
            return () => {}
          },
        },
        locale: { register: () => () => {} },
        configForms: {
          get: (id: string) => { gets.push(id); return form },
          whileServed: (_namespaces: string[], register: () => () => void) => (options.served ? register() : () => {}),
        },
      }
      const ctx = {
        ...base,
        inject: (deps: string[], callback: (child: unknown) => void) => {
          waited.push(deps)
          if (deps.includes('configForms')) callback(base)
        },
      }
      return {
        ctx: ctx as unknown as Parameters<typeof apply>[0], registered, waited, gets, mutations,
        change: (value: Record<string, unknown>) => { snapshot = { ...snapshot, value } },
        refuse: () => { accept = false },
      }
    }

    it('registers the card on the plugin page, keyed by the package name, while the host serves the entry', () => {
      const { ctx, registered, waited, gets } = formHost({ served: true })
      apply(ctx)
      expect(waited).toContainEqual(['slots', 'locale', 'configForms'])
      expect(gets).toEqual([SETTINGS_NAMESPACE])
      expect(registered).toHaveLength(1)
      expect(registered[0]).toMatchObject({ name: 'plugins.bundle.config', key: 'dsh-skills-anywhere', locale: 'skills-anywhere' })
      expect(registered[0]!.face?.variant).toBe('section')
      expect(typeof registered[0]!.face?.fetchReport).toBe('function')
    })

    it('registers nothing while the host does not serve the entry', () => {
      const { ctx, registered } = formHost({ served: false })
      apply(ctx)
      expect(registered).toHaveLength(0)
    })

    it('adapts the form: stable snapshots with defaults filled in, mutations with the revision, refusal as an error', async () => {
      const { ctx, registered, mutations, refuse, change } = formHost({ served: true })
      apply(ctx)
      const scope = registered[0]!.face!.scope as ReturnType<typeof scopeFromForm>
      const first = scope.getSnapshot()
      expect(scope.getSnapshot()).toBe(first)
      expect(first).toMatchObject({ status: 'ready', revision: 4, writable: true, value: { catalog: { limit: 7, pin: ['a'], hide: [] }, excludeSkills: ['x'] } })
      change({})
      expect(scope.getSnapshot().value).toEqual({ catalog: { limit: 50, pin: [], hide: [] }, excludeSkills: [] })

      const ops = [{ op: 'set' as const, path: ['catalog', 'limit'], value: 3 }]
      await scope.mutate(ops, 4)
      expect(mutations).toEqual([[ops, 4]])
      refuse()
      await expect(scope.mutate(ops, 4)).rejects.toThrow('refused')
    })

    it('reportShows tells a report that has applied the saved settings from a stale one', () => {
      const saved = { catalog: { limit: 1, pin: ['b', 'a'], hide: [] }, excludeSkills: ['x'] }
      expect(reportShows({ ...report, catalog: { limit: 1, pin: ['a', 'b'], hide: [] }, excludeSkills: ['x'] }, saved)).toBe(true)
      expect(reportShows({ ...report, catalog: { limit: 1, pin: ['a'], hide: [] }, excludeSkills: ['x'] }, saved)).toBe(false)
      expect(reportShows({ ...report, catalog: { limit: 50, pin: ['a', 'b'], hide: [] }, excludeSkills: ['x'] }, saved)).toBe(false)
      expect(reportShows({ ...report, catalog: { limit: 1, pin: ['a', 'b'], hide: [] }, excludeSkills: [] }, saved)).toBe(false)
      expect(reportShows(report, {})).toBe(true)
    })

    it('renders the section variant as an open div, not a list row', () => {
      const html = renderToStaticMarkup(<SkillsAnywhereCard t={t} variant="section" scope={scopeWith('ready', { catalog: { limit: 50, pin: [], hide: [] }, excludeSkills: [] })} fetchReport={async () => report} />)
      expect(html.startsWith('<div')).toBe(true)
      expect(html).not.toContain('<li style')
      expect(html).toContain('aria-expanded="true"')
      expect(html).toContain('Catalog budget')
    })
  })

  it('ships complete English and Chinese dictionaries', () => {
    expect(Object.keys(zh).toSorted()).toEqual(Object.keys(en).toSorted())
    expect(fill(en.summary, { listed: 3, total: 10 })).toBe('3 of 10 skills listed for the model')
    expect(fill(zh.renamedFrom, { name: 'access' })).toBe('原名 access')
  })
})
