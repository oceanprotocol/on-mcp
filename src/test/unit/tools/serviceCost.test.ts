import { expect } from 'chai'
import {
  estimateServiceCost,
  serviceMinLockSeconds,
  toRawAmount
} from '@oceanprotocol/lib'
import type { ComputeEnvironment, ServiceJob } from '@oceanprotocol/lib'

import {
  availableFor,
  buildServicePaymentInfo,
  decorateServiceJob,
  describeUserDataKeys,
  findServiceEnvironments,
  parseUserData,
  resolveServiceResources,
  resourceMinimumWarnings,
  resourceShortfallReason,
  sanitizeListedServiceJob
} from '../../../tools/serviceCost.js'

const TOKEN_CHECKSUMMED = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const PAYEE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const ESCROW = '0x0000000000000000000000000000000000000099'

function env(overrides: Partial<ComputeEnvironment> = {}): ComputeEnvironment {
  return {
    id: 'env-1',
    consumerAddress: PAYEE,
    runningJobs: 0,
    fees: {
      '8453': [
        {
          feeToken: TOKEN_CHECKSUMMED,
          prices: [
            { id: 'cpu', price: 0.5 },
            { id: 'ram', price: 0.25 }
          ]
        }
      ]
    },
    resources: [
      { id: 'cpu', kind: 'fungible', total: 8, inUse: 2, max: 8, min: 1 },
      { id: 'ram', kind: 'fungible', total: 32, inUse: 8, max: 32, min: 1 },
      { id: 'gpu-0', kind: 'discrete', type: 'gpu', total: 1, inUse: 0, max: 1 }
    ],
    ...overrides
  } as ComputeEnvironment
}

describe('estimateServiceCost', () => {
  it('bills ceil-to-minute using the node formula', () => {
    // 90s → 2 minutes; cpu 2 × 0.5 × 2 + ram 4 × 0.25 × 2 = 2 + 2 = 4
    const e = estimateServiceCost(
      env(),
      8453,
      TOKEN_CHECKSUMMED,
      [
        { id: 'cpu', amount: 2 },
        { id: 'ram', amount: 4 }
      ],
      90
    )
    expect(e).to.not.equal(null)
    expect(e!.minutesBilled).to.equal(2)
    expect(e!.costHuman).to.equal(4)
  })

  it('applies the env.minServiceDuration floor clamp (30s on a 60s-min env bills 60s)', () => {
    const e = estimateServiceCost(
      env({ minServiceDuration: 60 }),
      8453,
      TOKEN_CHECKSUMMED,
      [{ id: 'cpu', amount: 1 }],
      30
    )
    expect(e!.effectiveDurationSeconds).to.equal(60)
    expect(e!.minutesBilled).to.equal(1)
    expect(e!.costHuman).to.equal(0.5)
  })

  it('finds the schedule case-insensitively but echoes feeToken verbatim', () => {
    const e = estimateServiceCost(
      env(),
      8453,
      TOKEN_CHECKSUMMED.toLowerCase(),
      [{ id: 'cpu', amount: 1 }],
      60
    )
    expect(e).to.not.equal(null)
    // The node compares with `===`, so we must send back the env's own spelling.
    expect(e!.feeToken).to.equal(TOKEN_CHECKSUMMED)
    expect(e!.feeToken).to.not.equal(TOKEN_CHECKSUMMED.toLowerCase())
  })

  it('returns null when the env has no schedule for the chain or token', () => {
    expect(estimateServiceCost(env(), 1, TOKEN_CHECKSUMMED, [], 60)).to.equal(null)
    expect(estimateServiceCost(env(), 8453, '0x' + '11'.repeat(20), [], 60)).to.equal(
      null
    )
  })

  it('prices an unknown resource id at 0 and reports it', () => {
    const e = estimateServiceCost(
      env(),
      8453,
      TOKEN_CHECKSUMMED,
      [
        { id: 'cpu', amount: 1 },
        { id: 'cpuu', amount: 100 }
      ],
      60
    )
    expect(e!.costHuman).to.equal(0.5)
    expect(e!.unpricedResourceIds).to.deep.equal(['cpuu'])
  })
})

