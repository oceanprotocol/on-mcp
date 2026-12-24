// indexingQueryHelpers.ts
//
// Pure, network-free helpers for the DHT indexing-discovery and query tools:
//
//   * searchIndexingNodes  — selects the best node from a `findIndexingProviders` result.
//   * queryAssets / queryOrders / queryTags / queryOwners / queryStats / queryEscrowEvents /
//     queryAccessLists — turn plain flag objects into the typed request objects ocean.js
//     expects.
//
// Kept free of any I/O (no network, no libp2p, no output) so it can be unit-tested with
// fabricated inputs. The tool layer maps MCP arguments onto the flag shapes below, then calls
// the matching build*Query; results are returned to the client as JSON.

import type {
  AssetsQuery,
  OrdersQuery,
  TagsQuery,
  OwnersQuery,
  StatsQuery,
  EscrowEventsQuery,
  AccessListsQuery,
  EscrowEventType,
  IndexingProviderMatch
} from '@oceanprotocol/lib'

// ---------------------------------------------------------------------------
// Flag shapes (the plain intermediate each query maps onto)
// ---------------------------------------------------------------------------

export interface AssetsQueryFlags {
  chain?: string // comma-separated chain ids
  text?: string // free-text search
  owner?: string // comma-separated owner addresses
  type?: string // dataset | algorithm (comma-separated allowed)
  tag?: string // comma-separated tags
  sort?: string // created | orders | price | tokenSymbol | relevance
  sortOrder?: string // asc | desc
  page?: string
  size?: string
  query?: string // raw JSON AssetsQuery (escape hatch)
}

export interface OrdersQueryFlags {
  consumer?: string
  payer?: string
  did?: string // comma-separated dids
  datatoken?: string // comma-separated datatoken addresses
  page?: string
  size?: string
  query?: string
}

export interface TagsQueryFlags {
  chain?: string
  owner?: string
  type?: string
  by?: string // assets | orders
  size?: string
  query?: string
}

export interface OwnersQueryFlags {
  chain?: string
  type?: string
  by?: string // assets | orders
  size?: string
  query?: string
}

export interface StatsQueryFlags {
  chain?: string // comma-separated chain ids
  owner?: string // comma-separated owner addresses
  type?: string // dataset | algorithm
  query?: string
}

export interface EscrowEventsQueryFlags {
  chain?: string // a single chain id (the escrow filter takes one, not a list)
  eventType?: string // Auth | Lock | ReLock | Claimed | Canceled | Deposit | Withdraw | ...
  payer?: string
  payee?: string
  token?: string
  provider?: string
  contract?: string
  jobId?: string
  txId?: string
  reclaimable?: boolean // presence => filter reclaimable === true
  sortOrder?: string // asc | desc (always sorts by block)
  page?: string
  size?: string
  query?: string
}

export interface AccessListsQueryFlags {
  chain?: string // comma-separated chain ids
  wallet?: string // the lists that hold this wallet
  contract?: string // comma-separated access-list contract addresses
  page?: string
  size?: string
  query?: string
}

// ---------------------------------------------------------------------------
// Scalar parsers (throw a clear, user-facing Error on bad input)
// ---------------------------------------------------------------------------

/** Split a comma-separated list, trimming and dropping empties. "" / undefined -> []. */
export function parseList(value?: string): string[] {
  if (!value) return []
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

/** Comma-separated chain ids -> number[]; every entry must be a positive integer. */
export function parseChainIds(value?: string): number[] {
  return parseList(value).map((raw) => {
    const n = Number(raw)
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`Invalid chain id "${raw}": must be a positive integer.`)
    }
    return n
  })
}

/** Comma-separated asset types, each dataset|algorithm. */
export function parseTypes(value?: string): ('dataset' | 'algorithm')[] {
  return parseList(value).map((raw) => {
    const t = raw.toLowerCase()
    if (t !== 'dataset' && t !== 'algorithm') {
      throw new Error(`Invalid type "${raw}": use "dataset" or "algorithm".`)
    }
    return t as 'dataset' | 'algorithm'
  })
}

