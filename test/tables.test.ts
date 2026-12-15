import { Name, UInt64 } from '@wharfkit/antelope'
import { describe, expect, it } from 'vitest'
import { dataErrorText, tableRows, tableScopes } from '../src/read.js'

/** A chain stub: answer(body, n) gives the node's reply to the n-th request; abi() serves the table names. */
function stub(opts: {
  tables: string[]
  tablesAfterRefresh?: string[]
  answer?: (body: any, n: number) => any
  abiThrows?: boolean
  actions?: any[]
  structs?: any[]
}) {
  const calls: { path: string; body: any }[] = []
  const chain: any = {
    rpc: async (path: string, body: any) => {
      calls.push({ path, body })
      return opts.answer ? opts.answer(body, calls.length) : { rows: [], more: false }
    },
    abi: async (_account: string, refresh = false) => {
      if (opts.abiThrows) throw new Error('account c has no contract')
      const t = refresh && opts.tablesAfterRefresh ? opts.tablesAfterRefresh : opts.tables
      return { tables: t.map((name) => ({ name })), actions: opts.actions ?? [], structs: opts.structs ?? [] }
    },
  }
  return { chain, calls }
}

const P = { contract: 'c', table: 'requests', limit: 20 }
const empty = { rows: [], more: false }

describe('tableRows', () => {
  it('falls back to the primary index when a secondary index without bounds is empty', async () => {
    const { chain, calls } = stub({ tables: ['requests'], answer: (b) => (b.index_position ? empty : { rows: [{ id: 1 }], more: false }) })
    const res: any = await tableRows(chain, { ...P, index_position: 2, key_type: 'sha256' })
    expect(res.rows).toEqual([{ id: 1 }])
    expect(res.note).toMatch(/^Secondary index 2 returned nothing/)
    expect(calls).toHaveLength(2)
    expect(calls[0].body).toMatchObject({ index_position: 2, key_type: 'sha256' })
    expect(calls[1].body.index_position).toBeUndefined()
    expect(calls[1].body.key_type).toBeUndefined()
  })

  it('says the table is empty when the secondary and primary reads are both empty', async () => {
    const { chain } = stub({ tables: ['requests'] })
    const res: any = await tableRows(chain, { ...P, index_position: 2, key_type: 'i64' })
    expect(res.hint).toMatch(/^Neither secondary index 2 nor the primary index has rows/)
    expect(res.note).toBeUndefined()
  })

  it('does not fall back when bounds are given', async () => {
    const { chain, calls } = stub({ tables: ['requests'] })
    const res: any = await tableRows(chain, { ...P, index_position: 2, key_type: 'i64', lower_bound: '5' })
    expect(calls).toHaveLength(1)
    expect(res.hint).toContain('Secondary index 2 returned nothing')
    expect(res.hint).toContain('between the bounds')
  })

  it('keeps key_type on primary reads, where it tells the node how to read the bounds', async () => {
    const { chain, calls } = stub({ tables: ['accounts'], answer: () => ({ rows: [{ a: 1 }], more: false }) })
    await tableRows(chain, { contract: 'c', table: 'accounts', limit: 20, key_type: 'name', lower_bound: '123451234512' })
    expect(calls[0].body).toMatchObject({ key_type: 'name', lower_bound: '123451234512' })
    expect(calls[0].body.index_position).toBeUndefined()
  })

  it('returns an empty page with more as a page to continue, with no fallback or hint', async () => {
    const { chain, calls } = stub({ tables: ['requests'], answer: () => ({ rows: [], more: true, next_key: 'k' }) })
    const res: any = await tableRows(chain, { ...P, index_position: 2, key_type: 'i64' })
    expect(res).toEqual({ rows: [], more: true, next_key: 'k' })
    expect(calls).toHaveLength(1)
  })

  it('says that a fallback page continues on the primary index', async () => {
    const { chain } = stub({ tables: ['requests'], answer: (b) => (b.index_position ? empty : { rows: [{ id: 1 }], more: true, next_key: 'n' }) })
    const res: any = await tableRows(chain, { ...P, index_position: 3, key_type: 'i64' })
    expect(res.next_key).toBe('n')
    expect(res.note).toContain('page on without index_position')
  })

  it('accepts a table that only a refreshed ABI has', async () => {
    const { chain } = stub({ tables: ['config'], tablesAfterRefresh: ['config', 'requests'], answer: () => ({ rows: [{ id: 1 }], more: false }) })
    await expect(tableRows(chain, P)).resolves.toMatchObject({ rows: [{ id: 1 }] })
  })

  it('refuses an unknown table before asking the node', async () => {
    const { chain, calls } = stub({ tables: ['requests', 'domains'] })
    await expect(tableRows(chain, { ...P, table: 'request' })).rejects.toThrow('Did you mean "requests"?')
    expect(calls).toHaveLength(0)
  })
})

