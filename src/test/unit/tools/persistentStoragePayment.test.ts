import { expect } from 'chai'

import { NodeClient } from '../../../clients/nodeClient.js'
import {
  registerP2pProviderTools,
  bucketEscrowGate
} from '../../../tools/p2pProviderTools.js'
import type { EscrowPreflightResult } from '../../../tools/escrowPreflight.js'

type Handler = (args: Record<string, unknown>) => Promise<{
  content: { type: string; text: string }[]
  isError?: boolean
}>

const NODE_ID = '16Uiu2HAmR9z4EhF9zoZcErrdcEJKCjfTpXJfBcmbNppbT3QYtBpi'
const TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const PAYEE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const PAYER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const ESCROW = '0x0000000000000000000000000000000000000099'
const UUID = 'b1f1c0de-0000-4000-8000-000000000000'
// Gate stubs: BLOCK returns an isError payload; PASS returns undefined (proceed).
const BLOCK = () =>
  Promise.resolve({
    content: [
      { type: 'text', text: JSON.stringify({ error: 'escrow_preflight_failed' }) }
    ],
    isError: true as const
  })
const PASS = () => Promise.resolve(undefined)

/** Unsigned JWT-shaped token — decodeAuthTokenAddress only base64url-decodes the payload. */
function fakeAuthToken(address = PAYER): string {
  const payload = Buffer.from(JSON.stringify({ address })).toString('base64url')
  return `header.${payload}.signature`
}

// ── minimal stub harness (same shape as serviceTools.test.ts) ──────────────────────────────────
type Stub = { called: boolean; callCount: number; calls: unknown[][] }
const restores: Array<() => void> = []

function stub<T extends object, K extends keyof T>(
  target: T,
  method: K,
  impl?: (...args: unknown[]) => unknown
): Stub {
  const original = target[method]
  const record: Stub = { called: false, callCount: 0, calls: [] }
  const replacement = (...args: unknown[]) => {
    record.called = true
    record.callCount += 1
    record.calls.push(args)
    return impl ? impl(...args) : Promise.resolve({})
  }
  ;(target as Record<K, unknown>)[method] = replacement as T[K]
  restores.push(() => {
    ;(target as Record<K, unknown>)[method] = original
  })
  return record
}

function restoreAll() {
  while (restores.length) restores.pop()!()
}

function registerAndCollect(
  nodeClient: NodeClient,
  evmRegistry?: unknown,
  bucketGate?: unknown
) {
  const handlers = new Map<string, Handler>()
  const server = {
    registerTool(name: string, _config: unknown, handler: Handler) {
      handlers.set(name, handler)
    }
  }
  registerP2pProviderTools({
    server: server as never,
    nodeClient,
    evmRegistry: evmRegistry as never,
    bucketGate: bucketGate as never
  })
  return handlers
}

function parse(result: { content: { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0].text)
}

function preflightResult(
  canStartThisJob: boolean,
  payerFundingUncertain = false
): EscrowPreflightResult {
  return {
    ready: canStartThisJob,
    canStartThisJob,
    payerFundingUncertain,
    reason: canStartThisJob ? undefined : 'insufficient_funds',
    payer: PAYER,
    payee: PAYEE,
    token: TOKEN,
    chainId: 8453,
    escrowAddress: ESCROW,
    required: {
      amount: '9000000000000000000',
      parallelJobs: 1,
      maxLockedAmount: '9000000000000000000',
      maxLockSeconds: '90600',
      maxLockCounts: '1',
      minLockSeconds: '4200'
    },
    current: { funds: '0', authorization: { exists: false } },
    shortfalls: ['escrow funds 0 < 9000000000000000000']
  }
}

const QUOTE = {
  escrowAddress: ESCROW,
  payee: PAYEE,
  token: TOKEN,
  chainId: 8453,
  amount: '9', // HUMAN units
  minLockSeconds: 4200
}

// A converter that stands in for amountToUnits: 9 human -> 9e18 base (18 decimals), no RPC.
const convertToBaseUnits = () => Promise.resolve('9000000000000000000')
const fakeEvmRegistry = {} as never