/** A positive integer flag (page/size), or undefined when absent. */
export function parseCount(value: string | undefined, label: string): number | undefined {
  if (value === undefined || value === '') return undefined
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${label} "${value}": must be a positive integer.`)
  }
  return n
}

/** Parse a raw JSON flag into an object, with the flag name in any error. */
export function parseJsonObject(value: string, label: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch (e) {
    throw new Error(`${label} is not valid JSON: ${(e as Error).message}`, {
      cause: e
    })
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object.`)
  }
  return parsed as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Flags -> typed request objects
// ---------------------------------------------------------------------------

export function buildAssetsQuery(flags: AssetsQueryFlags): AssetsQuery {
  // Raw escape hatch: the whole request is taken verbatim from `query`, convenience flags
  // are ignored (predictable, no merge ambiguity).
  if (flags.query) return parseJsonObject(flags.query, 'query') as AssetsQuery

  const filter: AssetsQuery['filter'] = {}
  const chainIds = parseChainIds(flags.chain)
  if (chainIds.length) filter.chainIds = chainIds
  if (flags.text) filter.text = flags.text
  const owners = parseList(flags.owner)
  if (owners.length) filter.owners = owners
  const types = parseTypes(flags.type)
  if (types.length) filter.types = types
  const tags = parseList(flags.tag)
  if (tags.length) filter.tags = tags

  const request: AssetsQuery = {}
  if (Object.keys(filter).length) request.filter = filter

  if (flags.sort) {
    const by = flags.sort as NonNullable<AssetsQuery['sort']>['by']
    const allowed = ['created', 'orders', 'price', 'tokenSymbol', 'relevance']
    if (!allowed.includes(by)) {
      throw new Error(`Invalid sort "${flags.sort}": use one of ${allowed.join(', ')}.`)
    }
    const order = flags.sortOrder
    if (order && order !== 'asc' && order !== 'desc') {
      throw new Error(`Invalid sortOrder "${order}": use "asc" or "desc".`)
    }
    request.sort = { by, ...(order ? { order: order as 'asc' | 'desc' } : {}) }
  }

  const page = parseCount(flags.page, 'page')
  if (page !== undefined) request.page = page
  const size = parseCount(flags.size, 'size')
  if (size !== undefined) request.size = size
  return request
}

export function buildOrdersQuery(flags: OrdersQueryFlags): OrdersQuery {
  if (flags.query) {
    return parseJsonObject(flags.query, 'query') as unknown as OrdersQuery
  }

  // The node's orders item requires exactly one of consumer / payer as the account.
  if (flags.consumer && flags.payer) {
    throw new Error('queryOrders: pass only one of consumer / payer, not both.')
  }
  if (!flags.consumer && !flags.payer) {
    throw new Error(
      'queryOrders needs an account: pass consumer <address> or payer <address> ' +
        '(or query <json> for the full request).'
    )
  }
  const filter: OrdersQuery['filter'] = flags.consumer
    ? { consumer: flags.consumer }
    : { payer: flags.payer as string }

  const dids = parseList(flags.did)
  if (dids.length) filter.dids = dids
  const datatokens = parseList(flags.datatoken)
  if (datatokens.length) filter.datatokenAddresses = datatokens

  const request: OrdersQuery = { filter }
  const page = parseCount(flags.page, 'page')
  if (page !== undefined) request.page = page
  const size = parseCount(flags.size, 'size')
  if (size !== undefined) request.size = size
  return request
}

export function buildTagsQuery(flags: TagsQueryFlags): TagsQuery {
  if (flags.query) return parseJsonObject(flags.query, 'query') as TagsQuery

  const filter: TagsQuery['filter'] = {}
  const chainIds = parseChainIds(flags.chain)
  if (chainIds.length) filter.chainIds = chainIds
  const owners = parseList(flags.owner)
  if (owners.length) filter.owners = owners
  const types = parseTypes(flags.type)
  if (types.length) filter.types = types

  const request: TagsQuery = {}
  if (Object.keys(filter).length) request.filter = filter
  if (flags.by) request.by = assertBy(flags.by)
  const size = parseCount(flags.size, 'size')
  if (size !== undefined) request.size = size
  return request
}

