import { expect } from 'chai'
import {
  parseList,
  parseChainIds,
  parseTypes,
  parseCount,
  parseJsonObject,
  buildAssetsQuery,
  buildOrdersQuery,
  buildTagsQuery,
  buildOwnersQuery,
  buildStatsQuery,
  buildEscrowEventsQuery,
  buildAccessListsQuery,
  parseEventType,
  parseSingleChainId,
  bestDialAddress,
  pickBestIndexingProvider,
  parseBlockHeight
} from '../../../tools/indexingQueryHelpers.js'
import type { IndexingProviderMatch } from '@oceanprotocol/lib'

/**
 * Infra-free unit tests for the pure indexing-query helpers: the flag -> typed-request
 * builders and the node-selection helpers. No network, no libp2p — just the rules that turn
 * tool arguments into the request objects ocean.js sends a node.
 */
describe('indexingQueryHelpers (pure)', function () {
  describe('scalar parsers', function () {
    it('parseList trims, drops empties, and treats undefined as []', function () {
      expect(parseList(undefined)).to.deep.equal([])
      expect(parseList('')).to.deep.equal([])
      expect(parseList(' a , b ,, c ')).to.deep.equal(['a', 'b', 'c'])
    })

    it('parseChainIds accepts positive ints and rejects the rest', function () {
      expect(parseChainIds('1,8453')).to.deep.equal([1, 8453])
      expect(() => parseChainIds('0')).to.throw(/positive integer/)
      expect(() => parseChainIds('-5')).to.throw(/positive integer/)
      expect(() => parseChainIds('abc')).to.throw(/positive integer/)
    })

    it('parseTypes accepts only dataset|algorithm (case-insensitive)', function () {
      expect(parseTypes('Dataset,ALGORITHM')).to.deep.equal(['dataset', 'algorithm'])
      expect(() => parseTypes('service')).to.throw(/dataset.*algorithm/)
    })

    it('parseCount requires a positive integer or undefined', function () {
      expect(parseCount(undefined, 'page')).to.equal(undefined)
      expect(parseCount('', 'page')).to.equal(undefined)
      expect(parseCount('3', 'size')).to.equal(3)
      expect(() => parseCount('0', 'size')).to.throw(/size/)
      expect(() => parseCount('x', 'page')).to.throw(/page/)
    })

    it('parseJsonObject requires a JSON object', function () {
      expect(parseJsonObject('{"a":1}', 'query')).to.deep.equal({ a: 1 })
      expect(() => parseJsonObject('[1,2]', 'query')).to.throw(/must be a JSON object/)
      expect(() => parseJsonObject('nope', 'query')).to.throw(/not valid JSON/)
    })
  })

  describe('buildAssetsQuery', function () {
    it('maps convenience flags to a typed filter + sort + paging', function () {
      const q = buildAssetsQuery({
        chain: '8453,1',
        text: 'ocean',
        owner: '0xabc',
        type: 'dataset',
        tag: 'ml,ai',
        sort: 'created',
        sortOrder: 'desc',
        page: '2',
        size: '50'
      })
      expect(q.filter).to.deep.equal({
        chainIds: [8453, 1],
        text: 'ocean',
        owners: ['0xabc'],
        types: ['dataset'],
        tags: ['ml', 'ai']
      })
      expect(q.sort).to.deep.equal({ by: 'created', order: 'desc' })
      expect(q.page).to.equal(2)
      expect(q.size).to.equal(50)
    })

    it('omits filter entirely when no filter flags are set', function () {
      expect(buildAssetsQuery({})).to.deep.equal({})
    })

    it('rejects an unknown sort key and a bad sort order', function () {
      expect(() => buildAssetsQuery({ sort: 'bogus' })).to.throw(/Invalid sort/)
      expect(() => buildAssetsQuery({ sort: 'created', sortOrder: 'up' })).to.throw(
        /sortOrder/
      )
    })

    it('query is a verbatim escape hatch that ignores convenience flags', function () {
      const q = buildAssetsQuery({
        chain: '1',
        query: '{"filter":{"text":"raw"},"size":5}'
      })
      expect(q).to.deep.equal({ filter: { text: 'raw' }, size: 5 })
    })
  })

  describe('buildOrdersQuery', function () {
    it('requires exactly one account', function () {
      expect(() => buildOrdersQuery({})).to.throw(/needs an account/)
      expect(() => buildOrdersQuery({ consumer: '0x1', payer: '0x2' })).to.throw(
        /only one of/
      )
    })

    it('builds a consumer filter with optional did/datatoken', function () {
      const q = buildOrdersQuery({
        consumer: '0xcafe',
        did: 'did:op:1,did:op:2',
        datatoken: '0xdt',
        size: '10'
      })
      expect(q.filter).to.deep.equal({
        consumer: '0xcafe',
        dids: ['did:op:1', 'did:op:2'],
        datatokenAddresses: ['0xdt']
      })
      expect(q.size).to.equal(10)
    })
  })

  describe('buildTagsQuery / buildOwnersQuery', function () {
    it('maps by and rejects an unknown value', function () {
      expect(buildTagsQuery({ by: 'orders', size: '5' })).to.deep.equal({
        by: 'orders',
        size: 5
      })
      expect(() => buildOwnersQuery({ by: 'nope' })).to.throw(/Invalid by/)
    })

    it('builds owners filter from chain/type only', function () {
      const q = buildOwnersQuery({ chain: '8453', type: 'algorithm' })
      expect(q.filter).to.deep.equal({
        chainIds: [8453],
        types: ['algorithm']
      })
    })
  })

  describe('bestDialAddress', function () {
    const PEER = '16Uiu2HAmPeer'
    it('falls back to the bare peer id when no multiaddr was announced', function () {
      expect(bestDialAddress(PEER, undefined)).to.equal(PEER)
      expect(bestDialAddress(PEER, [])).to.equal(PEER)
    })

    it('prefers a dns tcp multiaddr and appends /p2p/<peerId>', function () {
      const addr = bestDialAddress(PEER, [
        { toString: () => '/dns4/node.example.com/ws/tcp/9001' },
        { toString: () => '/dns4/node.example.com/tcp/9000' }
      ])
      expect(addr).to.equal('/dns4/node.example.com/tcp/9000/p2p/' + PEER)
    })

    it('uses an ip tcp multiaddr when no dns one exists, skipping ws/relay forms', function () {
      const addr = bestDialAddress(PEER, [
        { toString: () => '/ip4/1.2.3.4/tcp/9001/tls/sni/x.libp2p.direct/ws' },
        { toString: () => '/ip4/1.2.3.4/tcp/9000' }
      ])
      expect(addr).to.equal('/ip4/1.2.3.4/tcp/9000/p2p/' + PEER)
    })

    it('does not double-append when the multiaddr already carries /p2p/', function () {
      const full = '/dns4/node.example.com/tcp/9000/p2p/' + PEER
      expect(bestDialAddress(PEER, [{ toString: () => full }])).to.equal(full)
    })

    it('falls back to the peer id when only ws/relay addresses were announced', function () {
      expect(
        bestDialAddress(PEER, [{ toString: () => '/dns4/node.example.com/tcp/9001/ws' }])
      ).to.equal(PEER)
    })
  })

  describe('buildStatsQuery', function () {
    it('maps chain/owner/type into a filter', function () {
      expect(
        buildStatsQuery({ chain: '1,8453', owner: '0xa', type: 'dataset' })
      ).to.deep.equal({
        filter: { chainIds: [1, 8453], owners: ['0xa'], types: ['dataset'] }
      })
    })
    it('is an empty request with no flags, and query overrides', function () {
      expect(buildStatsQuery({})).to.deep.equal({})
      expect(
        buildStatsQuery({ chain: '1', query: '{"filter":{"owners":["0xz"]}}' })
      ).to.deep.equal({ filter: { owners: ['0xz'] } })
    })
  })

  describe('buildEscrowEventsQuery', function () {
    it('maps a single chain, validated event type, parties, sort and paging', function () {
      const q = buildEscrowEventsQuery({
        chain: '8453',
        eventType: 'lock', // case-insensitive -> canonical "Lock"
        payer: '0xp',
        payee: '0xq',
        token: '0xt',
        reclaimable: true,
        sortOrder: 'asc',
        page: '1',
        size: '20'
      })
      expect(q).to.deep.equal({
        filter: {
          chainId: 8453,
          eventType: 'Lock',
          payer: '0xp',
          payee: '0xq',
          token: '0xt',
          reclaimable: true
        },
        sort: { by: 'block', order: 'asc' },
        page: 1,
        size: 20
      })
    })
    it('rejects a bad event type, chain, and sort order', function () {
      expect(() => buildEscrowEventsQuery({ eventType: 'nope' })).to.throw(/eventType/)
      expect(() => buildEscrowEventsQuery({ chain: '1,2' })).to.throw(
        /single positive integer/
      )
      expect(() => buildEscrowEventsQuery({ sortOrder: 'up' })).to.throw(/sortOrder/)
    })
  })

  describe('buildAccessListsQuery', function () {
    it('maps chainIds/wallet/contract addresses and paging', function () {
      expect(
        buildAccessListsQuery({
          chain: '8453',
          wallet: '0xw',
          contract: '0xc1,0xc2',
          size: '5'
        })
      ).to.deep.equal({
        filter: {
          chainIds: [8453],
          wallet: '0xw',
          contractAddresses: ['0xc1', '0xc2']
        },
        size: 5
      })
    })
  })

  describe('parseEventType / parseSingleChainId', function () {
    it('parseEventType is case-insensitive and canonicalizes', function () {
      expect(parseEventType('WITHDRAW')).to.equal('Withdraw')
      expect(parseEventType('locksponsored')).to.equal('LockSponsored')
      expect(() => parseEventType('Minted')).to.throw(/Auth, Lock/)
    })
    it('parseSingleChainId requires one positive integer', function () {
      expect(parseSingleChainId(' 137 ')).to.equal(137)
      expect(() => parseSingleChainId('0')).to.throw(/single positive integer/)
      expect(() => parseSingleChainId('x')).to.throw(/single positive integer/)
    })
  })

  describe('pickBestIndexingProvider', function () {
    const match = (nodeId: string, block: string): IndexingProviderMatch => ({
      node: { nodeId, multiaddress: [] },
      indexer: { chainId: '8453', network: 'base', block }
    })

    it('returns undefined for an empty list', function () {
      expect(pickBestIndexingProvider([])).to.equal(undefined)
    })

    it('picks the node with the highest last-indexed block', function () {
      const best = pickBestIndexingProvider([
        match('low', '100'),
        match('high', '900'),
        match('mid', '500')
      ])
      expect(best?.node.nodeId).to.equal('high')
    })

    it('compares block heights numerically, not lexicographically', function () {
      // "1000" < "9" as strings, but 1000 > 9 as numbers — must pick "1000".
      const best = pickBestIndexingProvider([match('a', '9'), match('b', '1000')])
      expect(best?.node.nodeId).to.equal('b')
    })

    it('handles block heights beyond Number.MAX_SAFE_INTEGER (BigInt compare)', function () {
      const huge = '9007199254740993' // 2^53 + 1
      const bigger = '9007199254740999'
      const best = pickBestIndexingProvider([match('a', huge), match('b', bigger)])
      expect(best?.node.nodeId).to.equal('b')
    })

    it('keeps the first-seen node on a tie (stable, DHT order)', function () {
      const best = pickBestIndexingProvider([
        match('first', '500'),
        match('second', '500')
      ])
      expect(best?.node.nodeId).to.equal('first')
    })

    it('ranks a malformed/missing block below any real height', function () {
      const best = pickBestIndexingProvider([
        match('bad', 'not-a-number'),
        match('good', '1')
      ])
      expect(best?.node.nodeId).to.equal('good')
      // All-malformed: still returns something (the first), never undefined.
      expect(
        pickBestIndexingProvider([match('x', ''), match('y', 'nope')])?.node.nodeId
      ).to.equal('x')
    })
  })

  describe('parseBlockHeight', function () {
    it('parses decimal strings and rejects the rest as -1n', function () {
      expect(parseBlockHeight('42')).to.equal(42n)
      expect(parseBlockHeight(42)).to.equal(42n)
      expect(parseBlockHeight('  7 ')).to.equal(7n)
      expect(parseBlockHeight('0x10')).to.equal(-1n)
      expect(parseBlockHeight('')).to.equal(-1n)
      expect(parseBlockHeight(undefined)).to.equal(-1n)
      expect(parseBlockHeight(null)).to.equal(-1n)
    })
  })
})
