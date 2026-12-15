# Changelog

## Unreleased

- The server tells MCP clients its real version. It was hard-coded and still said 0.1.1 in 0.1.2 and
  0.1.3; it now comes from `package.json`.

## 0.1.3 — 2026-12-15

- `get_table_scopes` with a `table` no longer answers with an empty page while matching scopes follow.
  Nodes count every table of the contract towards the limit, so `eosio.token` `accounts` with a small
  limit could return nothing but `more` (the first entries are `stat` rows), which a model can read as
  "no data". The tool now reads on, up to 10 more requests of 1000 entries or 10 seconds; if it still
  found nothing, it says so in a `note`, or names the likely table when the name is not in the ABI.
- `more` can always be passed back as `lower_bound`. Nodes read a string of digits as a number, so
  continuing from a scope such as `111111111111` restarted the list near its beginning; `more` is now
  that name's numeric value.
- README: the Alcor testnet is in the "Tested on" list.
- `package-lock.json`: `hono` 4.13.27, `@hono/node-server` 2.1.12 and `cross-spawn` 7.1.2, which clears
  `npm audit`. They come with the MCP SDK's HTTP server and client, which this stdio server does not use.

## 0.1.2 — 2026-12-12

Helps smaller models read tables correctly. On 2026-12-12 a 7B model (`qwen2.5:7b-instruct`) on the
Alcor testnet asked for a table under a wrong name, and for real tables through secondary indexes
they don't have. The node answered with empty lists, not errors, and the model concluded there was
no data.

- `get_table_rows` and `get_table_scopes` check the table name against the contract's ABI first. An
  unknown name is refused with the contract's tables and, for a near miss, a "did you mean". The ABI
  is cached; it is fetched again once before a name is refused, in case a `setabi` added the table.
- An empty `get_table_rows` result carries a `hint` on what usually causes it: a secondary index
  that does not exist, bounds outside the data, or a scope without rows (with a pointer to
  `get_table_scopes`).
- An empty secondary-index read without bounds falls back to the primary index and returns its rows
  with a `note` (nodes answer an empty list when the index does not exist). `index_position` 0 is
  accepted as the primary key instead of being refused.
- `describe_contract` says that actions with a return value (getters such as a budget or a balance)
  are read with `call_readonly_action` rather than rebuilt from tables.
- `call_readonly_action`: `as` also takes a bare account (meaning `@active`), and a missing data field
  is reported as `data is missing "agent" (name)` with the fields the action takes, instead of
  WharfKit's encoding error.
- After an independent code review: `get_table_scopes` no longer refuses tables missing from the ABI
  (the node doesn't need it there; the ABI only explains an empty answer); `key_type` still goes with
  primary-index reads (it sets how bounds are read); an empty page with `more` is a page to continue,
  not "no data"; when the fallback finds the primary index empty too, the hint says the table is
  empty; a fallback page says its `next_key` is for the primary index; the "takes:" list includes
  base-struct fields; "did you mean" allows fewer edits for short names.
- `package-lock.json` carries the package version again (it still said 0.1.0).

## 0.1.1 — 2026-10-27

Security update of dependencies; no change in behaviour.

- `@modelcontextprotocol/sdk` 1.31.0 → 1.32.1 (GHSA-22jm-h49p-29qw, GHSA-6prh-2h8m-c8cw,
  GHSA-46jr-4wx8-v453, GHSA-rvq5-wwqv-78pq; these concern the SDK's HTTP transport and auth,
  which this stdio server does not use), `zod` 4.6.5 → 4.6.7 (GHSA-mrhx-c7xc-m3w5: memory
  exhaustion while validating oversized input, which applies to tool arguments). `npm audit`: 0.
- README: corrected the `claude mcp add` example, the SSH setup and the Hyperion example endpoint.

## 0.1.0 — 2026-10-23

First release.

- Read tools: `chain_info` (with consensus mode: Savanna or legacy), `get_account` (permissions
  with `linkauth` links), `get_balances`, `describe_contract` (actions, return types, Ricardian
  titles, tables), `get_table_rows`, `get_table_scopes`, `get_block`, `get_transaction`,
  `call_readonly_action` (read-only calls and permission-checked simulation with `as`).
- `prepare_transaction`: validates and dry-runs, returns the unsigned transaction and an ESR link
  that the wallet signs unchanged, so the returned transaction id is the id that lands on chain.
- `push_transaction` (optional): one key, one `actor@permission`, only the actions linked to that
  permission on chain; dry run before signing, inclusion confirmed after.
- `wait_for_transaction`: transaction-status API where the node has it, block scan otherwise;
  resumable within MCP clients' 60 s call limit.
- Requests paced (`ANTELOPE_MAX_RPS`, default 15) with retries on 429/503 and dropped connections.
- Tested on a private Spring 1.2.2 network, Vaulta, Telos, WAX and Jungle4.