describe('bucketEscrowGate', () => {
  afterEach(restoreAll)

  it('converts the HUMAN quote amount to base units and runs the preflight with parallelJobs:1', async () => {
    let seen: Record<string, unknown> | undefined
    const gate = await bucketEscrowGate({
      evmRegistry: fakeEvmRegistry,
      command: 'createPersistentStorageBucket',
      payer: PAYER,
      quote: QUOTE,
      subsidyProviders: ['0xabc'],
      convertToBaseUnits,
      runPreflight: (p: Record<string, unknown>) => {
        seen = p
        return Promise.resolve(preflightResult(true))
      }
    })
    expect(gate).to.equal(undefined) // passes
    expect(seen).to.not.equal(undefined)
    const payment = seen!.payment as Record<string, unknown>
    // The base-unit amount (not the human '9') reaches the preflight.
    expect(payment.amount).to.equal('9000000000000000000')
    expect(payment.minLockSeconds).to.equal(4200)
    expect(seen!.parallelJobs).to.equal(1)
    expect(seen!.subsidyProviders).to.deep.equal(['0xabc'])
    expect(seen!.caller).to.equal('storage_gate')
  })

  it('feeds the converter the HUMAN amount with the quote token+chain (direction lock, 6-decimals)', async () => {
    let args: unknown[] | undefined
    let seen: Record<string, unknown> | undefined
    await bucketEscrowGate({
      evmRegistry: fakeEvmRegistry,
      command: 'createPersistentStorageBucket',
      payer: PAYER,
      quote: QUOTE,
      convertToBaseUnits: (...a: unknown[]) => {
        args = a
        return Promise.resolve('9000000') // 9 USDC @ 6 decimals
      },
      runPreflight: (p: Record<string, unknown>) => {
        seen = p
        return Promise.resolve(preflightResult(true))
      }
    })
    // (evmRegistry, chainId, payer, token, humanAmount) — human '9', NOT a base value.
    expect(args![1]).to.equal(8453)
    expect(args![2]).to.equal(PAYER)
    expect(args![3]).to.equal(TOKEN)
    expect(args![4]).to.equal('9')
    expect((seen!.payment as Record<string, unknown>).amount).to.equal('9000000')
  })

  it('falls back to the request chain/token when the quote omits them', async () => {
    let args: unknown[] | undefined
    await bucketEscrowGate({
      evmRegistry: fakeEvmRegistry,
      command: 'createPersistentStorageBucket',
      payer: PAYER,
      quote: { escrowAddress: ESCROW, payee: PAYEE, amount: '9', minLockSeconds: 4200 },
      fallbackChainId: 8453,
      fallbackToken: TOKEN,
      convertToBaseUnits: (...a: unknown[]) => {
        args = a
        return Promise.resolve('9000000000000000000')
      },
      runPreflight: () => Promise.resolve(preflightResult(true))
    })
    expect(args![1]).to.equal(8453)
    expect(args![3]).to.equal(TOKEN)
  })

  it('blocks with escrow_preflight_failed when escrow cannot back the pack', async () => {
    const gate = await bucketEscrowGate({
      evmRegistry: fakeEvmRegistry,
      command: 'createPersistentStorageBucket',
      payer: PAYER,
      quote: QUOTE,
      convertToBaseUnits,
      runPreflight: () => Promise.resolve(preflightResult(false))
    })
    expect(gate).to.not.equal(undefined)
    expect(gate!.isError).to.equal(true)
    const body = parse(gate!)
    expect(body.error).to.equal('escrow_preflight_failed')
    expect(body.message).to.contain('skipEscrowPreflight')
    expect((body.preflight as Record<string, unknown>).canStartThisJob).to.equal(false)
  })

  it('proceeds when payer funding is uncertain (a subsidy provider may cover the lock)', async () => {
    const gate = await bucketEscrowGate({
      evmRegistry: fakeEvmRegistry,
      command: 'createPersistentStorageBucket',
      payer: PAYER,
      quote: QUOTE,
      subsidyProviders: ['0xabc'],
      convertToBaseUnits,
      runPreflight: () => Promise.resolve(preflightResult(false, true))
    })
    expect(gate).to.equal(undefined)
  })

  it('is a no-op (never calls the preflight) without evmRegistry / payer / escrow, or when skipped', async () => {
    let ran = 0
    const runPreflight = () => {
      ran += 1
      return Promise.resolve(preflightResult(false))
    }
    const base = {
      command: 'createPersistentStorageBucket',
      payer: PAYER,
      quote: QUOTE,
      convertToBaseUnits,
      runPreflight
    }
    expect(await bucketEscrowGate({ ...base, evmRegistry: undefined })).to.equal(
      undefined
    )
    expect(
      await bucketEscrowGate({ ...base, evmRegistry: fakeEvmRegistry, skip: true })
    ).to.equal(undefined)
    expect(
      await bucketEscrowGate({ ...base, evmRegistry: fakeEvmRegistry, payer: undefined })
    ).to.equal(undefined)
    expect(
      await bucketEscrowGate({
        ...base,
        evmRegistry: fakeEvmRegistry,
        quote: { ...QUOTE, escrowAddress: undefined }
      })
    ).to.equal(undefined)
    expect(ran).to.equal(0)
  })

  it('free pack (amount 0): proceeds without converting or running the preflight', async () => {
    let converted = 0
    let ran = 0
    const gate = await bucketEscrowGate({
      evmRegistry: fakeEvmRegistry,
      command: 'createPersistentStorageBucket',
      payer: PAYER,
      quote: { ...QUOTE, amount: '0' },
      convertToBaseUnits: () => {
        converted += 1
        return Promise.resolve('0')
      },
      runPreflight: () => {
        ran += 1
        return Promise.resolve(preflightResult(false))
      }
    })
    // A free pack moves no funds: the gate short-circuits before any conversion / preflight.
    expect(gate).to.equal(undefined)
    expect(converted).to.equal(0)
    expect(ran).to.equal(0)
  })

  it('is best-effort: proceeds (undefined) if the amount conversion throws', async () => {
    const gate = await bucketEscrowGate({
      evmRegistry: fakeEvmRegistry,
      command: 'createPersistentStorageBucket',
      payer: PAYER,
      quote: QUOTE,
      convertToBaseUnits: () => Promise.reject(new Error('no rpc')),
      runPreflight: () => Promise.resolve(preflightResult(false))
    })
    expect(gate).to.equal(undefined)
  })
})

