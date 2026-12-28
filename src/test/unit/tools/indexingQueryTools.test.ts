import { expect } from 'chai'

import { NodeClient } from '../../../clients/nodeClient.js'
import {
  registerIndexingQueryTools,
  boundQueryResult,
  resolveDiscoveryChain,
  __resetIndexingNodeCacheForTests
} from '../../../tools/indexingQueryTools.js'
import { categoryOf } from '../../../telemetry/categories.js'

/**
 * Tool-layer tests for the indexing query tools: the per-chain node cache, the auto-discover /
 * cache-on-success / retry-once logic in `runQuery`, the discovery-chain derivation + guard, the
 * explicit-target bypass, and the server-side response cap. The pure flag->request builders are
 * covered separately in indexingQuery.test.ts; here the nodeClient is stubbed so no network runs.
 */

type Handler = (args: Record<string, unknown>) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
}>

const QUERY_TOOL_NAMES = [
  'searchIndexingNodes',
  'queryAssets',
  'queryOrders',
  'queryTags',
  'queryOwners',
  'queryStats',
  'queryEscrowEvents',
  'queryAccessLists'
]

// The five chain-scoped query tools: discovery chain derived from chainId arg OR the filter.
const CHAIN_SCOPED = [
  'queryAssets',
  'queryTags',
  'queryOwners',
  'queryStats',
  'queryAccessLists'
]

// ---------------------------------------------------------------------------
// Minimal method stub with call recording (same dependency-free pattern as serviceTools.test.ts).
// ---------------------------------------------------------------------------
type Stub = { callCount: number; calls: unknown[][] }
const restores: Array<() => void> = []

function stub<T extends object, K extends keyof T>(
  target: T,
  method: K,
  impl?: (...args: unknown[]) => unknown
): Stub {
  const original = target[method]
  const record: Stub = { callCount: 0, calls: [] }
  const replacement = (...args: unknown[]) => {
    record.callCount += 1
    record.calls.push(args)
    return impl ? impl(...args) : undefined
  }
  ;(target as Record<K, unknown>)[method] = replacement as T[K]
  restores.push(() => {
    ;(target as Record<K, unknown>)[method] = original
  })
  return record
}

/** Resolve to `value`, or the i-th of `values` on the i-th call; an Error value rejects. */
function resolves(...values: unknown[]) {
  let i = 0
  return () => {
    const value = values[Math.min(i, values.length - 1)]
    i += 1
    return value instanceof Error ? Promise.reject(value) : Promise.resolve(value)
  }
}

