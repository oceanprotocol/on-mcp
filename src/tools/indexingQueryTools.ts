import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod/v4'
import type { Multiaddr } from '@multiformats/multiaddr'
import { NodeClient } from '../clients/nodeClient.js'
import { textContent, toCompactJson, stringifyError } from '../utils/format.js'
import { commandResultPayload } from './evmToolUtils.js'
import { nodeTargetSchema, parseNodeTarget, timeoutMs } from './p2pSchemas.js'
import {
  buildAssetsQuery,
  buildOrdersQuery,
  buildTagsQuery,
  buildOwnersQuery,
  buildStatsQuery,
  buildEscrowEventsQuery,
  buildAccessListsQuery,
  pickBestIndexingProvider,
  bestDialAddress
} from './indexingQueryHelpers.js'

type Params = {
  server: McpServer
  nodeClient: NodeClient
}

/** A P2P node handle, as both ocean.js and parseNodeTarget produce it. */
type NodeTarget = { nodeId: string | null; multiaddress?: Multiaddr[] }

// A DHT discovery can take up to ~1 minute (lookup + live-status confirmation of each
// announcer), well beyond the 10 s default of the query round-trip, so auto-discovery uses
// its own, larger budget.
const DEFAULT_DISCOVERY_TIMEOUT_SECONDS = 60

// Pagination defaults for the query tools that page (assets, orders, escrowEvents, accessLists;
// tags/owners page by `size` only; stats returns small per-chain totals).
const DEFAULT_PAGE_SIZE = 25
const MAX_PAGE_SIZE = 100

// A hard ceiling on a single query response, regardless of what the node returns. The `size` cap
// above only shapes the *request*; a buggy or hostile node can ignore it and return an arbitrarily
// large (or deeply nested) `results` array that this server would otherwise buffer, walk, and
// serialize whole into the model's context. MAX_RESULT_BYTES bounds the serialized page as a
// defence-in-depth backstop to the MAX_PAGE_SIZE count cap.
const MAX_RESULT_BYTES = 1_000_000

/**
 * Defend against a node that ignores the requested page `size` and returns an oversized payload.
 *
 * Two caps apply. The page-size cap limits `results` to MAX_PAGE_SIZE items (the documented hard
 * max — enforced even on the raw-`query` path, which bypasses the Zod `size` cap). The byte cap
 * bounds the *whole serialized response* (not just `results`) to MAX_RESULT_BYTES: the lib does not
 * enforce the `{ results, totalResults }` shape at runtime, so a node could attach large extra
 * top-level keys, or even send an oversized value as `totalResults` itself.
 *
 * A response already within both caps is returned unchanged. Otherwise a minimal bounded response
 * is rebuilt — `{ results, totalResults?, truncated, returnedResults }` — dropping every other
 * top-level key, keeping `totalResults` only when it is a safe integer, and removing rows (down to
 * and including zero) until that exact object — markers included — fits under the byte cap. The
 * `truncated` marker is present only on the rebuilt path, where something was genuinely dropped.
 * A non-envelope value is returned unchanged.
 */
export function boundQueryResult(result: unknown): unknown {
  if (
    !result ||
    typeof result !== 'object' ||
    !Array.isArray((result as { results?: unknown }).results)
  ) {
    return result
  }
  const envelope = result as { results: unknown[]; totalResults?: number }
  const pageCapped = envelope.results.length > MAX_PAGE_SIZE
  let results = pageCapped ? envelope.results.slice(0, MAX_PAGE_SIZE) : envelope.results

  // Pass through untouched only when BOTH caps already hold: within the page-size count cap, and the
  // whole serialized response within the byte ceiling. (The page cap always applies, even to a
  // byte-small response, so it is checked first and skips this fast path.)
  if (!pageCapped) {
    try {
      if (Buffer.byteLength(JSON.stringify(result)) <= MAX_RESULT_BYTES) return result
    } catch {
      // Unserializable as-is: fall through and rebuild a minimal bounded response.
    }
  }

  // Rebuild a bounded response. Keep `totalResults` only when it is a safe integer — a node could
  // otherwise smuggle an oversized value through this field — and drop every other top-level key.
  // We measure the *object actually returned* (its `truncated`/`returnedResults` markers included),
  // shrinking rows down to zero until that object fits, so the marker overhead can never push it
  // back over the ceiling.
  const safeTotal = Number.isSafeInteger(envelope.totalResults)
  const build = (rows: unknown[]) => ({
    ...(safeTotal ? { totalResults: envelope.totalResults } : {}),
    results: rows,
    truncated: true,
    returnedResults: rows.length
  })
  try {
    while (
      results.length > 0 &&
      Buffer.byteLength(JSON.stringify(build(results))) > MAX_RESULT_BYTES
    ) {
      // Halve the page until it fits; when a single row still exceeds the ceiling, drop it entirely.
      results =
        results.length === 1 ? [] : results.slice(0, Math.ceil(results.length / 2))
    }
  } catch {
    // A row that will not serialize here would also break the final serializer; drop all rows so the
    // bounded, marker-only response still goes out.
    results = []
  }
  return build(results)
}