describe('toRawAmount', () => {
  it('emits a decimal string and keeps precision beyond 2^53', () => {
    const raw = toRawAmount(123.456, 18)
    expect(raw).to.be.a('string')
    expect(raw).to.equal('123456000000000000000')
    // The number branch of escrow_preflight's paymentSchema would have lost this.
    expect(BigInt(raw) > BigInt(Number.MAX_SAFE_INTEGER)).to.equal(true)
    expect(raw).to.not.match(/[.e]/)
  })

  it('does not leak float representation noise into the raw amount', () => {
    // toFixed(18) would render these as ...003070 / ...000044 — real wei that nobody owes.
    expect(toRawAmount(1234567.891, 18)).to.equal('1234567891000000000000000')
    expect(toRawAmount(0.1 + 0.2, 18)).to.equal('300000000000000000')
  })

  it('handles values that stringify in exponent notation', () => {
    // parseUnits rejects '1e-7' / '1e+21' outright, so these must be expanded first.
    expect(toRawAmount(1e-7, 18)).to.equal('100000000000')
    expect(toRawAmount(1e21, 18)).to.equal('1' + '0'.repeat(39))
  })

  it('rounds up rather than down when the value is finer than the token decimals', () => {
    // Rounding down would feed a too-small authorization into escrow_preflight.
    expect(toRawAmount(1.5, 0)).to.equal('2')
    expect(toRawAmount(1.0, 0)).to.equal('1')
  })

  it('maps a zero cost to zero', () => {
    expect(toRawAmount(0, 18)).to.equal('0')
  })

  it('rejects a non-finite or negative cost', () => {
    expect(() => toRawAmount(Number.NaN, 18)).to.throw()
    expect(() => toRawAmount(-1, 18)).to.throw()
  })
})

describe('buildServicePaymentInfo', () => {
  it('builds an escrow_preflight-shaped payment with a padded minLockSeconds', () => {
    const built = buildServicePaymentInfo({
      escrowAddressByChain: { '8453': ESCROW },
      payee: PAYEE,
      chainId: 8453,
      feeToken: TOKEN_CHECKSUMMED,
      rawAmount: '1000',
      durationSeconds: 3600
    })
    expect(built.escrowRequired).to.equal(true)
    if (!built.escrowRequired) throw new Error('unreachable')
    expect(built.payment).to.deep.include({
      escrowAddress: ESCROW,
      chainId: 8453,
      payee: PAYEE,
      token: TOKEN_CHECKSUMMED,
      amount: '1000'
    })
    // duration + max(3600, 0.25*duration) = 3600 + 3600
    expect(built.payment.minLockSeconds).to.equal(7200)
    expect(built.minLockSecondsNote).to.contain('claimDurationTimeout')
  })

  it('pads above the 3600 default for long durations', () => {
    // 40000 + max(3600, 10000) = 50000 — never a bare +3600.
    expect(serviceMinLockSeconds(40000)).to.equal(50000)
  })

  it('reports a zero cost as escrowRequired:false instead of an invalid payment', () => {
    const built = buildServicePaymentInfo({
      escrowAddressByChain: { '8453': ESCROW },
      payee: PAYEE,
      chainId: 8453,
      feeToken: TOKEN_CHECKSUMMED,
      rawAmount: '0',
      durationSeconds: 600
    })
    // escrow_preflight's paymentSchema is strictly positive on BOTH union branches, so a
    // payment with amount 0 would surface as a confusing schema error.
    expect(built.escrowRequired).to.equal(false)
    expect(built).to.not.have.property('payment')
  })

  it('throws a diagnosable error when the node advertises no escrow for the chain', () => {
    expect(() =>
      buildServicePaymentInfo({
        escrowAddressByChain: { '8453': ESCROW },
        payee: PAYEE,
        chainId: 1,
        feeToken: TOKEN_CHECKSUMMED,
        rawAmount: '1000',
        durationSeconds: 600
      })
    ).to.throw(/no escrow address for chainId=1/)
  })
})