function restoreAll() {
  while (restores.length) restores.pop()!()
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function provider(nodeId: string, block: string) {
  return {
    node: { nodeId, multiaddress: [] as never[] },
    indexer: { chainId: '1', network: 'test', block }
  }
}

/** A FindIndexingProvidersResult with the given provider matches. */
function found(...matches: ReturnType<typeof provider>[]) {
  return {
    providers: matches,
    providerIds: matches.map((m) => m.node.nodeId),
    partial: false
  }
}

function envelope(results: unknown[], totalResults = results.length) {
  return { results, totalResults }
}

function registerAndCollect(nodeClient: NodeClient): Map<string, Handler> {
  const handlers = new Map<string, Handler>()
  const server = {
    registerTool(name: string, _config: unknown, handler: Handler) {
      handlers.set(name, handler)
    }
  }
  registerIndexingQueryTools({ server: server as never, nodeClient })
  return handlers
}

function parse(result: { content: { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0].text)
}

describe('registerIndexingQueryTools', () => {
  let nodeClient: NodeClient
  let handlers: Map<string, Handler>

  beforeEach(() => {
    __resetIndexingNodeCacheForTests()
    nodeClient = {} as unknown as NodeClient
    handlers = registerAndCollect(nodeClient)
  })

  afterEach(() => {
    restoreAll()
    __resetIndexingNodeCacheForTests()
  })

  describe('registration & telemetry', () => {
    it('registers all 8 tools exactly once', () => {
      for (const name of QUERY_TOOL_NAMES) expect(handlers.has(name), name).to.equal(true)
      expect(handlers.size).to.equal(QUERY_TOOL_NAMES.length)
    })

    it('categorizes every tool as "query"', () => {
      for (const name of QUERY_TOOL_NAMES)
        expect(categoryOf(name), name).to.equal('query')
    })
  })

  describe('discovery-chain guard', () => {
    it('errors (without discovering) when no node target and no discoverable chain', async () => {
      for (const name of CHAIN_SCOPED) {
        const find = stub(nodeClient, 'findIndexingNodes', resolves(found()))
        const result = await handlers.get(name)!({})
        expect(result.isError, `${name} isError`).to.equal(true)
        expect(result.content[0].text, name).to.match(/No node target and no chain/)
        expect(find.callCount, `${name} must not discover`).to.equal(0)
        restoreAll()
      }
    })

    it('does NOT fire the guard when only a nodeId is given (explicit target)', async () => {
      const find = stub(nodeClient, 'findIndexingNodes')
      stub(nodeClient, 'queryAssets', resolves(envelope([{ id: 'a' }])))
      const result = await handlers.get('queryAssets')!({ nodeId: '16Uiu2HAmX' })
      expect(result.isError).to.equal(undefined)
      expect(find.callCount, 'explicit target must not discover').to.equal(0)
    })
  })

  describe('discovery-chain derivation', () => {
    it('uses the explicit chainId over the filter chain', async () => {
      const find = stub(
        nodeClient,
        'findIndexingNodes',
        resolves(found(provider('A', '5')))
      )
      stub(nodeClient, 'queryAssets', resolves(envelope([])))
      await handlers.get('queryAssets')!({ chainId: 8453, chain: '1' })
      expect(find.calls[0][0]).to.equal(8453)
    })

    it('falls back to the first chain in the filter', async () => {
      const find = stub(
        nodeClient,
        'findIndexingNodes',
        resolves(found(provider('A', '5')))
      )
      stub(nodeClient, 'queryAssets', resolves(envelope([])))
      await handlers.get('queryAssets')!({ chain: '8453,1' })
      expect(find.calls[0][0]).to.equal(8453)
    })

    it('rejects a malformed raw-query chainIds instead of routing to a wrong chain', async () => {
      // Regression: a string "137" would index as "137"[0] === "1" and silently query mainnet.
      const find = stub(
        nodeClient,
        'findIndexingNodes',
        resolves(found(provider('A', '5')))
      )
      stub(nodeClient, 'queryAssets', resolves(envelope([])))
      const bad = await handlers.get('queryAssets')!({
        query: '{"filter":{"chainIds":"137"}}'
      })
      expect(bad.isError).to.equal(true)
      expect(bad.content[0].text).to.match(/No node target and no chain/)
      // A zero chain id is likewise not a discoverable chain.
      const zero = await handlers.get('queryAssets')!({
        query: '{"filter":{"chainIds":[0]}}'
      })
      expect(zero.isError).to.equal(true)
      expect(find.callCount, 'neither malformed case should discover').to.equal(0)
    })
  })

  describe('cache & runQuery', () => {
    it('caches the discovered node per chain (second call does not rediscover)', async () => {
      const find = stub(
        nodeClient,
        'findIndexingNodes',
        resolves(found(provider('A', '9')))
      )
      stub(
        nodeClient,
        'queryAssets',
        resolves(envelope([{ id: 1 }]), envelope([{ id: 2 }]))
      )
      await handlers.get('queryAssets')!({ chainId: 1 })
      await handlers.get('queryAssets')!({ chainId: 1 })
      expect(
        find.callCount,
        'discovery runs once; the second call is served from cache'
      ).to.equal(1)
    })

    it('does not share the cache across chains', async () => {
      const find = stub(
        nodeClient,
        'findIndexingNodes',
        resolves(found(provider('A', '9')))
      )
      stub(nodeClient, 'queryAssets', resolves(envelope([])))
      await handlers.get('queryAssets')!({ chainId: 1 })
      await handlers.get('queryAssets')!({ chainId: 2 })
      expect(find.callCount).to.equal(2)
    })

    it('retries once against a DIFFERENT freshly discovered node on failure, then caches it', async () => {
      const find = stub(
        nodeClient,
        'findIndexingNodes',
        resolves(found(provider('A', '9')), found(provider('B', '9')))
      )
      // A fails, B succeeds.
      const query = stub(nodeClient, 'queryAssets', (node: unknown) => {
        const id = (node as { nodeId: string }).nodeId
        return id === 'A'
          ? Promise.reject(new Error('queryAssets failed: unreachable'))
          : Promise.resolve(envelope([{ id: 'from-B' }]))
      })
      const ok = await handlers.get('queryAssets')!({ chainId: 1 })
      expect(ok.isError).to.equal(undefined)
      expect(
        (parse(ok) as { result: { results: unknown[] } }).result.results
      ).to.deep.equal([{ id: 'from-B' }])
      expect(find.callCount, 'discover A, then rediscover B').to.equal(2)
      expect(query.callCount, 'query A (fail) then B (ok)').to.equal(2)
      // B is now cached: a follow-up call does not rediscover.
      await handlers.get('queryAssets')!({ chainId: 1 })
      expect(find.callCount).to.equal(2)
    })

    it('does not re-cache a node whose retry also failed (no stale dead node served)', async () => {
      // Only one node exists; it is status-live (discovery succeeds) but every query fails.
      const find = stub(
        nodeClient,
        'findIndexingNodes',
        resolves(found(provider('A', '9')))
      )
      // 1st attempt fails (first call); 2nd attempt succeeds (second call, after rediscovery).
      const query = stub(
        nodeClient,
        'queryAssets',
        resolves(new Error('q fail 1'), envelope([{ id: 'ok' }]))
      )
      const first = await handlers.get('queryAssets')!({ chainId: 1 })
      expect(first.isError).to.equal(true)
      // rediscovery returns the SAME node A -> retry is skipped, original error surfaced.
      expect(query.callCount, 'query attempted once; identical retry skipped').to.equal(1)
      expect(find.callCount, 'discover + one rediscovery').to.equal(2)

      // A must NOT be cached after the failure: the next (now-succeeding) call rediscovers.
      const second = await handlers.get('queryAssets')!({ chainId: 1 })
      expect(second.isError).to.equal(undefined)
      expect(
        find.callCount,
        'rediscovered rather than serving the failed node from cache'
      ).to.equal(3)
    })

    it('never discovers, caches, or retries an explicit node target', async () => {
      const find = stub(nodeClient, 'findIndexingNodes')
      const query = stub(
        nodeClient,
        'queryAssets',
        resolves(new Error('explicit node down'))
      )
      const result = await handlers.get('queryAssets')!({ nodeId: '16Uiu2HAmExplicit' })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.match(/explicit node down/)
      expect(find.callCount, 'explicit target bypasses discovery').to.equal(0)
      expect(query.callCount, 'explicit target is not retried').to.equal(1)
    })

    it('expires a cached node after the 10-minute TTL', async () => {
      let clock = 1_000_000
      stub(Date, 'now', () => clock)
      const find = stub(
        nodeClient,
        'findIndexingNodes',
        resolves(found(provider('A', '9')))
      )
      stub(nodeClient, 'queryAssets', resolves(envelope([])))

      await handlers.get('queryAssets')!({ chainId: 1 })
      clock += 9 * 60 * 1000 // still within TTL
      await handlers.get('queryAssets')!({ chainId: 1 })
      expect(find.callCount, 'served from cache within 10 min').to.equal(1)

      clock += 2 * 60 * 1000 // now past the 10-min TTL
      await handlers.get('queryAssets')!({ chainId: 1 })
      expect(find.callCount, 'rediscovered after TTL expiry').to.equal(2)
    })

    it('errors clearly (no crash) when no node indexes the chain', async () => {
      const find = stub(nodeClient, 'findIndexingNodes', resolves(found()))
      const result = await handlers.get('queryAssets')!({ chainId: 42 })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.match(/No node is indexing chain 42/)
      expect(find.callCount).to.equal(1)
    })
  })

  describe('response capping (defence against an oversized node payload)', () => {
    it('caps results to the hard max and marks the page truncated', async () => {
      stub(nodeClient, 'findIndexingNodes', resolves(found(provider('A', '9'))))
      const big = Array.from({ length: 150 }, (_, i) => ({ id: i }))
      stub(nodeClient, 'queryAssets', resolves(envelope(big, 150)))
      const result = await handlers.get('queryAssets')!({ chainId: 1 })
      const parsed = parse(result) as {
        result: { results: unknown[]; totalResults: number; truncated?: boolean }
      }
      expect(parsed.result.results.length).to.equal(100)
      expect(parsed.result.totalResults, 'the real total is preserved').to.equal(150)
      expect(parsed.result.truncated).to.equal(true)
    })
  })
})

describe('boundQueryResult (pure)', () => {
  it('passes a well-sized envelope through unchanged', () => {
    const r = { results: [{ a: 1 }], totalResults: 1 }
    expect(boundQueryResult(r)).to.equal(r)
  })

  it('caps an over-long results array to 100 and preserves totalResults', () => {
    const r = { results: Array.from({ length: 250 }, (_, i) => i), totalResults: 9999 }
    const out = boundQueryResult(r) as {
      results: unknown[]
      totalResults: number
      truncated: boolean
      returnedResults: number
    }
    expect(out.results.length).to.equal(100)
    expect(out.totalResults).to.equal(9999)
    expect(out.truncated).to.equal(true)
    expect(out.returnedResults).to.equal(100)
  })

  it('shrinks further when the serialized page exceeds the byte ceiling', () => {
    // 60 entries, ~50 KB each -> ~3 MB, over the 1 MB ceiling: must shrink below 100.
    const blob = 'x'.repeat(50_000)
    const r = { results: Array.from({ length: 60 }, () => ({ blob })), totalResults: 60 }
    const out = boundQueryResult(r) as {
      results: unknown[]
      totalResults: number
      truncated: boolean
    }
    expect(out.truncated).to.equal(true)
    expect(out.results.length).to.be.lessThan(60)
    // The real contract is the byte ceiling, not merely "fewer rows": the returned page must
    // actually fit under MAX_RESULT_BYTES (a single halving to 30 rows would still be ~1.5 MB).
    expect(Buffer.byteLength(JSON.stringify(out.results))).to.be.at.most(1_000_000)
    expect(out.totalResults, 'the real total is preserved').to.equal(60)
  })

  it('drops a single oversized row to zero rather than return it unbounded', () => {
    // One row alone exceeds the 1 MB ceiling; it cannot be halved to fit, so it must be removed.
    const r = { results: [{ blob: 'x'.repeat(2_000_000) }], totalResults: 1 }
    const out = boundQueryResult(r) as {
      results: unknown[]
      totalResults: number
      truncated: boolean
      returnedResults: number
    }
    expect(out.results.length).to.equal(0)
    expect(out.truncated).to.equal(true)
    expect(out.returnedResults).to.equal(0)
    expect(out.totalResults, 'the real total is preserved').to.equal(1)
    expect(Buffer.byteLength(JSON.stringify(out.results))).to.be.at.most(1_000_000)
  })

  it('bounds the whole envelope, dropping an oversized extra top-level key', () => {
    // Small rows (so the row loop never fires) but a huge extra key the lib does not strip: the
    // whole serialized response would blow the ceiling, so the extra key must be dropped while
    // totalResults and every row are kept.
    const r = {
      results: [{ a: 1 }, { b: 2 }],
      totalResults: 2,
      debug: 'x'.repeat(2_000_000)
    }
    const out = boundQueryResult(r) as {
      results: unknown[]
      totalResults: number
      truncated: boolean
      returnedResults: number
      debug?: string
    }
    expect(
      out.results.length,
      'all rows kept — only the extra key was oversized'
    ).to.equal(2)
    expect(out.debug, 'the oversized extra key is dropped').to.equal(undefined)
    expect(out.truncated).to.equal(true)
    expect(out.returnedResults).to.equal(2)
    expect(out.totalResults, 'the real total is preserved').to.equal(2)
    expect(Buffer.byteLength(JSON.stringify(out))).to.be.at.most(1_000_000)
  })

  it('keeps extra top-level keys when the whole envelope fits', () => {
    // A small envelope with extra keys is passed through unchanged (no spurious truncation marker).
    const r = { results: [{ a: 1 }], totalResults: 1, note: 'ok' }
    expect(boundQueryResult(r)).to.equal(r)
  })

  it('bounds the *returned object* (markers included), never just its results', () => {
    // 100 rows just over the byte ceiling: within the page cap, so only the byte cap bites. The
    // whole returned object — truncated/returnedResults markers and all — must fit, so the marker
    // overhead can never nudge it back over the limit.
    const row = { blob: 'x'.repeat(10_010) } // 100 * ~10 KB ≈ 1.001 MB > 1 MB
    const r = {
      results: Array.from({ length: 100 }, () => ({ ...row })),
      totalResults: 100
    }
    const out = boundQueryResult(r) as { results: unknown[]; truncated: boolean }
    expect(out.truncated).to.equal(true)
    expect(Buffer.byteLength(JSON.stringify(out))).to.be.at.most(1_000_000)
  })

  it('sizes the rebuilt object with its markers at the byte ceiling', () => {
    // The test above has ~0.5 MB of slack after one halving, so the few marker bytes are invisible
    // to it — it cannot tell whether the loop measures the object with its markers or just the rows.
    // This fixture pins that down. 101 rows trip the page cap, so exactly 100 rows enter the rebuild
    // loop. Those 100 rows serialize to 999,981 bytes WITHOUT the markers (under the ceiling) and
    // 1,000,020 WITH them (over it). Correct code measures the object it returns — markers included —
    // so it halves to 50 rows; a regression that sized only the rows (or a marker-less envelope)
    // would keep all 100 and blow the ceiling, failing the byte assertion below.
    const r = {
      results: Array.from({ length: 101 }, (_, i) => ({
        blob: 'x'.repeat(i < 51 ? 9_987 : 9_988)
      })),
      totalResults: 101
    }
    const out = boundQueryResult(r) as { results: unknown[]; truncated: boolean }
    expect(out.truncated).to.equal(true)
    expect(out.results.length).to.be.lessThan(100)
    expect(Buffer.byteLength(JSON.stringify(out))).to.be.at.most(1_000_000)
  })

  it('drops an oversized non-integer totalResults rather than smuggle it through', () => {
    // The lib does not enforce `totalResults: number`; a node could put a huge value there. Even
    // with zero rows the response must stay bounded, so a non-safe-integer total is dropped.
    const r = { results: [] as unknown[], totalResults: 'x'.repeat(2_000_000) }
    const out = boundQueryResult(r) as {
      results: unknown[]
      totalResults?: unknown
      truncated: boolean
    }
    expect(out.results.length).to.equal(0)
    expect(out.truncated).to.equal(true)
    expect(out.totalResults, 'the oversized non-integer total is dropped').to.equal(
      undefined
    )
    expect(Buffer.byteLength(JSON.stringify(out))).to.be.at.most(1_000_000)
  })

  it('returns a non-envelope value untouched', () => {
    expect(boundQueryResult(null)).to.equal(null)
    expect(boundQueryResult({ foo: 1 })).to.deep.equal({ foo: 1 })
  })
})

describe('resolveDiscoveryChain (pure)', () => {
  it('prefers the explicit chainId', () => {
    expect(resolveDiscoveryChain(8453, { filter: { chainIds: [1] } })).to.equal(8453)
  })
  it('uses the first positive-integer chain in the filter', () => {
    expect(resolveDiscoveryChain(undefined, { filter: { chainIds: [137, 1] } })).to.equal(
      137
    )
  })
  it('rejects non-array, non-numeric, zero, and negative filter chains', () => {
    expect(
      resolveDiscoveryChain(undefined, { filter: { chainIds: '137' as never } })
    ).to.equal(undefined)
    expect(
      resolveDiscoveryChain(undefined, { filter: { chainIds: ['137' as never] } })
    ).to.equal(undefined)
    expect(resolveDiscoveryChain(undefined, { filter: { chainIds: [0] } })).to.equal(
      undefined
    )
    expect(resolveDiscoveryChain(undefined, { filter: { chainIds: [-5] } })).to.equal(
      undefined
    )
    expect(resolveDiscoveryChain(undefined, {})).to.equal(undefined)
  })
})