// The auto-discovered best node is cached per chain for 10 minutes so a run of query* calls
// does not repeat the slow DHT lookup. A query failure against a cached node evicts it (so a
// dead node is never reused); an explicitly supplied node target is never cached or evicted.
const NODE_CACHE_TTL_MS = 10 * 60 * 1000
type CacheEntry = { node: NodeTarget; expiresAt: number }
const nodeCache = new Map<number, CacheEntry>()

function getCachedNode(chainId: number): NodeTarget | undefined {
  const entry = nodeCache.get(chainId)
  if (!entry) return undefined
  if (Date.now() >= entry.expiresAt) {
    nodeCache.delete(chainId)
    return undefined
  }
  return entry.node
}

function cacheNode(chainId: number, node: NodeTarget): void {
  nodeCache.set(chainId, { node, expiresAt: Date.now() + NODE_CACHE_TTL_MS })
}

// Evict only when the cache still holds the very entry this request used (reference identity), so a
// concurrent query on the same chain that has already installed a working replacement is not undone
// by this one's failure. A different (or newer) entry is left in place.
function evictNode(chainId: number, node: NodeTarget): void {
  const entry = nodeCache.get(chainId)
  if (entry && entry.node === node) nodeCache.delete(chainId)
}

/** Test-only: clear the module-global per-chain node cache between cases. */
export function __resetIndexingNodeCacheForTests(): void {
  nodeCache.clear()
}

/**
 * The chain id to discover an indexing node for. An explicit `chainId` arg (already a Zod-validated
 * positive integer) wins; otherwise the first chain in the request filter, but ONLY when it is a
 * real positive-integer chain id. The raw `query` escape hatch is unvalidated JSON, so a malformed
 * `chainIds` (a bare string, a zero/negative, a non-array) yields `undefined` here — and the caller
 * then reports the clear "no discoverable chain" error rather than silently routing the query (and
 * keying the cache) on a wrong or non-numeric chain.
 */
export function resolveDiscoveryChain(
  chainId: number | undefined,
  request: { filter?: { chainIds?: unknown } }
): number | undefined {
  if (chainId !== undefined) return chainId
  const chainIds = request.filter?.chainIds
  const first = Array.isArray(chainIds) ? chainIds[0] : undefined
  return typeof first === 'number' && Number.isInteger(first) && first > 0
    ? first
    : undefined
}

/** Same node (by peer id) — used to skip a pointless retry against the node that just failed. */
function sameNode(a: NodeTarget, b: NodeTarget): boolean {
  return a.nodeId !== null && a.nodeId === b.nodeId
}