describe('availableFor / resourceShortfallReason', () => {
  it('computes total - inUse for an exact id', () => {
    expect(availableFor(env(), { id: 'cpu', amount: 1 })).to.equal(6)
    expect(availableFor(env(), { id: 'nope', amount: 1 })).to.equal(0)
  })

  it('sums across a kind, optionally narrowed by type', () => {
    expect(availableFor(env(), { kind: 'fungible', amount: 1 })).to.equal(6 + 24)
    expect(availableFor(env(), { kind: 'discrete', type: 'gpu', amount: 1 })).to.equal(1)
    expect(availableFor(env(), { kind: 'discrete', type: 'fpga', amount: 1 })).to.equal(0)
  })

  it('words a shortfall as "<what>: need N, have M", or null when it fits', () => {
    expect(
      resourceShortfallReason(env(), [{ kind: 'discrete', type: 'gpu', amount: 2 }])
    ).to.equal('discrete/gpu: need 2, have 1')
    expect(resourceShortfallReason(env(), [{ id: 'cpu', amount: 4 }])).to.equal(null)
  })
})

describe('findServiceEnvironments', () => {
  it('keeps envs unless features.services is explicitly false', () => {
    const envs = [
      env({ id: 'default' }),
      env({ id: 'on', features: { services: true } }),
      env({ id: 'off', features: { services: false } }),
      env({ id: 'compute-only-flag', features: { computeJobs: false } })
    ]
    expect(findServiceEnvironments(envs).map((e) => e.id)).to.deep.equal([
      'default',
      'on',
      'compute-only-flag'
    ])
  })

  it('also filters on requested capacity', () => {
    expect(
      findServiceEnvironments([env()], [{ kind: 'discrete', type: 'gpu', amount: 2 }])
    ).to.deep.equal([])
  })
})

describe('resourceMinimumWarnings', () => {
  it('flags a request below the env-advertised minimum (a real under-estimate)', () => {
    const warnings = resourceMinimumWarnings(env(), [{ id: 'cpu', amount: 0 }])
    expect(warnings).to.have.length(1)
    expect(warnings[0]).to.contain('minimum of 1 for "cpu"')
    expect(warnings[0]).to.contain('higher than this estimate')
  })

  it('stays silent when the request meets or exceeds the minimum', () => {
    expect(resourceMinimumWarnings(env(), [{ id: 'cpu', amount: 4 }])).to.deep.equal([])
  })

  it('stays silent for a resource the env does not advertise', () => {
    expect(resourceMinimumWarnings(env(), [{ id: 'nope', amount: 0 }])).to.deep.equal([])
  })
})

describe('resolveServiceResources', () => {
  it('passes requested resources through', () => {
    expect(resolveServiceResources([{ id: 'gpu-0', amount: 1 }], env())).to.deep.equal([
      { id: 'gpu-0', amount: 1 }
    ])
  })

  it('falls back to cpu/ram = 1 from the env', () => {
    expect(resolveServiceResources(undefined, env())).to.deep.equal([
      { id: 'cpu', amount: 1 },
      { id: 'ram', amount: 1 }
    ])
  })
})

describe('parseUserData', () => {
  it('warns (does not fail) on a key the template does not advertise', () => {
    const r = parseUserData({ SURPRISE: 'x' }, [{ key: 'HF_TOKEN' }])
    expect(r.data).to.deep.equal({ SURPRISE: 'x' })
    expect(r.warnings).to.have.length(1)
    expect(r.warnings[0]).to.contain('SURPRISE')
  })

  it('does not warn when no template env-var spec was supplied', () => {
    expect(parseUserData({ ANYTHING: 'x' }).warnings).to.deep.equal([])
  })

  it('enforces a validation regex without ever printing the value', () => {
    const secret = 'hf_totally-secret-value'
    let message = ''
    try {
      parseUserData({ HF_TOKEN: secret }, [{ key: 'HF_TOKEN', validation: '^ghp_' }])
    } catch (error) {
      ;({ message } = error as Error)
    }
    expect(message).to.contain('HF_TOKEN')
    expect(message).to.not.contain(secret)
  })

  it('accepts a value that matches the regex', () => {
    expect(
      parseUserData({ HF_TOKEN: 'ghp_ok' }, [{ key: 'HF_TOKEN', validation: '^ghp_' }])
        .warnings
    ).to.deep.equal([])
  })

  it('rejects an array or primitive', () => {
    expect(() => parseUserData([1, 2] as never)).to.throw(/JSON object/)
  })
})