export function buildOwnersQuery(flags: OwnersQueryFlags): OwnersQuery {
  if (flags.query) return parseJsonObject(flags.query, 'query') as OwnersQuery

  const filter: OwnersQuery['filter'] = {}
  const chainIds = parseChainIds(flags.chain)
  if (chainIds.length) filter.chainIds = chainIds
  const types = parseTypes(flags.type)
  if (types.length) filter.types = types

  const request: OwnersQuery = {}
  if (Object.keys(filter).length) request.filter = filter
  if (flags.by) request.by = assertBy(flags.by)
  const size = parseCount(flags.size, 'size')
  if (size !== undefined) request.size = size
  return request
}

function assertBy(value: string): 'assets' | 'orders' {
  if (value !== 'assets' && value !== 'orders') {
    throw new Error(`Invalid by "${value}": use "assets" or "orders".`)
  }
  return value
}

/** A single positive-integer chain id (the escrow-events filter takes one, not a list). */
export function parseSingleChainId(value: string): number {
  const n = Number(value.trim())
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid chain "${value}": must be a single positive integer.`)
  }
  return n
}

// The escrow event types the node recognizes (see EscrowEventType in ocean.js). Matched
// case-insensitively; the canonical casing is returned so the node filter matches.
const ESCROW_EVENT_TYPES = [
  'Auth',
  'Lock',
  'ReLock',
  'Claimed',
  'Canceled',
  'Deposit',
  'Withdraw',
  'Subsidized',
  'LockSponsored',
  'SponsorRefunded'
] as const

export function parseEventType(value: string): EscrowEventType {
  const match = ESCROW_EVENT_TYPES.find(
    (t) => t.toLowerCase() === value.trim().toLowerCase()
  )
  if (!match) {
    throw new Error(
      `Invalid eventType "${value}": use one of ${ESCROW_EVENT_TYPES.join(', ')}.`
    )
  }
  return match
}

export function buildStatsQuery(flags: StatsQueryFlags): StatsQuery {
  if (flags.query) return parseJsonObject(flags.query, 'query') as StatsQuery

  const filter: StatsQuery['filter'] = {}
  const chainIds = parseChainIds(flags.chain)
  if (chainIds.length) filter.chainIds = chainIds
  const owners = parseList(flags.owner)
  if (owners.length) filter.owners = owners
  const types = parseTypes(flags.type)
  if (types.length) filter.types = types

  const request: StatsQuery = {}
  if (Object.keys(filter).length) request.filter = filter
  return request
}

export function buildEscrowEventsQuery(flags: EscrowEventsQueryFlags): EscrowEventsQuery {
  if (flags.query) {
    return parseJsonObject(flags.query, 'query') as unknown as EscrowEventsQuery
  }

  const filter: NonNullable<EscrowEventsQuery['filter']> = {}
  if (flags.chain) filter.chainId = parseSingleChainId(flags.chain)
  if (flags.eventType) filter.eventType = parseEventType(flags.eventType)
  if (flags.payer) filter.payer = flags.payer
  if (flags.payee) filter.payee = flags.payee
  if (flags.token) filter.token = flags.token
  if (flags.provider) filter.provider = flags.provider
  if (flags.contract) filter.contract = flags.contract
  if (flags.jobId) filter.jobId = flags.jobId
  if (flags.txId) filter.txId = flags.txId
  if (flags.reclaimable) filter.reclaimable = true

  const request: EscrowEventsQuery = {}
  if (Object.keys(filter).length) request.filter = filter
  if (flags.sortOrder) {
    if (flags.sortOrder !== 'asc' && flags.sortOrder !== 'desc') {
      throw new Error(`Invalid sortOrder "${flags.sortOrder}": use "asc" or "desc".`)
    }
    request.sort = { by: 'block', order: flags.sortOrder }
  }
  const page = parseCount(flags.page, 'page')
  if (page !== undefined) request.page = page
  const size = parseCount(flags.size, 'size')
  if (size !== undefined) request.size = size
  return request
}

export function buildAccessListsQuery(flags: AccessListsQueryFlags): AccessListsQuery {
  if (flags.query) return parseJsonObject(flags.query, 'query') as AccessListsQuery

  const filter: AccessListsQuery['filter'] = {}
  const chainIds = parseChainIds(flags.chain)
  if (chainIds.length) filter.chainIds = chainIds
  if (flags.wallet) filter.wallet = flags.wallet
  const contracts = parseList(flags.contract)
  if (contracts.length) filter.contractAddresses = contracts

  const request: AccessListsQuery = {}
  if (Object.keys(filter).length) request.filter = filter
  const page = parseCount(flags.page, 'page')
  if (page !== undefined) request.page = page
  const size = parseCount(flags.size, 'size')
  if (size !== undefined) request.size = size
  return request
}

// ---------------------------------------------------------------------------
// Auto-selection: the "best" indexing node to query when none was supplied.
// ---------------------------------------------------------------------------

/**
 * Parse a node-reported block height into a BigInt for ordering. Block numbers are reported
 * as decimal strings and can exceed Number.MAX_SAFE_INTEGER on busy chains, so they are
 * compared as BigInts. A missing or non-numeric value (a malformed status from an untrusted
 * peer) sorts below any real height as `-1n`, so it never beats a well-formed node.
 */
export function parseBlockHeight(raw: unknown): bigint {
  const s = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : ''
  return /^\d+$/.test(s) ? BigInt(s) : -1n
}

/**
 * The best confirmed provider to auto-select for a query: the node whose confirmed status
 * reports the highest last-indexed block on the chain — i.e. the most up-to-date index.
 * Ties keep the earlier (DHT-order) provider, which is a stable, deterministic choice.
 * Returns undefined only when `providers` is empty.
 */
export function pickBestIndexingProvider(
  providers: readonly IndexingProviderMatch[]
): IndexingProviderMatch | undefined {
  let best: IndexingProviderMatch | undefined
  let bestBlock = -1n
  for (const provider of providers) {
    const block = parseBlockHeight(provider.indexer.block)
    // Strict `>` so a tie keeps the first-seen provider (DHT order), not the last.
    if (best === undefined || block > bestBlock) {
      best = provider
      bestBlock = block
    }
  }
  return best
}

/**
 * The most convenient address to dial a node at. A bare peer id is valid but forces a slow DHT
 * resolve on the next call (and can fail); when the node announced a stable, directly dialable
 * multiaddr we return that instead, with the `/p2p/<peerId>` suffix appended so a dial needs no
 * lookup. Preference: a `/dns4|/dns6` TCP address (human-stable and TLS-friendly), then a plain
 * `/ip4|/ip6` TCP address, skipping the noisier `ws` / relay / `libp2p.direct` forms; falls back
 * to the bare peer id when nothing suitable was announced.
 */
export function bestDialAddress(
  peerId: string,
  multiaddrs: readonly { toString(): string }[] | undefined
): string {
  const addrs = (multiaddrs ?? []).map((m) => m.toString())
  // A directly dialable TCP address: not a websocket (`/ws`/`/wss`), not a relayed hop
  // (`/p2p-circuit`, which would dial the relay rather than the node), and not a
  // `libp2p.direct` TLS-tunnel form — matching the "skip the noisier ws / relay / libp2p.direct
  // forms" intent above.
  const isPlainTcp = (a: string) =>
    a.includes('/tcp/') &&
    !a.includes('/ws') &&
    !a.includes('/p2p-circuit') &&
    !a.includes('libp2p.direct')
  const pick =
    addrs.find((a) => /^\/dns[46]\//.test(a) && isPlainTcp(a)) ??
    addrs.find((a) => /^\/ip[46]\//.test(a) && isPlainTcp(a))
  if (!pick) return peerId
  if (pick.includes('/p2p/')) return pick
  // Append `/p2p/<peerId>` so the dial needs no DHT resolve — but only when we actually have a
  // peer id. With an empty peer id the plain multiaddr is already dialable, and appending `/p2p/`
  // with no suffix would produce an invalid multiaddr.
  return peerId ? `${pick}/p2p/${peerId}` : pick
}