/** Discover the most up-to-date node indexing `chainId`, or throw a clear, actionable error. */
async function discoverBestNode(
  nodeClient: NodeClient,
  chainId: number
): Promise<NodeTarget> {
  const result = await nodeClient.findIndexingNodes(
    chainId,
    timeoutMs(DEFAULT_DISCOVERY_TIMEOUT_SECONDS)
  )
  const best = pickBestIndexingProvider(result.providers)
  if (!best) {
    // findIndexingProviders resolves (does not throw) with an empty `providers` in two different
    // cases. A *completed* walk with nothing confirmed means no node indexes the chain. A *partial*
    // walk (ended early / aborted — `result.partial`/`result.error`) may simply not have confirmed
    // nodes that do index it. Report the interruption rather than claiming nothing indexes the chain.
    if (result.partial) {
      throw new Error(
        `Discovery for chain ${chainId} was interrupted before any indexing node could be ` +
          `confirmed${result.error ? `: ${result.error}` : ''}. ` +
          `${result.providerIds.length} node(s) announced the chain but none were confirmed in time ` +
          `— a lookup failure, not proof that no node indexes it. Retry, run searchIndexingNodes, ` +
          `or pass an explicit nodeId/multiaddress.`
      )
    }
    throw new Error(
      `No node is indexing chain ${chainId}, so none could be auto-selected for this query. ` +
        `Pass an explicit nodeId/multiaddress, or run searchIndexingNodes to find one` +
        (result.providerIds.length
          ? ` (${result.providerIds.length} node(s) announced the chain but none confirmed it).`
          : '.')
    )
  }
  return best.node
}

/**
 * Run a query against the right node. An explicit nodeId/multiaddress is used as-is (no
 * discovery, no caching, no retry). Otherwise the best node indexing `discoveryChainId` is
 * used — from the 10-minute cache when warm, else freshly discovered — and if the query fails,
 * that node is evicted and the query is retried once against a *different* freshly discovered node.
 *
 * A node is cached only once it has actually answered a query (cache-on-success), never merely for
 * having confirmed its status during discovery. So a node that is status-live but query-dead can't
 * wedge later calls by sitting in the cache, and the retry never re-caches the node that just
 * failed. When rediscovery turns up nothing new, or the same failing node, the original query error
 * is surfaced rather than a second copy (or a misleading "no node indexes this chain").
 */
async function runQuery<T>(
  nodeClient: NodeClient,
  target: { nodeId?: string; multiaddress?: string[] },
  discoveryChainId: number,
  run: (node: NodeTarget) => Promise<T>
): Promise<T> {
  if (target.nodeId || (target.multiaddress && target.multiaddress.length > 0)) {
    return run(parseNodeTarget(target.nodeId, target.multiaddress) as NodeTarget)
  }

  const cached = getCachedNode(discoveryChainId)
  const node = cached ?? (await discoverBestNode(nodeClient, discoveryChainId))
  try {
    const result = await run(node)
    // Cache a freshly discovered node once it has actually answered a query (never merely for
    // confirming its status). A warm hit keeps its existing 10-minute window rather than being
    // re-stamped on every use, so "cached for 10 minutes" stays true.
    if (!cached) cacheNode(discoveryChainId, node)
    return result
  } catch (firstError) {
    // The cached/auto-discovered node failed to answer — drop it (only if it is still the cached
    // entry; a concurrent request may have replaced it) and try once more against a freshly
    // discovered node.
    evictNode(discoveryChainId, node)
    let fresh: NodeTarget
    try {
      fresh = await discoverBestNode(nodeClient, discoveryChainId)
    } catch {
      // Nothing to rediscover (the node went away). The original query error is the useful one.
      throw firstError
    }
    if (sameNode(fresh, node)) {
      // Rediscovery returned the same node that just failed; a second identical attempt would fail
      // the same way. Surface the original error instead of paying ~60 s of DHT lookup for it again.
      throw firstError
    }
    const result = await run(fresh)
    cacheNode(discoveryChainId, fresh)
    return result
  }
}

// ---------------------------------------------------------------------------
// Shared input-schema fragments
// ---------------------------------------------------------------------------

const rawQuerySchema = z
  .string()
  .optional()
  .describe(
    'Escape hatch: a raw JSON object for the full typed request (overrides every convenience ' +
      'field, including page/size — the size default and cap are not applied to it). Use when you ' +
      'need a filter the convenience fields do not expose. The response is still capped server-side.'
  )

const discoveryChainSchema = z
  .number()
  .int()
  .positive()
  .optional()
  .describe(
    'Chain id used only to auto-discover an indexing node when no nodeId/multiaddress is ' +
      'given. Defaults to the first chain in the filter. Ignored when a node target is supplied.'
  )

const pageSchema = z
  .number()
  .int()
  .positive()
  .optional()
  .describe(
    '1-based page number. The node enforces an upper bound on page x size (10000).'
  )