describe('persistent-storage payment tools', () => {
  afterEach(restoreAll)

  // evmRegistry omitted → the real bucketEscrowGate short-circuits (no RPC), so these tests
  // exercise the quote/create/pay wiring, not the gate (which is covered directly above).
  it('registers the paid-storage tools', () => {
    const handlers = registerAndCollect(new NodeClient())
    for (const name of [
      'createPersistentStorageBucket',
      'listPersistentStoragePacks',
      'initializePersistentStoragePayment',
      'payPersistentStorageBucket'
    ]) {
      expect(handlers.has(name), name).to.equal(true)
    }
  })

  it('listPersistentStoragePacks is public (no auth) and forwards the chainId filter', async () => {
    const nodeClient = new NodeClient()
    const list = stub(nodeClient, 'listPersistentStoragePacks', () =>
      Promise.resolve({ packs: [] })
    )
    const handlers = registerAndCollect(nodeClient)
    const res = await handlers.get('listPersistentStoragePacks')!({
      nodeId: NODE_ID,
      chainId: 8453
    })
    expect(res.isError).to.not.equal(true)
    expect(list.called).to.equal(true)
    expect(list.calls[0][1]).to.equal(8453) // (node, chainId, timeout)
  })

  it('createPersistentStorageBucket free path: no pack fields, no quote, no idempotency key', async () => {
    const nodeClient = new NodeClient()
    const init = stub(nodeClient, 'initializePersistentStoragePayment')
    const create = stub(nodeClient, 'createPersistentStorageBucket', () =>
      Promise.resolve({ bucketId: 'b1' })
    )
    const handlers = registerAndCollect(nodeClient)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      accessLists: [{ a: 1 }]
    })
    expect(res.isError).to.not.equal(true)
    expect(init.called).to.equal(false)
    expect(create.called).to.equal(true)
    const payload = create.calls[0][2] as Record<string, unknown>
    expect(payload.packId).to.equal(undefined)
    expect(payload.idempotencyKey).to.equal(undefined)
  })

  it('createPersistentStorageBucket rejects a partial paid request (packId without feeToken/chainId)', async () => {
    const nodeClient = new NodeClient()
    const init = stub(nodeClient, 'initializePersistentStoragePayment')
    const create = stub(nodeClient, 'createPersistentStorageBucket')
    const handlers = registerAndCollect(nodeClient)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      packId: 'medium'
    })
    expect(res.isError).to.equal(true)
    expect(parse(res).error).to.equal('invalid_request')
    expect(init.called).to.equal(false)
    expect(create.called).to.equal(false)
  })

  it('createPersistentStorageBucket paid path quotes, then creates with pack fields + a supplied idempotencyKey', async () => {
    const nodeClient = new NodeClient()
    const init = stub(nodeClient, 'initializePersistentStoragePayment', () =>
      Promise.resolve(QUOTE)
    )
    const create = stub(nodeClient, 'createPersistentStorageBucket', () =>
      Promise.resolve({ bucketId: UUID })
    )
    const handlers = registerAndCollect(nodeClient, undefined, PASS)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium',
      subsidyProviders: ['0xabc'],
      writeAccessLists: [{ w: 1 }],
      label: 'mine',
      idempotencyKey: UUID
    })
    expect(res.isError).to.not.equal(true)
    expect(init.called).to.equal(true)
    expect(create.called).to.equal(true)
    const payload = create.calls[0][2] as Record<string, unknown>
    expect(payload.packId).to.equal('medium')
    expect(payload.feeToken).to.equal(TOKEN)
    expect(payload.chainId).to.equal(8453)
    expect(payload.idempotencyKey).to.equal(UUID)
    expect(payload.subsidyProviders).to.deep.equal(['0xabc'])
    expect(payload.writeAccessLists).to.deep.equal([{ w: 1 }])
    expect(payload.label).to.equal('mine')
  })

  it('createPersistentStorageBucket auto-generates + echoes an idempotencyKey when omitted (paid)', async () => {
    const nodeClient = new NodeClient()
    stub(nodeClient, 'initializePersistentStoragePayment', () => Promise.resolve(QUOTE))
    const create = stub(
      nodeClient,
      'createPersistentStorageBucket',
      (...a: unknown[]) => {
        const key = (a[2] as Record<string, unknown>).idempotencyKey as string
        return Promise.resolve({ bucketId: key })
      }
    )
    const handlers = registerAndCollect(nodeClient, undefined, PASS)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium'
    })
    expect(res.isError).to.not.equal(true)
    const sentKey = (create.calls[0][2] as Record<string, unknown>)
      .idempotencyKey as string
    // A UUIDv4 was generated and forwarded as the bucketId...
    expect(sentKey).to.match(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    )
    // ...and echoed back so the agent can retry with the same key.
    expect(parse(res).result).to.have.property('idempotencyKey', sentKey)
  })

  it('createPersistentStorageBucket rejects a non-UUIDv4 idempotencyKey before any node call', async () => {
    const nodeClient = new NodeClient()
    const init = stub(nodeClient, 'initializePersistentStoragePayment')
    const create = stub(nodeClient, 'createPersistentStorageBucket')
    const handlers = registerAndCollect(nodeClient, undefined, PASS)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium',
      idempotencyKey: 'not-a-uuid'
    })
    expect(res.isError).to.equal(true)
    expect(parse(res).error).to.equal('invalid_request')
    expect(init.called).to.equal(false)
    expect(create.called).to.equal(false)
  })

  it('createPersistentStorageBucket is BLOCKED by the gate before charging', async () => {
    const nodeClient = new NodeClient()
    stub(nodeClient, 'initializePersistentStoragePayment', () => Promise.resolve(QUOTE))
    const create = stub(nodeClient, 'createPersistentStorageBucket')
    const handlers = registerAndCollect(nodeClient, {}, BLOCK)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium'
    })
    expect(res.isError).to.equal(true)
    expect(parse(res).error).to.equal('escrow_preflight_failed')
    expect(create.called).to.equal(false) // never charged
  })

  it('skipEscrowPreflight bypasses the gate AND the quote on create', async () => {
    const nodeClient = new NodeClient()
    const init = stub(nodeClient, 'initializePersistentStoragePayment')
    const create = stub(nodeClient, 'createPersistentStorageBucket', () =>
      Promise.resolve({ bucketId: UUID })
    )
    // Gate would block, but skip must prevent it from being consulted at all.
    const handlers = registerAndCollect(nodeClient, {}, BLOCK)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium',
      skipEscrowPreflight: true
    })
    expect(res.isError).to.not.equal(true)
    expect(init.called).to.equal(false) // quote skipped
    expect(create.called).to.equal(true)
  })

  it('createPersistentStorageBucket with a completeSignature skips the quote/gate (one-shot credential)', async () => {
    const nodeClient = new NodeClient()
    const init = stub(nodeClient, 'initializePersistentStoragePayment')
    const create = stub(nodeClient, 'createPersistentStorageBucket', () =>
      Promise.resolve({ bucketId: UUID })
    )
    // A one-shot completeSignature is bound to the create command and its nonce is single-use, so
    // it cannot authorize the read-only quote. The gate would block, but it must never be consulted:
    // the paid create proceeds and the node enforces payment on the single create call.
    const handlers = registerAndCollect(nodeClient, {}, BLOCK)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      completeSignature: { consumerAddress: PAYER, nonce: '1', signature: '0xsig' },
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium'
    })
    expect(res.isError).to.not.equal(true)
    expect(init.called).to.equal(false) // quote skipped
    expect(create.called).to.equal(true)
  })

  it('createPersistentStorageBucket echoes the generated idempotencyKey on a create failure', async () => {
    const nodeClient = new NodeClient()
    stub(nodeClient, 'initializePersistentStoragePayment', () => Promise.resolve(QUOTE))
    // Simulate a failure AFTER the node may have accepted the create (e.g. a timeout).
    stub(nodeClient, 'createPersistentStorageBucket', () =>
      Promise.reject(new Error('create boom'))
    )
    const handlers = registerAndCollect(nodeClient, undefined, PASS)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium'
    })
    expect(res.isError).to.equal(true)
    // The caller MUST be able to retry with the SAME key to reach node dedup.
    expect(parse(res).idempotencyKey).to.match(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    )
  })

  it('createPersistentStorageBucket surfaces a quote failure as isError, without charging', async () => {
    const nodeClient = new NodeClient()
    stub(nodeClient, 'initializePersistentStoragePayment', () =>
      Promise.reject(new Error('quote boom'))
    )
    const create = stub(nodeClient, 'createPersistentStorageBucket')
    const handlers = registerAndCollect(nodeClient, {}, PASS)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium'
    })
    expect(res.isError).to.equal(true)
    expect(create.called).to.equal(false)
  })

  it('createPersistentStorageBucket surfaces pendingRecovery with a payBucket nextStep', async () => {
    const nodeClient = new NodeClient()
    stub(nodeClient, 'initializePersistentStoragePayment', () => Promise.resolve(QUOTE))
    stub(nodeClient, 'createPersistentStorageBucket', () =>
      Promise.resolve({ bucketId: UUID, pendingRecovery: true })
    )
    const handlers = registerAndCollect(nodeClient, undefined, PASS)
    const res = await handlers.get('createPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium',
      idempotencyKey: UUID
    })
    const result = parse(res).result as Record<string, unknown>
    expect(result.pendingRecovery).to.equal(true)
    const nextStep = result.nextStep as Record<string, unknown>
    expect(nextStep.action).to.equal('payPersistentStorageBucket')
    expect(nextStep.bucketId).to.equal(UUID)
  })

  it('rejects create/pay/initialize when neither authToken nor completeSignature is given', async () => {
    const handlers = registerAndCollect(new NodeClient())
    for (const name of [
      'createPersistentStorageBucket',
      'payPersistentStorageBucket',
      'initializePersistentStoragePayment'
    ]) {
      const res = await handlers.get(name)!({ nodeId: NODE_ID })
      expect(res.isError, name).to.equal(true)
    }
  })

  for (const sel of [
    { feeToken: TOKEN },
    { chainId: 8453 },
    { chainId: 8453, packId: 'm' }
  ]) {
    it(`rejects a partial paid create: ${JSON.stringify(sel)}`, async () => {
      const nodeClient = new NodeClient()
      const create = stub(nodeClient, 'createPersistentStorageBucket')
      const handlers = registerAndCollect(nodeClient)
      const res = await handlers.get('createPersistentStorageBucket')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        ...sel
      })
      expect(res.isError).to.equal(true)
      expect(parse(res).error).to.equal('invalid_request')
      expect(create.called).to.equal(false)
    })
  }

  it('payPersistentStorageBucket quotes then settles the named bucket', async () => {
    const nodeClient = new NodeClient()
    const init = stub(nodeClient, 'initializePersistentStoragePayment', () =>
      Promise.resolve(QUOTE)
    )
    const pay = stub(nodeClient, 'payPersistentStorageBucket', () =>
      Promise.resolve({ bucketId: 'b9' })
    )
    const handlers = registerAndCollect(nodeClient, undefined, PASS)
    const res = await handlers.get('payPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      bucketId: 'b9',
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'large'
    })
    expect(res.isError).to.not.equal(true)
    expect(init.called).to.equal(true)
    expect(init.calls[0][3]).to.equal('b9') // (node, auth, selection, bucketId, timeout)
    expect(pay.called).to.equal(true)
    expect(pay.calls[0][2]).to.equal('b9') // (node, auth, bucketId, selection, timeout)
  })

  it('payPersistentStorageBucket is BLOCKED by the gate before settling', async () => {
    const nodeClient = new NodeClient()
    stub(nodeClient, 'initializePersistentStoragePayment', () => Promise.resolve(QUOTE))
    const pay = stub(nodeClient, 'payPersistentStorageBucket')
    const handlers = registerAndCollect(nodeClient, {}, BLOCK)
    const res = await handlers.get('payPersistentStorageBucket')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      bucketId: 'b9',
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'large'
    })
    expect(res.isError).to.equal(true)
    expect(parse(res).error).to.equal('escrow_preflight_failed')
    expect(pay.called).to.equal(false)
  })

  it('initializePersistentStoragePayment forwards the selection + bucketId and is read-only', async () => {
    const nodeClient = new NodeClient()
    const init = stub(nodeClient, 'initializePersistentStoragePayment', () =>
      Promise.resolve(QUOTE)
    )
    const create = stub(nodeClient, 'createPersistentStorageBucket')
    const pay = stub(nodeClient, 'payPersistentStorageBucket')
    const handlers = registerAndCollect(nodeClient)
    const res = await handlers.get('initializePersistentStoragePayment')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium',
      subsidyProviders: ['0xabc'],
      bucketId: 'bz'
    })
    expect(res.isError).to.not.equal(true)
    expect(init.calls[0][2]).to.deep.equal({
      chainId: 8453,
      feeToken: TOKEN,
      packId: 'medium',
      subsidyProviders: ['0xabc']
    })
    expect(init.calls[0][3]).to.equal('bz')
    expect(create.called).to.equal(false)
    expect(pay.called).to.equal(false)
  })
})