describe('describeUserDataKeys', () => {
  it('returns keys only, never values', () => {
    expect(describeUserDataKeys({ A: 'secret', B: 2 })).to.deep.equal(['A', 'B'])
    expect(describeUserDataKeys(undefined)).to.deep.equal([])
  })
})

function job(overrides: Partial<ServiceJob> = {}): ServiceJob {
  return {
    serviceId: 'svc-1',
    status: 40,
    statusText: '',
    endpoints: [],
    expiresAt: 0,
    payment: {},
    ...overrides
  } as unknown as ServiceJob
}

describe('decorateServiceJob', () => {
  it('treats Stopping (50) as in flight, not terminal, and says so', () => {
    const d = decorateServiceJob(job({ status: 50 }))
    expect(d.isTerminal).to.equal(false)
    expect(d.statusLabel).to.equal('Stopping')
    expect(d.warnings?.join(' ')).to.contain('Keep polling')
  })

  it('treats Error (99) as terminal but flags that the reservation is still held', () => {
    const d = decorateServiceJob(job({ status: 99 }))
    expect(d.isTerminal).to.equal(true)
    expect(d.warnings?.join(' ')).to.contain('restartable')
  })

  it('adds no warnings to a healthy Running job', () => {
    const d = decorateServiceJob(
      job({
        endpoints: [
          { containerPort: 8000, hostPort: 31042, url: 'http://node.example.com:31042' }
        ]
      })
    )
    expect(d.warnings).to.equal(undefined)
  })

  it('surfaces paymentClaimed and an ISO expiry', () => {
    const d = decorateServiceJob(
      job({ expiresAt: 1735689600000, payment: { claimTx: '0xabc' } })
    )
    expect(d.paymentClaimed).to.equal(true)
    expect(d.expiresAtIso).to.equal('2025-01-01T00:00:00.000Z')
  })

  it('renders a missing/zero expiry as null rather than throwing', () => {
    expect(decorateServiceJob(job({ expiresAt: 0 })).expiresAtIso).to.equal(null)
    expect(
      decorateServiceJob(job({ expiresAt: undefined as never })).expiresAtIso
    ).to.equal(null)
  })

  it('prefers the node statusText over the local label', () => {
    expect(
      decorateServiceJob(job({ status: 40, statusText: 'Up 3m' })).statusLabel
    ).to.equal('Up 3m')
  })

  it('keeps the fields an agent needs and drops node plumbing', () => {
    const endpoints = [
      { containerPort: 8000, hostPort: 31042, url: 'http://node.example.com:31042' }
    ]
    const d = decorateServiceJob(
      job({
        serviceId: 'svc-9',
        environment: 'env-1',
        owner: '0xowner',
        image: 'vllm/vllm-openai',
        endpoints,
        resources: [{ id: 'cpu', amount: 2 }],
        payment: { chainId: 1, token: '0xtok', claimTx: '0xclaim' },
        expiresAt: 1735689600000,
        // Node plumbing that should NOT be echoed on every service in every list.
        clusterHash: 'c-hash',
        containerImage: 'sha256:deadbeef',
        containerId: 'ctr-1',
        networkId: 'net-1'
      } as never)
    )

    // Needed fields survive (endpoints[].url in particular).
    expect(d.serviceId).to.equal('svc-9')
    expect(d.environment).to.equal('env-1')
    expect(d.owner).to.equal('0xowner')
    expect(d.image).to.equal('vllm/vllm-openai')
    expect(d.endpoints).to.deep.equal(endpoints)
    expect(d.resources).to.deep.equal([{ id: 'cpu', amount: 2 }])
    expect((d.payment as { claimTx: string }).claimTx).to.equal('0xclaim')

    // Plumbing and the raw expiry (superseded by expiresAtIso) are dropped.
    expect(d).to.not.have.property('clusterHash')
    expect(d).to.not.have.property('containerImage')
    expect(d).to.not.have.property('containerId')
    expect(d).to.not.have.property('networkId')
    expect(d).to.not.have.property('expiresAt')
    expect(d.expiresAtIso).to.equal('2025-01-01T00:00:00.000Z')
  })

  it('never echoes a userData value even if the node returns one', () => {
    const d = decorateServiceJob(job({ userData: { HF_TOKEN: 'secret' } } as never))
    expect(d).to.not.have.property('userData')
    expect(JSON.stringify(d)).to.not.contain('secret')
  })

  it('passes requestedHostPorts through while endpoints carry the resolved ports', () => {
    const endpoints = [
      { containerPort: 8080, hostPort: 30005, url: 'http://node.example:30005' }
    ]
    const d = decorateServiceJob(
      job({
        endpoints,
        // Only the PINNED ports appear here, keyed by containerPort (string).
        requestedHostPorts: { '8080': 30005 }
      } as never)
    )
    expect(d.requestedHostPorts).to.deep.equal({ '8080': 30005 })
    // The resolved host ports still live in endpoints.
    expect(d.endpoints).to.deep.equal(endpoints)
  })

  it('round-trips metadata (restart now populates it)', () => {
    const d = decorateServiceJob(
      job({ metadata: { tier: 'gold', replicas: 2 } } as never)
    )
    expect(d.metadata).to.deep.equal({ tier: 'gold', replicas: 2 })
  })

  it('passes readiness, imagePull and modelDownload through to the output', () => {
    const readiness = {
      state: 'ready',
      engine: 'vllm',
      readySince: 1735689600000,
      lastCheckedAt: 1735689700000,
      consecutiveFailures: 0,
      httpStatus: 200,
      probedUrl: 'http://node.example.com:31042/health'
    }
    const imagePull = {
      phase: 'downloading',
      downloadedBytes: 620,
      totalBytes: 1000,
      percent: 62,
      layersTotal: 5,
      layersDone: 3,
      updatedAt: 1735689650000
    }
    const modelDownload = {
      modelId: 'Qwen/Qwen2-0.5B',
      downloadedBytes: 310,
      totalBytes: 500,
      percent: 62,
      filesComplete: 2,
      filesInFlight: 1,
      filesTotal: 4,
      updatedAt: 1735689660000
    }
    const d = decorateServiceJob(
      job({ status: 40, readiness, imagePull, modelDownload } as never)
    )
    expect(d.readiness).to.deep.equal(readiness)
    expect(d.imagePull).to.deep.equal(imagePull)
    expect(d.modelDownload).to.deep.equal(modelDownload)
  })

  it('leaves output unchanged when readiness/progress fields are absent (whitelist guard)', () => {
    const d = decorateServiceJob(job({ status: 40 }))
    expect(d).to.not.have.property('readiness')
    expect(d).to.not.have.property('imagePull')
    expect(d).to.not.have.property('modelDownload')
    expect(d.warnings).to.equal(undefined)
  })

  it('warns (exactly once) when a 40 Running job is not yet answering (readiness: waiting)', () => {
    const d = decorateServiceJob(
      job({ status: 40, readiness: { state: 'waiting', engine: 'vllm' } } as never)
    )
    expect(d.warnings).to.have.length(1)
    expect(d.warnings?.join(' ')).to.contain('readiness: waiting')
    expect(d.warnings?.join(' ')).to.contain('keep polling')
  })

  it('warns when a 40 Running job stopped answering (readiness: failing)', () => {
    const d = decorateServiceJob(
      job({ status: 40, readiness: { state: 'failing', engine: 'comfyui' } } as never)
    )
    expect(d.warnings?.join(' ')).to.contain('readiness: failing')
  })

  it('warns when a 40 Running job only returned an auth challenge (readiness: unknown)', () => {
    // `unknown` says nothing about the workload behind the auth challenge, so it is "not confirmed
    // serving" — the warning must fire, matching the docs that say to gate on state === 'ready'.
    const d = decorateServiceJob(
      job({ status: 40, readiness: { state: 'unknown', engine: 'generic' } } as never)
    )
    expect(d.warnings?.join(' ')).to.contain('readiness: unknown')
  })

  it('does NOT warn when a 40 Running job is ready', () => {
    const d = decorateServiceJob(
      job({ status: 40, readiness: { state: 'ready', engine: 'vllm' } } as never)
    )
    expect(d.warnings).to.equal(undefined)
  })

  it('does NOT fire the readiness warning off a non-40 status that happens to carry readiness', () => {
    const d = decorateServiceJob(
      job({ status: 11, readiness: { state: 'waiting', engine: 'generic' } } as never)
    )
    // No readiness warning at 11; and no 50/99 warnings either.
    expect(d.warnings).to.equal(undefined)
  })

  it('does not throw and does not warn when readiness is absent/null at 40', () => {
    // Defensive: an older node sends no readiness object at all.
    expect(
      decorateServiceJob(job({ status: 40, readiness: null } as never)).warnings
    ).to.equal(undefined)
    expect(decorateServiceJob(job({ status: 40 })).warnings).to.equal(undefined)
  })
})

