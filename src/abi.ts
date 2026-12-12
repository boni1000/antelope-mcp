/**
 * Turn a contract ABI into a compact description an LLM can act on: every action with its
 * fields (struct types expanded), what it returns, its Ricardian title/summary, and every table
 * with its row fields. Pure functions — tested without a chain.
 */
/** A contract ABI as JSON, as returned by /v1/chain/get_abi. */
export type AbiJson = Record<string, any>

type Struct = { name: string; base?: string; fields: { name: string; type: string }[] }

const MAX_DEPTH = 2

/** Title and summary from a Ricardian contract's YAML-like header, if present. */
export function ricardianSummary(text: string | undefined): { title?: string; summary?: string } {
  if (!text) return {}
  const header = text.match(/^---\s*\n([\s\S]*?)\n---/)?.[1] ?? ''
  const field = (k: string) => header.match(new RegExp(`^${k}:\\s*['"]?(.+?)['"]?\\s*$`, 'm'))?.[1]
  const clean = (s?: string) => s?.replace(/\{\{[^}]*\}\}/g, '…').trim()
  return { title: clean(field('title')), summary: clean(field('summary')) }
}

export function describeAbi(abi: AbiJson) {
  const structs = new Map<string, Struct>((abi.structs ?? []).map((s: any) => [s.name, s]))
  const aliases = new Map<string, string>((abi.types ?? []).map((t: any) => [t.new_type_name, t.type]))
  const variants = new Map<string, string[]>((abi.variants ?? []).map((v: any) => [v.name, v.types]))

  const resolve = (type: string): string => {
    let t = type
    for (let i = 0; i < 10 && aliases.has(t.replace(/[?\[\]$]+$/, '')); i++) {
      const base = t.replace(/[?\[\]$]+$/, '')
      t = aliases.get(base)! + t.slice(base.length)
    }
    return t
  }

  // Fields of a struct, with nested structs expanded to MAX_DEPTH and base structs flattened.
  const fields = (name: string, depth = 0): Record<string, unknown> => {
    const s = structs.get(name)
    if (!s) return {}
    const out: Record<string, unknown> = s.base ? fields(s.base, depth) : {}
    for (const f of s.fields) {
      const t = resolve(f.type)
      const base = t.replace(/[?\[\]$]+$/, '')
      const suffix = t.slice(base.length)
      if (structs.has(base) && depth < MAX_DEPTH) out[f.name] = suffix ? { [`${suffix}of`]: fields(base, depth + 1) } : fields(base, depth + 1)
      else if (variants.has(base)) out[f.name] = `one of ${variants.get(base)!.join(' | ')}${suffix}`
      else out[f.name] = t
    }
    return out
  }

  const results = new Map<string, string>((abi.action_results ?? []).map((r: any) => [r.name, r.result_type]))
  const ricardian = new Map<string, string>((abi.actions ?? []).map((a: any) => [a.name, a.ricardian_contract]))

  const actions = (abi.actions ?? []).map((a: any) => {
    const { title, summary } = ricardianSummary(ricardian.get(a.name))
    const ret = results.get(a.name)
    return {
      name: a.name,
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      fields: fields(a.type),
      ...(ret ? { returns: structs.has(resolve(ret)) ? fields(resolve(ret)) : resolve(ret) } : {}),
    }
  })

  const tables = (abi.tables ?? []).map((t: any) => ({
    name: t.name,
    row: fields(t.type),
    ...(t.key_names?.length ? { keys: t.key_names } : {}),
  }))

  return { actions, tables, ...(abi.ricardian_clauses?.length ? { clauses: abi.ricardian_clauses.map((c: any) => c.id) } : {}) }
}

/** Edit distance between two short names (table names are at most 12 characters). */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = cur
    }
  }
  return row[b.length]
}

/**
 * Why a table read failed before it reached the node: `table` is not one of the contract's tables.
 * Returns null when the table exists. Nodes answer a query on a missing table with an empty list
 * whenever a secondary index is given, which models read as "no data", so the server checks first.
 */
export function unknownTable(contract: string, tables: string[], table: string): string | null {
  if (tables.includes(table)) return null
  if (!tables.length) return `contract ${contract} has no tables`
  // A near miss: few edits for the name's length (1 per 3 characters, at least 1), or the same stem
  // of 4+ characters (request/requests, policy/policies). Short names thus don't match everything.
  const prefix = (a: string, b: string) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i }
  const near = tables
    .map((t) => ({ t, d: distance(t, table) }))
    .filter(({ t, d }) => d <= Math.max(1, Math.floor(table.length / 3)) || prefix(t, table) >= 4)
    .sort((x, y) => x.d - y.d)[0]?.t
  return `table "${table}" is not in ${contract}'s ABI.${near ? ` Did you mean "${near}"?` : ''} Its tables: ${tables.join(', ')}`
}

/** The field an action's data lacks, from WharfKit's encoding error ("… non-optional type: name (root.agent)"). */
export function missingField(message: string): { field: string; type: string } | null {
  const m = message.match(/Found undefined for non-optional type: (\S+) \(root\.([\w.]+)\)/)
  return m ? { field: m[2], type: m[1] } : null
}

/** What an empty table read usually means, so that a model does not conclude "there is no data". */
export function emptyRowsHint(p: {
  contract: string
  scope?: string
  lower_bound?: string
  upper_bound?: string
  index_position?: number
  primaryAlsoEmpty?: boolean
}): string {
  const scope = p.scope ?? p.contract
  if (p.primaryAlsoEmpty)
    return `Neither secondary index ${p.index_position} nor the primary index has rows: the table is empty in scope ${scope}; get_table_scopes lists the scopes that hold rows.`
  const parts: string[] = []
  if (p.index_position && p.index_position >= 2)
    parts.push(`Secondary index ${p.index_position} returned nothing. Nodes answer an empty list, not an error, when the table has no such index or key_type does not match it: read the primary index (leave out index_position) to check.`)
  if (p.lower_bound || p.upper_bound)
    parts.push('No rows between the bounds given. Bounds are key values: account names for name keys, decimal numbers for integer keys.')
  if (scope !== p.contract)
    parts.push(`Scope ${scope} holds no rows of this table; get_table_scopes lists the scopes that do.`)
  if (!parts.length)
    parts.push(`The table is empty in scope ${scope}; get_table_scopes lists the scopes that hold rows.`)
  return parts.join(' ')
}