describe('compute user-mounted buckets (ocean-node #1679)', () => {
  afterEach(restoreAll)

  const BUCKETS = [{ bucketId: 'b-ro' }, { bucketId: 'b-rw', mode: 'rw' }]
  const computeArgs: Record<string, unknown> = {
    nodeId: NODE_ID,
    authToken: fakeAuthToken(),
    computeEnv: 'env-1',
    datasets: [{ documentId: 'did:op:1', serviceId: '0', transferTxId: '0x0' }],
    algorithm: {},
    maxJobDuration: 60,
    token: TOKEN,
    resources: [] as unknown[],
    chainId: 8453
  }

  it('computeStart forwards buckets to the node (gate is a no-op without evmRegistry)', async () => {
    const nodeClient = new NodeClient()
    const start = stub(nodeClient, 'computeStart', () => Promise.resolve({ jobId: 'j1' }))
    const handlers = registerAndCollect(nodeClient)
    const res = await handlers.get('computeStart')!({ ...computeArgs, buckets: BUCKETS })
    expect(res.isError).to.not.equal(true)
    expect((start.calls[0][3] as Record<string, unknown>).buckets).to.deep.equal(BUCKETS)
  })

  it('computeStart omits buckets when not supplied', async () => {
    const nodeClient = new NodeClient()
    const start = stub(nodeClient, 'computeStart', () => Promise.resolve({ jobId: 'j1' }))
    const handlers = registerAndCollect(nodeClient)
    await handlers.get('computeStart')!(computeArgs)
    expect((start.calls[0][3] as Record<string, unknown>).buckets).to.equal(undefined)
  })

  it('freeComputeStart forwards buckets to the node', async () => {
    const nodeClient = new NodeClient()
    const start = stub(nodeClient, 'freeComputeStart', () =>
      Promise.resolve({ jobId: 'j1' })
    )
    const handlers = registerAndCollect(nodeClient)
    const res = await handlers.get('freeComputeStart')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      computeEnv: 'env-1',
      datasets: [{ documentId: 'did:op:1', serviceId: '0', transferTxId: '0x0' }],
      algorithm: {},
      buckets: BUCKETS
    })
    expect(res.isError).to.not.equal(true)
    expect((start.calls[0][3] as Record<string, unknown>).buckets).to.deep.equal(BUCKETS)
  })
})