describe('tableScopes', () => {
  const rows = { rows: [{ scope: 's', table: 'raw', count: 3 }], more: '' }

  it('lists the scopes of a table that is missing from the ABI', async () => {
    const { chain } = stub({ tables: ['config'], answer: () => rows })
    expect(await tableScopes(chain, { contract: 'c', table: 'raw', limit: 20 })).toEqual({ scopes: [{ scope: 's', table: 'raw', rows: 3 }], more: undefined })
  })

  it('works for an account without an ABI', async () => {
    const { chain } = stub({ tables: [], abiThrows: true, answer: () => rows })
    expect((await tableScopes(chain, { contract: 'c', table: 'raw', limit: 20 })).scopes).toHaveLength(1)
    const none = stub({ tables: [], abiThrows: true, answer: () => ({ rows: [], more: '' }) })
    expect(await tableScopes(none.chain, { contract: 'c', table: 'raw', limit: 20 })).toEqual({ scopes: [], more: undefined })
  })

  it('explains an empty answer for a name that is not in the ABI', async () => {
    const { chain } = stub({ tables: ['requests'], answer: () => ({ rows: [], more: '' }) })
    const res: any = await tableScopes(chain, { contract: 'c', table: 'request', limit: 20 })
    expect(res.scopes).toEqual([])
    expect(res.hint).toContain('Did you mean "requests"?')
  })

  /** Pages like Spring's: entries sorted by scope and table, and every entry counts towards the limit, matching or not. */
  const num = (s: string) => (/^\d+$/.test(s) ? BigInt(s) : BigInt(Name.from(s).value.toString()))
  const node = (entries: [scope: string, table: string][]) => (b: any) => {
    const sorted = [...entries].sort((x, y) => (num(x[0] + '.') < num(y[0] + '.') ? -1 : 1))
    const rest = sorted.filter(([s]) => !b.lower_bound || num(s + '.') >= num(b.lower_bound))
    return {
      rows: rest.slice(0, b.limit).filter(([, t]) => !b.table || t === b.table).map(([scope, table]) => ({ scope, table, count: 1 })),
      more: rest[b.limit]?.[0] ?? '',
    }
  }
  const stats = (n: number): [string, string][] => Array.from({ length: n }, (_, i) => [String(Name.from(UInt64.from(i + 1))), 'stat'])

  it('reads on when the first entries belong to other tables', async () => {
    const { chain, calls } = stub({ tables: ['accounts', 'stat'], answer: node([...stats(3), ['alice', 'accounts'], ['bob', 'accounts']]) })
    const res: any = await tableScopes(chain, { contract: 'c', table: 'accounts', limit: 3 })
    expect(res).toEqual({ scopes: [{ scope: 'alice', table: 'accounts', rows: 1 }, { scope: 'bob', table: 'accounts', rows: 1 }], more: undefined })
    expect(calls.map((c) => [c.body.limit, c.body.lower_bound])).toEqual([[3, undefined], [1000, 'alice']])
  })

  it('keeps to the limit after reading on, and continues without gaps or repeats', async () => {
    const names = ['alice', 'bob', 'carol', 'dave', 'erin']
    const { chain } = stub({ tables: ['accounts'], answer: node([...stats(2), ...names.map((s): [string, string] => [s, 'accounts'])]) })
    const seen: string[] = []
    let lower: string | undefined
    for (let i = 0; i < 5; i++) {
      const res: any = await tableScopes(chain, { contract: 'c', table: 'accounts', limit: 2, lower_bound: lower })
      expect(res.scopes.length).toBeLessThanOrEqual(2)
      seen.push(...res.scopes.map((s: any) => s.scope))
      if (!(lower = res.more)) break
    }
    expect(seen).toEqual(names)
  })

  it('gives a scope of digits as a number to continue from, as nodes would misread the name', async () => {
    const names = ['1111', '111111111111', '2222', 'alice']
    const { chain } = stub({ tables: ['accounts'], answer: node(names.map((s): [string, string] => [s, 'accounts'])) })
    const first: any = await tableScopes(chain, { contract: 'c', table: 'accounts', limit: 1 })
    expect(first.more).toBe(Name.from('111111111111').value.toString())
    const second: any = await tableScopes(chain, { contract: 'c', table: 'accounts', limit: 1, lower_bound: first.more })
    expect(second.scopes[0].scope).toBe('111111111111')
  })

  it('stops after a capped number of requests and says the list goes on', async () => {
    const { chain, calls } = stub({ tables: ['accounts'], answer: node([...stats(20_000), ['alice', 'accounts']]) })
    const res: any = await tableScopes(chain, { contract: 'c', table: 'accounts', limit: 20 })
    expect(calls).toHaveLength(11)
    expect(res.scopes).toEqual([])
    expect(res.more).toBeTruthy()
    expect(res.note).toContain('call again with lower_bound')
  })

  it('names the likely table instead of suggesting to read on, when the name is not in the ABI', async () => {
    const { chain } = stub({ tables: ['accounts'], answer: node([...stats(20_000), ['alice', 'accounts']]) })
    const res: any = await tableScopes(chain, { contract: 'c', table: 'account', limit: 20 })
    expect(res.hint).toContain('Did you mean "accounts"?')
    expect(res.note).toBeUndefined()
    expect(res.more).toBeTruthy()
  })

  it('does not loop when the node makes no progress, and does not read on without a table', async () => {
    const stuck = stub({ tables: ['accounts'], answer: () => ({ rows: [], more: 'alice' }) })
    const res: any = await tableScopes(stuck.chain, { contract: 'c', table: 'accounts', limit: 20 })
    expect(stuck.calls).toHaveLength(2)
    expect(res.note).toBeTruthy()
    const all = stub({ tables: [], answer: () => ({ rows: [], more: 'alice' }) })
    expect(await tableScopes(all.chain, { contract: 'c', limit: 20 })).toEqual({ scopes: [], more: 'alice' })
    expect(all.calls).toHaveLength(1)
  })
})

describe('dataErrorText', () => {
  const encoding = new Error('Encoding error at root<setcfg>.agent<name>: Found undefined for non-optional type: name (root.agent)')

  it('lists the fields of the action, base struct fields first', async () => {
    const { chain } = stub({
      tables: [],
      actions: [{ name: 'setcfg', type: 'setcfg' }],
      structs: [
        { name: 'cfgbase', base: '', fields: [{ name: 'agent', type: 'name' }] },
        { name: 'setcfg', base: 'cfgbase', fields: [{ name: 'note', type: 'string' }] },
      ],
    })
    expect(await dataErrorText(chain, 'c', 'setcfg', encoding)).toBe('data is missing "agent" (name). c::setcfg takes: agent (name), note (string)')
  })

  it('keeps the short text without an ABI, and ignores other errors', async () => {
    const { chain } = stub({ tables: [], abiThrows: true })
    expect(await dataErrorText(chain, 'c', 'setcfg', encoding)).toBe('data is missing "agent" (name).')
    expect(await dataErrorText(chain, 'c', 'setcfg', new Error('assertion failure'))).toBeNull()
  })
})