describe('sanitizeListedServiceJob', () => {
  it('strips owner-only readiness and modelDownload subfields for node-wide listings', () => {
    const d = decorateServiceJob(
      job({
        status: 40,
        readiness: {
          state: 'ready',
          engine: 'vllm',
          readySince: 1735689600000,
          lastCheckedAt: 1735689700000,
          consecutiveFailures: 2,
          httpStatus: 200,
          lastError: 'connect ECONNREFUSED 10.0.0.5:8000',
          probedUrl: 'http://10.0.0.5:8000/health'
        },
        modelDownload: {
          modelId: 'Qwen/Qwen2-0.5B',
          downloadedBytes: 310,
          totalBytes: 500,
          percent: 62,
          filesComplete: 2,
          filesInFlight: 1,
          filesTotal: 4,
          updatedAt: 1735689660000
        }
      } as never)
    )
    const s = sanitizeListedServiceJob(d)
    const r = s.readiness as unknown as Record<string, unknown>
    // Sanitized subset survives.
    expect(r.state).to.equal('ready')
    expect(r.engine).to.equal('vllm')
    expect(r.readySince).to.equal(1735689600000)
    // Owner-only internals are gone.
    for (const f of [
      'lastCheckedAt',
      'consecutiveFailures',
      'httpStatus',
      'lastError',
      'probedUrl'
    ]) {
      expect(r).to.not.have.property(f)
    }
    const m = s.modelDownload as unknown as Record<string, unknown>
    expect(m).to.not.have.property('modelId')
    expect(m.percent).to.equal(62)
    expect(m.filesComplete).to.equal(2)
    // The node-controlled lastError free text must not survive anywhere in the listed payload.
    expect(JSON.stringify(s)).to.not.contain('ECONNREFUSED')
  })

  it('does not mutate the input decorated job', () => {
    const d = decorateServiceJob(
      job({
        status: 40,
        readiness: {
          state: 'ready',
          engine: 'vllm',
          lastError: 'boom',
          probedUrl: 'http://x'
        }
      } as never)
    )
    sanitizeListedServiceJob(d)
    // Original still carries the owner-only fields (serviceStatus relies on them).
    expect((d.readiness as unknown as Record<string, unknown>).lastError).to.equal('boom')
  })

  it('is a no-op when readiness/modelDownload are absent', () => {
    const s = sanitizeListedServiceJob(decorateServiceJob(job({ status: 40 })))
    expect(s).to.not.have.property('readiness')
    expect(s).to.not.have.property('modelDownload')
  })
})