const sizeSchema = z
  .number()
  .int()
  .positive()
  .max(MAX_PAGE_SIZE)
  .default(DEFAULT_PAGE_SIZE)
  .describe(`Results per page (default ${DEFAULT_PAGE_SIZE}, max ${MAX_PAGE_SIZE}).`)

const str = (n: number | undefined) => (n === undefined ? undefined : String(n))

export function registerIndexingQueryTools({ server, nodeClient }: Params): void {
  // -------------------------------------------------------------------------
  // searchIndexingNodes — discover nodes that index a chain (useful on its own).
  // -------------------------------------------------------------------------
  server.registerTool(
    'searchIndexingNodes',
    {
      title: 'Search nodes indexing a chain',
      description: `Finds Ocean Nodes that index a given EVM chain, over the DHT (\`ProviderInstance.findIndexingProviders\`), and confirms each against its live status. A DHT lookup can take up to ~1 minute.

**Returns:** \`providers\` (each with \`nodeId\`, \`multiaddrs\`, last-indexed \`block\`, \`network\`, \`chainId\`, and a ready-to-dial \`dialAddress\`), the auto-selected \`best\` node (highest last-indexed block), \`providerIds\` (everyone who announced the chain), and \`partial\`/\`error\` when the lookup was incomplete. Hand \`best\` (or a provider's \`nodeId\`/\`multiaddrs\`) to a query* tool.`,
      inputSchema: {
        chainId: z
          .number()
          .int()
          .positive()
          .describe('EVM chain id to find indexing nodes for.'),
        timeout: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `Max wait in seconds for the DHT lookup (default ${DEFAULT_DISCOVERY_TIMEOUT_SECONDS}).`
          )
      }
    },
    async ({ chainId, timeout }) => {
      try {
        const result = await nodeClient.findIndexingNodes(
          chainId,
          timeoutMs(timeout ?? DEFAULT_DISCOVERY_TIMEOUT_SECONDS)
        )
        const providers = result.providers.map((m) => ({
          nodeId: m.node.nodeId,
          multiaddrs: (m.node.multiaddress ?? []).map((a) => a.toString()),
          dialAddress: bestDialAddress(m.node.nodeId ?? '', m.node.multiaddress),
          block: m.indexer.block,
          network: m.indexer.network,
          chainId: m.indexer.chainId
        }))
        const bestMatch = pickBestIndexingProvider(result.providers)
        const best = bestMatch
          ? {
              nodeId: bestMatch.node.nodeId,
              multiaddrs: (bestMatch.node.multiaddress ?? []).map((a) => a.toString()),
              dialAddress: bestDialAddress(
                bestMatch.node.nodeId ?? '',
                bestMatch.node.multiaddress
              ),
              block: bestMatch.indexer.block
            }
          : null
        return textContent(
          toCompactJson({
            chainId,
            providers,
            best,
            providerIds: result.providerIds,
            partial: result.partial ?? false,
            ...(result.error ? { error: result.error } : {})
          })
        )
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  // -------------------------------------------------------------------------
  // queryAssets
  // -------------------------------------------------------------------------
  server.registerTool(
    'queryAssets',
    {
      title: 'Query assets (DDOs)',
      description: `Queries assets (DDOs) on a node (\`ProviderInstance.queryAssets\`). When no node target is given, an indexing node is auto-discovered for the chain and reused for 10 minutes.

**Returns:** \`{ results, totalResults }\` — one page of matching DDOs plus the total match count.`,
      inputSchema: {
        ...nodeTargetSchema,
        chainId: discoveryChainSchema,
        chain: z.string().optional().describe('Comma-separated chain ids to filter by.'),
        text: z.string().optional().describe('Free-text search.'),
        owner: z.string().optional().describe('Comma-separated owner addresses.'),
        type: z
          .string()
          .optional()
          .describe('Asset type filter: "dataset" and/or "algorithm" (comma-separated).'),
        tag: z.string().optional().describe('Comma-separated tags.'),
        sort: z
          .string()
          .optional()
          .describe('Sort by: created | orders | price | tokenSymbol | relevance.'),
        sortOrder: z.string().optional().describe('asc | desc.'),
        page: pageSchema,
        size: sizeSchema,
        query: rawQuerySchema
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      chainId,
      chain,
      text,
      owner,
      type,
      tag,
      sort,
      sortOrder,
      page,
      size,
      query
    }) => {
      try {
        const request = buildAssetsQuery({
          chain,
          text,
          owner,
          type,
          tag,
          sort,
          sortOrder,
          page: str(page),
          size: str(size),
          query
        })
        const discoveryChain = resolveDiscoveryChain(chainId, request)
        if (
          discoveryChain === undefined &&
          !nodeId &&
          !(multiaddress && multiaddress.length)
        ) {
          throw new Error(
            'No node target and no chain to discover one: pass nodeId/multiaddress, or chainId, ' +
              'or a chain filter.'
          )
        }
        const result = await runQuery(
          nodeClient,
          { nodeId, multiaddress },
          discoveryChain as number,
          (node) => nodeClient.queryAssets(node, request, timeoutMs(timeout))
        )
        return commandResultPayload('queryAssets', boundQueryResult(result))
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  // -------------------------------------------------------------------------
  // queryOrders (required chainId for node discovery)
  // -------------------------------------------------------------------------
  server.registerTool(
    'queryOrders',
    {
      title: 'Query orders',
      description: `Queries orders on a node (\`ProviderInstance.queryOrders\`). The orders filter is account-scoped (consumer or payer), so a \`chainId\` is required to locate an indexing node when no node target is given.

**Returns:** \`{ results, totalResults }\` — one page of matching orders plus the total.`,
      inputSchema: {
        ...nodeTargetSchema,
        chainId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'Chain id used only to auto-discover an indexing node. Required when no ' +
              'nodeId/multiaddress is given; the orders filter is account-scoped (consumer/payer), ' +
              'not chain-scoped, so an explicit node target does not need it.'
          ),
        consumer: z
          .string()
          .optional()
          .describe('Consumer address (pass this OR payer).'),
        payer: z.string().optional().describe('Payer address (pass this OR consumer).'),
        did: z.string().optional().describe('Comma-separated DIDs to filter by.'),
        datatoken: z
          .string()
          .optional()
          .describe('Comma-separated datatoken addresses to filter by.'),
        page: pageSchema,
        size: sizeSchema,
        query: rawQuerySchema
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      chainId,
      consumer,
      payer,
      did,
      datatoken,
      page,
      size,
      query
    }) => {
      try {
        const request = buildOrdersQuery({
          consumer,
          payer,
          did,
          datatoken,
          page: str(page),
          size: str(size),
          query
        })
        if (chainId === undefined && !nodeId && !(multiaddress && multiaddress.length)) {
          throw new Error(
            'No node target and no chainId to discover one: pass nodeId/multiaddress, or chainId ' +
              '(the orders filter is account-scoped, so there is no chain filter to fall back on).'
          )
        }
        const result = await runQuery(
          nodeClient,
          { nodeId, multiaddress },
          chainId as number,
          (node) => nodeClient.queryOrders(node, request, timeoutMs(timeout))
        )
        return commandResultPayload('queryOrders', boundQueryResult(result))
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  // -------------------------------------------------------------------------
  // queryTags
  // -------------------------------------------------------------------------
  server.registerTool(
    'queryTags',
    {
      title: 'Query top tags',
      description: `Queries the market's top tags on a node (\`ProviderInstance.queryTags\`). When no node target is given, an indexing node is auto-discovered for the chain.

**Returns:** \`{ results, totalResults }\` — the top tags with their counts.`,
      inputSchema: {
        ...nodeTargetSchema,
        chainId: discoveryChainSchema,
        chain: z.string().optional().describe('Comma-separated chain ids to filter by.'),
        owner: z.string().optional().describe('Comma-separated owner addresses.'),
        type: z
          .string()
          .optional()
          .describe('Asset type filter: "dataset" and/or "algorithm" (comma-separated).'),
        by: z.string().optional().describe('Rank by "assets" (default) or "orders".'),
        size: sizeSchema,
        query: rawQuerySchema
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      chainId,
      chain,
      owner,
      type,
      by,
      size,
      query
    }) => {
      try {
        const request = buildTagsQuery({ chain, owner, type, by, size: str(size), query })
        const discoveryChain = resolveDiscoveryChain(chainId, request)
        if (
          discoveryChain === undefined &&
          !nodeId &&
          !(multiaddress && multiaddress.length)
        ) {
          throw new Error(
            'No node target and no chain to discover one: pass nodeId/multiaddress, or chainId, ' +
              'or a chain filter.'
          )
        }
        const result = await runQuery(
          nodeClient,
          { nodeId, multiaddress },
          discoveryChain as number,
          (node) => nodeClient.queryTags(node, request, timeoutMs(timeout))
        )
        return commandResultPayload('queryTags', boundQueryResult(result))
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  // -------------------------------------------------------------------------
  // queryOwners
  // -------------------------------------------------------------------------
  server.registerTool(
    'queryOwners',
    {
      title: 'Query top owners',
      description: `Queries the market's top owners/publishers on a node (\`ProviderInstance.queryOwners\`). When no node target is given, an indexing node is auto-discovered for the chain.

**Returns:** \`{ results, totalResults }\` — the top owners with their counts.`,
      inputSchema: {
        ...nodeTargetSchema,
        chainId: discoveryChainSchema,
        chain: z.string().optional().describe('Comma-separated chain ids to filter by.'),
        type: z
          .string()
          .optional()
          .describe('Asset type filter: "dataset" and/or "algorithm" (comma-separated).'),
        by: z.string().optional().describe('Rank by "orders" (default) or "assets".'),
        size: sizeSchema,
        query: rawQuerySchema
      }
    },
    async ({ nodeId, multiaddress, timeout, chainId, chain, type, by, size, query }) => {
      try {
        const request = buildOwnersQuery({ chain, type, by, size: str(size), query })
        const discoveryChain = resolveDiscoveryChain(chainId, request)
        if (
          discoveryChain === undefined &&
          !nodeId &&
          !(multiaddress && multiaddress.length)
        ) {
          throw new Error(
            'No node target and no chain to discover one: pass nodeId/multiaddress, or chainId, ' +
              'or a chain filter.'
          )
        }
        const result = await runQuery(
          nodeClient,
          { nodeId, multiaddress },
          discoveryChain as number,
          (node) => nodeClient.queryOwners(node, request, timeoutMs(timeout))
        )
        return commandResultPayload('queryOwners', boundQueryResult(result))
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  // -------------------------------------------------------------------------
  // queryStats
  // -------------------------------------------------------------------------
  server.registerTool(
    'queryStats',
    {
      title: 'Query per-chain stats',
      description: `Queries per-chain asset/order totals on a node (\`ProviderInstance.queryStats\`). When no node target is given, an indexing node is auto-discovered for the chain.

**Returns:** \`{ results, totalResults }\` — the asset count and order sum per chain.`,
      inputSchema: {
        ...nodeTargetSchema,
        chainId: discoveryChainSchema,
        chain: z.string().optional().describe('Comma-separated chain ids to filter by.'),
        owner: z.string().optional().describe('Comma-separated owner addresses.'),
        type: z
          .string()
          .optional()
          .describe('Asset type filter: "dataset" and/or "algorithm" (comma-separated).'),
        query: rawQuerySchema
      }
    },
    async ({ nodeId, multiaddress, timeout, chainId, chain, owner, type, query }) => {
      try {
        const request = buildStatsQuery({ chain, owner, type, query })
        const discoveryChain = resolveDiscoveryChain(chainId, request)
        if (
          discoveryChain === undefined &&
          !nodeId &&
          !(multiaddress && multiaddress.length)
        ) {
          throw new Error(
            'No node target and no chain to discover one: pass nodeId/multiaddress, or chainId, ' +
              'or a chain filter.'
          )
        }
        const result = await runQuery(
          nodeClient,
          { nodeId, multiaddress },
          discoveryChain as number,
          (node) => nodeClient.queryStats(node, request, timeoutMs(timeout))
        )
        return commandResultPayload('queryStats', boundQueryResult(result))
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  // -------------------------------------------------------------------------
  // queryEscrowEvents (required chainId; also used as the escrow filter chain)
  // -------------------------------------------------------------------------
  server.registerTool(
    'queryEscrowEvents',
    {
      title: 'Query escrow events',
      description: `Queries escrow events on a node (\`ProviderInstance.queryEscrowEvents\`), newest block first. Unauthenticated. \`chainId\` is required: it both locates an indexing node (when no node target is given) and scopes the escrow filter.

**Returns:** \`{ results, totalResults }\` — one page of matching escrow events plus the total.`,
      inputSchema: {
        ...nodeTargetSchema,
        chainId: z
          .number()
          .int()
          .positive()
          .describe(
            'Chain id: auto-discovers an indexing node (when no node target is given) and scopes ' +
              'the escrow filter (required). Scoping is ignored when a raw `query` is supplied, ' +
              'which replaces the whole filter.'
          ),
        eventType: z
          .string()
          .optional()
          .describe(
            'One of: Auth | Lock | ReLock | Claimed | Canceled | Deposit | Withdraw | Subsidized | LockSponsored | SponsorRefunded.'
          ),
        payer: z.string().optional().describe('Payer address filter.'),
        payee: z.string().optional().describe('Payee address filter.'),
        token: z.string().optional().describe('Token address filter.'),
        provider: z.string().optional().describe('Provider address filter.'),
        contract: z.string().optional().describe('Escrow contract address filter.'),
        jobId: z.string().optional().describe('Job id filter.'),
        txId: z.string().optional().describe('Transaction id filter.'),
        reclaimable: z
          .boolean()
          .optional()
          .describe('When true, only reclaimable events.'),
        sortOrder: z.string().optional().describe('asc | desc (sorts by block).'),
        page: pageSchema,
        size: sizeSchema,
        query: rawQuerySchema
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      chainId,
      eventType,
      payer,
      payee,
      token,
      provider,
      contract,
      jobId,
      txId,
      reclaimable,
      sortOrder,
      page,
      size,
      query
    }) => {
      try {
        const request = buildEscrowEventsQuery({
          // The required chainId scopes the escrow filter too (unless a raw query overrides it).
          chain: String(chainId),
          eventType,
          payer,
          payee,
          token,
          provider,
          contract,
          jobId,
          txId,
          reclaimable,
          sortOrder,
          page: str(page),
          size: str(size),
          query
        })
        const result = await runQuery(
          nodeClient,
          { nodeId, multiaddress },
          chainId,
          (node) => nodeClient.queryEscrowEvents(node, request, timeoutMs(timeout))
        )
        return commandResultPayload('queryEscrowEvents', boundQueryResult(result))
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  // -------------------------------------------------------------------------
  // queryAccessLists
  // -------------------------------------------------------------------------
  server.registerTool(
    'queryAccessLists',
    {
      title: 'Query access lists',
      description: `Queries access-list contracts on a node (\`ProviderInstance.queryAccessLists\`), in the node's default order. Unauthenticated. When no node target is given, an indexing node is auto-discovered for the chain.

**Returns:** \`{ results, totalResults }\` — one page of access-list contracts (with their users) plus the total.`,
      inputSchema: {
        ...nodeTargetSchema,
        chainId: discoveryChainSchema,
        chain: z.string().optional().describe('Comma-separated chain ids to filter by.'),
        wallet: z
          .string()
          .optional()
          .describe('Return only the lists that hold this wallet address.'),
        contract: z
          .string()
          .optional()
          .describe('Comma-separated access-list contract addresses.'),
        page: pageSchema,
        size: sizeSchema,
        query: rawQuerySchema
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      chainId,
      chain,
      wallet,
      contract,
      page,
      size,
      query
    }) => {
      try {
        const request = buildAccessListsQuery({
          chain,
          wallet,
          contract,
          page: str(page),
          size: str(size),
          query
        })
        const discoveryChain = resolveDiscoveryChain(chainId, request)
        if (
          discoveryChain === undefined &&
          !nodeId &&
          !(multiaddress && multiaddress.length)
        ) {
          throw new Error(
            'No node target and no chain to discover one: pass nodeId/multiaddress, or chainId, ' +
              'or a chain filter.'
          )
        }
        const result = await runQuery(
          nodeClient,
          { nodeId, multiaddress },
          discoveryChain as number,
          (node) => nodeClient.queryAccessLists(node, request, timeoutMs(timeout))
        )
        return commandResultPayload('queryAccessLists', boundQueryResult(result))
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )
}
