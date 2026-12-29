import { expect } from 'chai'
import { z } from 'zod/v4'
import type { ComputeEnvironment } from '@oceanprotocol/lib'

import { NodeClient } from '../../../clients/nodeClient.js'
import { registerServiceTools, serviceEscrowGate } from '../../../tools/serviceTools.js'
import { serviceContainerSpecSchema } from '../../../tools/serviceSchemas.js'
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

/** Unsigned JWT-shaped token — decodeAuthTokenAddress only base64url-decodes the payload. */
function fakeAuthToken(address = PAYER): string {
  const payload = Buffer.from(JSON.stringify({ address })).toString('base64url')
  return `header.${payload}.signature`
}

function env(overrides: Partial<ComputeEnvironment> = {}): ComputeEnvironment {
  return {
    id: 'env-1',
    consumerAddress: PAYEE,
    runningJobs: 0,
    fees: {
      '8453': [{ feeToken: TOKEN, prices: [{ id: 'cpu', price: 1 }] }]
    },
    resources: [{ id: 'cpu', kind: 'fungible', total: 8, inUse: 0, max: 8, min: 1 }],
    ...overrides
  } as ComputeEnvironment
}

function registerAndCollect(nodeClient: NodeClient, evmRegistry?: unknown) {
  const handlers = new Map<string, Handler>()
  const server = {
    registerTool(name: string, _config: unknown, handler: Handler) {
      handlers.set(name, handler)
    }
  }
  registerServiceTools({
    server: server as never,
    nodeClient,
    evmRegistry: evmRegistry as never
  })
  return handlers
}

function parse(result: { content: { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0].text)
}

/**
 * Minimal method stub with call recording. `sinon` is a devDependency but ships no type
 * declarations and no other suite uses it, so this keeps the tests dependency-free.
 */
type Stub = {
  called: boolean
  callCount: number
  calls: unknown[][]
  firstCallArgs: () => unknown[]
}
const restores: Array<() => void> = []

function stub<T extends object, K extends keyof T>(
  target: T,
  method: K,
  impl?: (...args: unknown[]) => unknown
): Stub {
  const original = target[method]
  const record: Stub = {
    called: false,
    callCount: 0,
    calls: [],
    firstCallArgs: () => record.calls[0] ?? []
  }
  const replacement = (...args: unknown[]) => {
    record.called = true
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

/** Resolve to `value`, or to the i-th entry of `values` on the i-th call. */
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

describe('registerServiceTools', () => {
  afterEach(restoreAll)

  it('registers all 11 service tools', () => {
    const handlers = registerAndCollect(new NodeClient())
    expect([...handlers.keys()]).to.deep.equal([
      'findServiceEnvironments',
      'findServiceNodes',
      'getServiceTemplates',
      'estimateServiceCost',
      'serviceStart',
      'serviceStatus',
      'getServices',
      'serviceExtend',
      'serviceRestart',
      'serviceStop',
      'serviceLogs'
    ])
  })

  it('surfaces resolveAuth errors as isError instead of throwing', async () => {
    const handlers = registerAndCollect(new NodeClient())
    const both = await handlers.get('serviceStatus')!({
      nodeId: NODE_ID,
      authToken: fakeAuthToken(),
      completeSignature: { consumerAddress: PAYER, nonce: '1', signature: '0xsig' }
    })
    expect(both.isError).to.equal(true)
    expect(both.content[0].text).to.contain('not both')

    const neither = await handlers.get('serviceStatus')!({ nodeId: NODE_ID })
    expect(neither.isError).to.equal(true)
    expect(neither.content[0].text).to.contain('exactly one')
  })

  describe('serviceStart guards', () => {
    it('rejects more than one image mode locally', async () => {
      const nodeClient = new NodeClient()
      const start = stub(nodeClient, 'serviceStart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        checksum: 'sha256:' + 'a'.repeat(64),
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('mutually exclusive')
      expect(start.called).to.equal(false)
    })

    it('refuses a privileged in-container port before charging for it', async () => {
      const nodeClient = new NodeClient()
      const start = stub(nodeClient, 'serviceStart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        exposedPorts: [80],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('below 1024')
      expect(start.called).to.equal(false)
    })

    it('refuses an env that sets features.services = false', async () => {
      const nodeClient = new NodeClient()
      stub(
        nodeClient,
        'getComputeEnvironments',
        resolves([env({ features: { services: false } })])
      )
      const start = stub(nodeClient, 'serviceStart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('features.services = false')
      expect(start.called).to.equal(false)
    })

    it('never echoes a userData value, only its keys', async () => {
      const secret = 'hf_super-secret-token-value'
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      stub(
        nodeClient,
        'serviceStart',
        resolves([
          {
            serviceId: 'svc-1',
            status: 10,
            statusText: 'Starting',
            endpoints: [],
            expiresAt: 0,
            payment: {},
            // The node strips userData from responses; assert we do not re-add it.
            image: 'nginx'
          }
        ])
      )
      const handlers = registerAndCollect(nodeClient)

      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        duration: 600,
        payment: { chainId: 8453, token: TOKEN },
        userData: { HF_TOKEN: secret }
      })

      // Assert on the SERIALIZED payload — a nested echo would still leak.
      const serialized = result.content[0].text
      expect(serialized).to.not.contain(secret)
      expect(serialized).to.contain('HF_TOKEN')
      const body = parse(result)
      expect(body.result).to.have.nested.property('userDataKeys')
      expect((body.result as { userDataKeys: string[] }).userDataKeys).to.deep.equal([
        'HF_TOKEN'
      ])
    })

    it('tells the caller to poll rather than implying the service is up', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      stub(
        nodeClient,
        'serviceStart',
        resolves([
          { serviceId: 'svc-1', status: 10, statusText: '', endpoints: [], payment: {} }
        ])
      )
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      const body = parse(result) as { result: { nextStep: string } }
      expect(body.result.nextStep).to.contain('NOT up yet')
      expect(body.result.nextStep).to.contain('serviceStatus')
    })
  })

  describe('serviceStart ports & metadata', () => {
    const startedJob: Record<string, unknown>[] = [
      { serviceId: 'svc-1', status: 10, statusText: '', endpoints: [], payment: {} }
    ]

    it('forwards `ports` alongside the legacy `exposedPorts` (both on the wire)', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart', resolves(startedJob))
      const handlers = registerAndCollect(nodeClient)
      await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        exposedPorts: [8080],
        ports: [{ containerPort: 8080, hostPort: 30001 }],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      const sent = start.firstCallArgs()[2] as Record<string, unknown>
      expect(sent.exposedPorts).to.deep.equal([8080])
      expect(sent.ports).to.deep.equal([{ containerPort: 8080, hostPort: 30001 }])
    })

    it('forwards user-mounted `buckets` when supplied (ocean-node #1679)', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart', resolves(startedJob))
      const handlers = registerAndCollect(nodeClient)
      await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        duration: 600,
        payment: { chainId: 8453, token: TOKEN },
        buckets: [{ bucketId: 'b-ro' }, { bucketId: 'b-rw', mode: 'rw' }]
      })
      const sent = start.firstCallArgs()[2] as Record<string, unknown>
      expect(sent.buckets).to.deep.equal([
        { bucketId: 'b-ro' },
        { bucketId: 'b-rw', mode: 'rw' }
      ])
    })

    it('omits `buckets` when not supplied', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart', resolves(startedJob))
      const handlers = registerAndCollect(nodeClient)
      await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      const sent = start.firstCallArgs()[2] as Record<string, unknown>
      expect(sent).to.not.have.property('buckets')
    })

    it('rejects a `ports` entry with containerPort < 1024 before charging', async () => {
      const nodeClient = new NodeClient()
      const start = stub(nodeClient, 'serviceStart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        ports: [{ containerPort: 80 }],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('below 1024')
      expect(start.called).to.equal(false)
    })

    it('advisory-rejects an out-of-range pinned hostPort ONLY when serviceOnDemand is present', async () => {
      const nodeClient = new NodeClient()
      stub(
        nodeClient,
        'getComputeEnvironments',
        resolves([
          env({
            serviceOnDemand: {
              nodeHost: 'node.example',
              hostPortRange: [30000, 30100],
              usedHostPorts: [],
              maxPortsPerService: 5
            }
          })
        ])
      )
      const start = stub(nodeClient, 'serviceStart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        ports: [{ containerPort: 8080, hostPort: 40000 }],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('hostPortRange')
      expect(start.called).to.equal(false)
    })

    it('advisory-rejects too many ports when maxPortsPerService is set', async () => {
      const nodeClient = new NodeClient()
      stub(
        nodeClient,
        'getComputeEnvironments',
        resolves([
          env({
            serviceOnDemand: {
              nodeHost: 'node.example',
              hostPortRange: [30000, 30100],
              usedHostPorts: [],
              maxPortsPerService: 1
            }
          })
        ])
      )
      const start = stub(nodeClient, 'serviceStart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        ports: [{ containerPort: 8080 }, { containerPort: 8081 }],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('maxPortsPerService')
      expect(start.called).to.equal(false)
    })

    it('does NOT block a pinned/over-cap port when the env omits serviceOnDemand', async () => {
      const nodeClient = new NodeClient()
      // Plain env() has no serviceOnDemand — the node stays the sole validator.
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart', resolves(startedJob))
      const handlers = registerAndCollect(nodeClient)
      await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        ports: [{ containerPort: 8080 }, { containerPort: 8081 }],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(start.called).to.equal(true)
      // The pinned ports must still reach the wire — the missing advisory never silently drops them.
      const sent = start.firstCallArgs()[2] as { ports?: unknown }
      expect(sent.ports).to.deep.equal([{ containerPort: 8080 }, { containerPort: 8081 }])
    })

    it('positive control: an in-range pinned hostPort at the inclusive bounds is NOT blocked', async () => {
      const nodeClient = new NodeClient()
      stub(
        nodeClient,
        'getComputeEnvironments',
        resolves([
          env({
            serviceOnDemand: {
              nodeHost: 'node.example',
              hostPortRange: [30000, 30100],
              usedHostPorts: [],
              maxPortsPerService: 5
            }
          })
        ])
      )
      const start = stub(nodeClient, 'serviceStart', resolves(startedJob))
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        // 30000 and 30100 are the inclusive bounds; an auto-allocate entry must not be range-checked.
        ports: [
          { containerPort: 8080, hostPort: 30000 },
          { containerPort: 8081, hostPort: 30100 },
          { containerPort: 8082 }
        ],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.not.equal(true)
      expect(start.called).to.equal(true)
    })

    it('accepts exactly maxPortsPerService entries but rejects one more', async () => {
      const makeEnv = () =>
        env({
          serviceOnDemand: {
            nodeHost: 'node.example',
            hostPortRange: [30000, 30100],
            usedHostPorts: [],
            maxPortsPerService: 2
          }
        })
      const base = {
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      }

      const okClient = new NodeClient()
      stub(okClient, 'getComputeEnvironments', resolves([makeEnv()]))
      const okStart = stub(okClient, 'serviceStart', resolves(startedJob))
      await registerAndCollect(okClient).get('serviceStart')!({
        ...base,
        ports: [{ containerPort: 8080 }, { containerPort: 8081 }]
      })
      expect(okStart.called).to.equal(true)

      const overClient = new NodeClient()
      stub(overClient, 'getComputeEnvironments', resolves([makeEnv()]))
      const overStart = stub(overClient, 'serviceStart')
      const over = await registerAndCollect(overClient).get('serviceStart')!({
        ...base,
        ports: [{ containerPort: 8080 }, { containerPort: 8081 }, { containerPort: 8082 }]
      })
      expect(over.isError).to.equal(true)
      expect(over.content[0].text).to.contain('maxPortsPerService')
      expect(overStart.called).to.equal(false)
    })

    it('omits both fields on the wire when neither is supplied (legacy callers)', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart', resolves(startedJob))
      const handlers = registerAndCollect(nodeClient)
      await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      const sent = start.firstCallArgs()[2] as Record<string, unknown>
      expect(sent).to.not.have.property('ports')
      expect(sent).to.not.have.property('metadata')
    })

    it('forwards `metadata` when supplied', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart', resolves(startedJob))
      const handlers = registerAndCollect(nodeClient)
      await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        metadata: { env: 'staging', replicas: 2, pinned: true },
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      const sent = start.firstCallArgs()[2] as Record<string, unknown>
      expect(sent.metadata).to.deep.equal({ env: 'staging', replicas: 2, pinned: true })
    })

    it('rejects more than 64 ports entries before any node call', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart')
      const handlers = registerAndCollect(nodeClient)
      const ports = Array.from({ length: 65 }, (_, i) => ({ containerPort: 2000 + i }))
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        ports,
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('Too many ports')
      expect(start.called).to.equal(false)
    })

    it('accepts exactly 64 ports entries (boundary)', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart', resolves(startedJob))
      const handlers = registerAndCollect(nodeClient)
      const ports = Array.from({ length: 64 }, (_, i) => ({ containerPort: 2000 + i }))
      await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        ports,
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(start.called).to.equal(true)
    })

    it('rejects a duplicate containerPort', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        ports: [{ containerPort: 8080 }, { containerPort: 8080, hostPort: 30001 }],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('Duplicate containerPort')
      expect(start.called).to.equal(false)
    })

    it('rejects a duplicate pinned hostPort but allows multiple auto-allocated entries', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart')
      const handlers = registerAndCollect(nodeClient)
      const dup = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        ports: [
          { containerPort: 8080, hostPort: 30001 },
          { containerPort: 8081, hostPort: 30001 }
        ],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(dup.isError).to.equal(true)
      expect(dup.content[0].text).to.contain('Duplicate pinned hostPort')
      expect(start.called).to.equal(false)

      // Two entries WITHOUT hostPort are not a conflict — both auto-allocate.
      const okClient = new NodeClient()
      stub(okClient, 'getComputeEnvironments', resolves([env()]))
      const okStart = stub(okClient, 'serviceStart', resolves(startedJob))
      await registerAndCollect(okClient).get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        ports: [{ containerPort: 8080 }, { containerPort: 8081 }],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(okStart.called).to.equal(true)
    })

    it('ignores a low exposedPorts value when `ports` is supplied (ports supersedes)', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart', resolves(startedJob))
      const handlers = registerAndCollect(nodeClient)
      // exposedPorts:[80] would be rejected on its own, but `ports` supersedes it on the node, so
      // the start must proceed and only the `ports` containerPorts are floor-checked.
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        exposedPorts: [80],
        ports: [{ containerPort: 8080 }],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.not.equal(true)
      expect(start.called).to.equal(true)
    })

    it('still rejects a low containerPort in `ports` even when exposedPorts is high', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const start = stub(nodeClient, 'serviceStart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceStart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        environment: 'env-1',
        image: 'nginx',
        tag: 'latest',
        exposedPorts: [8080],
        ports: [{ containerPort: 80 }],
        duration: 600,
        payment: { chainId: 8453, token: TOKEN }
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('below 1024')
      expect(start.called).to.equal(false)
    })
  })

  describe('serviceRestart ports & metadata', () => {
    const restartedJob: Record<string, unknown>[] = [
      { serviceId: 'svc-1', status: 45, statusText: '', endpoints: [], payment: {} }
    ]

    it('forwards `ports` and `metadata` in REUSE mode without flipping to RESPEC', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart', resolves(restartedJob))
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        // No image/spec fields → must stay REUSE even though ports+metadata are present.
        ports: [{ containerPort: 8080, hostPort: 30005 }],
        metadata: { note: 'rebind' }
      })
      expect(restart.firstCallArgs()[4]).to.deep.equal({
        ports: [{ containerPort: 8080, hostPort: 30005 }],
        metadata: { note: 'rebind' }
      })
      const body = parse(result) as {
        result: { mode: string; portsChanged: boolean; metadataChanged: boolean }
      }
      expect(body.result.mode).to.equal('REUSE')
      expect(body.result.portsChanged).to.equal(true)
      expect(body.result.metadataChanged).to.equal(true)
    })

    it('forwards an explicit `ports: []` (replace-with-none) but omits ports when not supplied', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart', resolves(restartedJob))
      const handlers = registerAndCollect(nodeClient)

      await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        ports: []
      })
      // [] must be forwarded verbatim — the tri-state the ocean.js PR calls out.
      expect(restart.firstCallArgs()[4]).to.deep.equal({ ports: [] })

      restart.calls.length = 0
      const bounce = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1'
      })
      // Omitted → a true no-arg REUSE (undefined params), not `{ ports: ... }`.
      expect(restart.firstCallArgs()[4]).to.equal(undefined)
      const body = parse(bounce) as { result: { portsChanged: boolean } }
      expect(body.result.portsChanged).to.equal(false)
    })

    it('forwards `metadata` on its own (REUSE + metadata only still sends a body)', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart', resolves(restartedJob))
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        metadata: { tier: 'gold' }
      })
      expect(restart.firstCallArgs()[4]).to.deep.equal({ metadata: { tier: 'gold' } })
      const body = parse(result) as {
        result: { mode: string; metadataChanged: boolean }
      }
      expect(body.result.mode).to.equal('REUSE')
      expect(body.result.metadataChanged).to.equal(true)
    })

    it('forwards `wipeCache` on its own (REUSE + wipeCache only still sends a body)', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart', resolves(restartedJob))
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        wipeCache: true
      })
      // wipeCache alone must still send a body (so the node wipes), and must NOT flip to RESPEC.
      expect(restart.firstCallArgs()[4]).to.deep.equal({ wipeCache: true })
      const body = parse(result) as {
        result: { mode: string; cacheWipeRequested: boolean }
      }
      expect(body.result.mode).to.equal('REUSE')
      expect(body.result.cacheWipeRequested).to.equal(true)
    })

    it('merges `wipeCache` with a RESPEC body and reports mode RESPEC', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart', resolves(restartedJob))
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        image: 'myrepo/algo',
        wipeCache: true
      })
      expect(restart.firstCallArgs()[4]).to.deep.equal({
        image: 'myrepo/algo',
        wipeCache: true
      })
      const body = parse(result) as {
        result: { mode: string; cacheWipeRequested: boolean }
      }
      expect(body.result.mode).to.equal('RESPEC')
      expect(body.result.cacheWipeRequested).to.equal(true)
    })

    it('omits `wipeCache` when not supplied (bare bounce stays a no-arg REUSE)', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart', resolves(restartedJob))
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1'
      })
      // No wipeCache → no body at all, and cacheWipeRequested reports false.
      expect(restart.firstCallArgs()[4]).to.equal(undefined)
      const body = parse(result) as { result: { cacheWipeRequested: boolean } }
      expect(body.result.cacheWipeRequested).to.equal(false)
    })

    it('does not let `wipeCache` rescue a RESPEC-guard rejection (dockerCmd without image)', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart', resolves(restartedJob))
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        dockerCmd: ['--flag'],
        wipeCache: true
      })
      // dockerCmd without image is a RESPEC missing its mandatory image: must be rejected
      // locally, and wipeCache must NOT turn it into an accepted call.
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('RESPEC')
      expect(restart.called).to.equal(false)
    })

    it('rejects a `ports` entry with containerPort < 1024 on restart', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        ports: [{ containerPort: 443 }]
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('below 1024')
      expect(restart.called).to.equal(false)
    })

    it('never puts `exposedPorts` on the wire even if a caller forces it', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart', resolves(restartedJob))
      const handlers = registerAndCollect(nodeClient)
      await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        exposedPorts: [8080],
        ports: [{ containerPort: 8080 }]
      } as Record<string, unknown>)
      const sent = restart.firstCallArgs()[4] as Record<string, unknown>
      expect(sent).to.not.have.property('exposedPorts')
      expect(sent.ports).to.deep.equal([{ containerPort: 8080 }])
    })

    it('ignores `exposedPorts` entirely on restart (no params, no low-port rejection)', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart', resolves(restartedJob))
      const handlers = registerAndCollect(nodeClient)
      // exposedPorts is a start-only field; on restart the handler never reads it, so even a
      // privileged value must neither reach the wire nor trip the <1024 guard.
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        exposedPorts: [80]
      } as Record<string, unknown>)
      expect(result.isError).to.not.equal(true)
      expect(restart.firstCallArgs()[4]).to.equal(undefined)
    })

    it('merges ports/metadata into the RESPEC body and reports mode RESPEC', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart', resolves(restartedJob))
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        image: 'nginx',
        tag: '1.27',
        ports: [{ containerPort: 8080, hostPort: 30005 }],
        metadata: { note: 'respec' }
      })
      expect(restart.firstCallArgs()[4]).to.deep.equal({
        image: 'nginx',
        tag: '1.27',
        ports: [{ containerPort: 8080, hostPort: 30005 }],
        metadata: { note: 'respec' }
      })
      const body = parse(result) as { result: { mode: string } }
      expect(body.result.mode).to.equal('RESPEC')
    })

    it('rejects a duplicate containerPort before any node call', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        ports: [{ containerPort: 8080 }, { containerPort: 8080 }]
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('Duplicate containerPort')
      expect(restart.called).to.equal(false)
    })

    it('rejects a duplicate pinned hostPort before any node call', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        ports: [
          { containerPort: 8080, hostPort: 30005 },
          { containerPort: 8081, hostPort: 30005 }
        ]
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('Duplicate pinned hostPort')
      expect(restart.called).to.equal(false)
    })

    it('rejects more than 64 ports entries before any node call', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart')
      const handlers = registerAndCollect(nodeClient)
      const ports = Array.from({ length: 65 }, (_, i) => ({ containerPort: 2000 + i }))
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        ports
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('Too many ports')
      expect(restart.called).to.equal(false)
    })
  })

  describe('serviceRestart RESPEC guard', () => {
    it('rejects dockerCmd without image, explaining REUSE vs RESPEC', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        dockerCmd: ['--flag']
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('all-old or all-new')
      expect(result.content[0].text).to.contain('dockerCmd')
      // The point of the local guard: no pointless round-trip to a bare node 400.
      expect(restart.called).to.equal(false)
    })

    it('rejects userData without image (the secret-rotation trap)', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(nodeClient, 'serviceRestart')
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        userData: { HF_TOKEN: 'rotated-secret' }
      })
      expect(result.isError).to.equal(true)
      expect(result.content[0].text).to.contain('re-send the FULL')
      expect(result.content[0].text).to.not.contain('rotated-secret')
      expect(restart.called).to.equal(false)
    })

    it('passes no params in REUSE mode (serviceId only)', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(
        nodeClient,
        'serviceRestart',
        resolves([
          { serviceId: 'svc-1', status: 45, statusText: '', endpoints: [], payment: {} }
        ])
      )
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1'
      })
      expect(restart.callCount).to.equal(1)
      expect(restart.firstCallArgs()[4]).to.equal(undefined)
      const body = parse(result) as { result: { mode: string } }
      expect(body.result.mode).to.equal('REUSE')
    })

    it('forwards the full spec in RESPEC mode', async () => {
      const nodeClient = new NodeClient()
      const restart = stub(
        nodeClient,
        'serviceRestart',
        resolves([
          { serviceId: 'svc-1', status: 45, statusText: '', endpoints: [], payment: {} }
        ])
      )
      const handlers = registerAndCollect(nodeClient)
      const result = await handlers.get('serviceRestart')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1',
        image: 'nginx',
        tag: '1.27',
        userData: { A: 'b' }
      })
      expect(restart.firstCallArgs()[4]).to.deep.equal({
        image: 'nginx',
        tag: '1.27',
        userData: { A: 'b' }
      })
      const body = parse(result) as { result: { mode: string } }
      expect(body.result.mode).to.equal('RESPEC')
    })
  })

  describe('getServices', () => {
    it("labels the result node-wide so it is not presented as the user's own", async () => {
      const nodeClient = new NodeClient()
      stub(
        nodeClient,
        'getServices',
        resolves([
          {
            serviceId: 'other-1',
            owner: '0x' + '11'.repeat(20),
            status: 40,
            statusText: '',
            endpoints: [],
            payment: {},
            updatedAt: 1700000000000
          },
          {
            serviceId: 'other-2',
            owner: '0x' + '22'.repeat(20),
            status: 40,
            statusText: '',
            endpoints: [],
            payment: {},
            updatedAt: 1700000005000
          }
        ])
      )
      const handlers = registerAndCollect(nodeClient)
      const body = parse(
        await handlers.get('getServices')!({
          nodeId: NODE_ID,
          authToken: fakeAuthToken()
        })
      ) as {
        result: { scope: string; ownerScoped: boolean; note: string; syncCursor: string }
      }
      expect(body.result.scope).to.equal('node-wide')
      expect(body.result.ownerScoped).to.equal(false)
      expect(body.result.note).to.contain('ALL owners')
      // updatedSince cursor = max updatedAt seen
      expect(body.result.syncCursor).to.equal('1700000005000')
    })
  })

  describe('serviceLogs', () => {
    it('defaults `since` to a bounded window rather than full history', async () => {
      const nodeClient = new NodeClient()
      const logs = stub(
        nodeClient,
        'serviceLogs',
        resolves({ text: 'hello', byteLength: 5, truncated: false })
      )
      const handlers = registerAndCollect(nodeClient)
      await handlers.get('serviceLogs')!({
        nodeId: NODE_ID,
        authToken: fakeAuthToken(),
        serviceId: 'svc-1'
      })
      expect(logs.firstCallArgs()[4]).to.equal('5m')
      expect(logs.firstCallArgs()[5]).to.be.a('number')
    })

    it("translates since '0' into an unbounded request", async () => {
      const nodeClient = new NodeClient()
      const logs = stub(
        nodeClient,
        'serviceLogs',
        resolves({ text: '', byteLength: 0, truncated: false })
      )
      const handlers = registerAndCollect(nodeClient)
      const body = parse(
        await handlers.get('serviceLogs')!({
          nodeId: NODE_ID,
          authToken: fakeAuthToken(),
          serviceId: 'svc-1',
          since: '0'
        })
      ) as { result: { since: string } }
      expect(logs.firstCallArgs()[4]).to.equal(undefined)
      expect(body.result.since).to.equal('full history')
    })

    it('explains a truncated payload instead of silently dropping the tail', async () => {
      const nodeClient = new NodeClient()
      stub(
        nodeClient,
        'serviceLogs',
        resolves({
          text: 'partial',
          byteLength: 7,
          truncated: true,
          bytesAvailableAtLeast: 900
        })
      )
      const handlers = registerAndCollect(nodeClient)
      const body = parse(
        await handlers.get('serviceLogs')!({
          nodeId: NODE_ID,
          authToken: fakeAuthToken(),
          serviceId: 'svc-1'
        })
      ) as { result: { truncationNote: string } }
      expect(body.result.truncationNote).to.contain('maxBytes')
    })
  })

  describe('findServiceEnvironments', () => {
    it('reports why an env was skipped rather than silently narrowing', async () => {
      const nodeClient = new NodeClient()
      stub(
        nodeClient,
        'getComputeEnvironments',
        resolves([
          env({ id: 'ok' }),
          env({ id: 'flag-off', features: { services: false } }),
          env({ id: 'no-price', fees: {} }),
          env({
            id: 'no-capacity',
            resources: [{ id: 'cpu', kind: 'fungible', total: 2, inUse: 2, max: 2 }]
          })
        ])
      )
      const handlers = registerAndCollect(nodeClient)
      const body = parse(
        await handlers.get('findServiceEnvironments')!({
          nodeId: NODE_ID,
          chainId: 8453,
          token: TOKEN,
          resources: [{ id: 'cpu', amount: 2 }]
        })
      ) as {
        result: {
          eligibleCount: number
          environments: { id: string; eligible: boolean; mismatchReason?: string }[]
        }
      }

      const byId = new Map(body.result.environments.map((e) => [e.id, e]))
      expect(byId.get('ok')!.eligible).to.equal(true)
      expect(byId.get('flag-off')!.mismatchReason).to.contain('features.services = false')
      expect(byId.get('no-price')!.mismatchReason).to.contain('no fee schedule')
      expect(byId.get('no-capacity')!.mismatchReason).to.contain('cpu: need 2, have 0')
      expect(body.result.eligibleCount).to.equal(1)
    })

    it('surfaces serviceOnDemand when present and omits it when absent', async () => {
      const nodeClient = new NodeClient()
      stub(
        nodeClient,
        'getComputeEnvironments',
        resolves([
          env({
            id: 'with-sod',
            serviceOnDemand: {
              nodeHost: 'node.example',
              hostPortRange: [30000, 30100],
              usedHostPorts: [30000, 30001],
              maxPortsPerService: 5
            }
          }),
          env({ id: 'no-sod' })
        ])
      )
      const handlers = registerAndCollect(nodeClient)
      const body = parse(
        await handlers.get('findServiceEnvironments')!({
          nodeId: NODE_ID,
          chainId: 8453,
          token: TOKEN
        })
      ) as {
        result: {
          environments: {
            id: string
            serviceOnDemand?: {
              nodeHost: string
              hostPortRange: [number, number]
              usedHostPorts: number[]
              maxPortsPerService: number
            }
          }[]
        }
      }
      const byId = new Map(body.result.environments.map((e) => [e.id, e]))
      expect(byId.get('with-sod')!.serviceOnDemand).to.deep.equal({
        nodeHost: 'node.example',
        hostPortRange: [30000, 30100],
        usedHostPorts: [30000, 30001],
        maxPortsPerService: 5
      })
      expect(byId.get('no-sod')!).to.not.have.property('serviceOnDemand')
    })

    it('matches the fee token case-insensitively when filtering', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const handlers = registerAndCollect(nodeClient)
      const body = parse(
        await handlers.get('findServiceEnvironments')!({
          nodeId: NODE_ID,
          chainId: 8453,
          token: TOKEN.toLowerCase()
        })
      ) as { result: { eligibleCount: number } }
      expect(body.result.eligibleCount).to.equal(1)
    })
  })

  describe('findServiceNodes', () => {
    it('skips unreachable peers without failing the whole call', async () => {
      const nodeClient = new NodeClient()
      stub(
        nodeClient,
        'listDiscoveredPeers',
        resolves([
          { peerId: 'peer-good', multiaddrs: [] },
          { peerId: 'peer-bad', multiaddrs: [] }
        ])
      )
      // First peer answers, second fails to dial.
      stub(
        nodeClient,
        'getComputeEnvironments',
        resolves([env()], new Error('dial failed'))
      )
      const handlers = registerAndCollect(nodeClient)

      const body = parse(await handlers.get('findServiceNodes')!({})) as {
        result: {
          nodes: { peerId: string }[]
          skipped: { peerId: string; error: string }[]
          probedCount: number
        }
      }
      expect(body.result.nodes.map((n) => n.peerId)).to.deep.equal(['peer-good'])
      expect(body.result.skipped[0].peerId).to.equal('peer-bad')
      expect(body.result.skipped[0].error).to.contain('dial failed')
      expect(body.result.probedCount).to.equal(2)
    })

    it('reports truncation instead of silently capping coverage', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getComputeEnvironments', resolves([env()]))
      const handlers = registerAndCollect(nodeClient)
      const body = parse(
        await handlers.get('findServiceNodes')!({
          peerIds: ['a', 'b', 'c'],
          maxPeers: 2
        })
      ) as { result: { truncated?: string; probedCount: number } }
      expect(body.result.probedCount).to.equal(2)
      expect(body.result.truncated).to.contain('first 2 of 3')
    })
  })

  describe('getServiceTemplates', () => {
    it('never reports an empty catalogue as services being unavailable', async () => {
      const nodeClient = new NodeClient()
      stub(nodeClient, 'getServiceTemplates', resolves([]))
      const handlers = registerAndCollect(nodeClient)
      const body = parse(
        await handlers.get('getServiceTemplates')!({ nodeId: NODE_ID })
      ) as { result: { count: number; note: string } }
      expect(body.result.count).to.equal(0)
      expect(body.result.note).to.contain('normal state')
    })
  })
})

describe('serviceEscrowGate', () => {
  const GATE_ARGS = {
    command: 'serviceStart',
    node: { nodeId: NODE_ID },
    timeout: 10000,
    env: env(),
    chainId: 8453,
    token: TOKEN,
    resources: [{ id: 'cpu', amount: 1 }],
    durationSeconds: 600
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
        amount: '10',
        parallelJobs: 3,
        maxLockedAmount: '30',
        maxLockSeconds: '87000',
        maxLockCounts: '3',
        minLockSeconds: '4200'
      },
      current: { funds: '0', authorization: { exists: false } },
      shortfalls: ['escrow funds 0 < 30'],
      action: { url: 'https://example.invalid', instructions: 'deposit' }
    }
  }

  function stubbedClient() {
    const nodeClient = new NodeClient()
    stub(nodeClient, 'status', resolves({ escrowAddress: { '8453': ESCROW } }))
    return nodeClient
  }

  /**
   * Minimal ethers ContractRunner that answers the ERC-20 `decimals()` view with 18, so the
   * gate's real cost path (including getTokenDecimals) runs without an RPC endpoint.
   */
  const fakeEvmRegistry = {
    getProvider: () => ({ call: () => Promise.resolve(`0x${'0'.repeat(62)}12`) })
  } as never

  afterEach(restoreAll)

  it('blocks with a diagnosable payload when the job cannot be paid for', async () => {
    const gate = await serviceEscrowGate({
      ...GATE_ARGS,
      nodeClient: stubbedClient(),
      evmRegistry: fakeEvmRegistry,
      args: { authToken: fakeAuthToken() },
      runPreflight: () => Promise.resolve(preflightResult(false))
    })
    expect(gate).to.not.equal(undefined)
    expect(gate!.isError).to.equal(true)
    const body = JSON.parse(gate!.content[0].text)
    expect(body.error).to.equal('escrow_preflight_failed')
    expect(body.message).to.contain('skipEscrowPreflight')
    expect(body.message).to.contain('estimate')
    expect(body.preflight.canStartThisJob).to.equal(false)
  })

  it('proceeds when the job can be paid for', async () => {
    const gate = await serviceEscrowGate({
      ...GATE_ARGS,
      nodeClient: stubbedClient(),
      evmRegistry: fakeEvmRegistry,
      args: { authToken: fakeAuthToken() },
      runPreflight: () => Promise.resolve(preflightResult(true))
    })
    expect(gate).to.equal(undefined)
  })

  it('proceeds when payer funding is uncertain but a subsidy provider may cover it', async () => {
    const gate = await serviceEscrowGate({
      ...GATE_ARGS,
      nodeClient: stubbedClient(),
      evmRegistry: fakeEvmRegistry,
      args: { authToken: fakeAuthToken() },
      // canStartThisJob=false (payer funds short) but payerFundingUncertain=true → do not block.
      runPreflight: () => Promise.resolve(preflightResult(false, true))
    })
    expect(gate).to.equal(undefined)
  })

  describe('subsidy image gate', () => {
    const SPONSOR = '0x00000000000000000000000000000000000000A1'
    const OTHER = '0x00000000000000000000000000000000000000b2'

    function clientWithAllowlist() {
      const nodeClient = new NodeClient()
      stub(
        nodeClient,
        'status',
        resolves({
          escrowAddress: { '8453': ESCROW },
          // Lower-cased key on purpose: the lib checksum-normalizes allowlist keys.
          subsidyProviderAllowedImages: { [SPONSOR.toLowerCase()]: ['nginx:*'] }
        })
      )
      return nodeClient
    }

    async function forwardedProviders(
      container: Parameters<typeof serviceEscrowGate>[0]['container'],
      nodeClient = clientWithAllowlist()
    ) {
      let forwarded: string[] | undefined
      const gate = await serviceEscrowGate({
        ...GATE_ARGS,
        nodeClient,
        evmRegistry: fakeEvmRegistry,
        args: { authToken: fakeAuthToken(), subsidyProviders: [SPONSOR, OTHER] },
        container,
        runPreflight: (p) => {
          forwarded = p.subsidyProviders
          return Promise.resolve(preflightResult(false))
        }
      })
      return { forwarded, gate }
    }

    it('keeps a provider whose allowlist matches the image', async () => {
      const { forwarded, gate } = await forwardedProviders({
        image: 'nginx',
        tag: '1.27'
      })
      expect(forwarded).to.deep.equal([SPONSOR, OTHER])
      const body = JSON.parse(gate!.content[0].text)
      expect(body).to.not.have.property('subsidyProvidersDroppedByImageGate')
    })

    it('drops an allowlisted provider for a non-matching image, keeps unlisted ones', async () => {
      const { forwarded, gate } = await forwardedProviders({ image: 'redis', tag: '7' })
      expect(forwarded).to.deep.equal([OTHER])
      const body = JSON.parse(gate!.content[0].text)
      expect(body.subsidyProvidersDroppedByImageGate).to.deep.equal([SPONSOR])
      expect(body.imageGateNote).to.contain('subsidy_recommend')
    })

    it('drops an allowlisted provider when the entrypoint or cmd is overridden', async () => {
      const cmd = await forwardedProviders({ image: 'nginx', dockerCmd: ['sh'] })
      expect(cmd.forwarded).to.deep.equal([OTHER])
      const entry = await forwardedProviders({ image: 'nginx', dockerEntrypoint: ['sh'] })
      expect(entry.forwarded).to.deep.equal([OTHER])
    })

    it('drops an allowlisted provider for a dockerfile build', async () => {
      const { forwarded } = await forwardedProviders({
        image: 'nginx',
        dockerfile: 'FROM nginx'
      })
      expect(forwarded).to.deep.equal([OTHER])
    })

    it('forwards the selection untouched when the node advertises no allowlist', async () => {
      const { forwarded } = await forwardedProviders({ image: 'redis' }, stubbedClient())
      expect(forwarded).to.deep.equal([SPONSOR, OTHER])
    })

    it('forwards the selection untouched when no container is given (extend)', async () => {
      const { forwarded } = await forwardedProviders(undefined)
      expect(forwarded).to.deep.equal([SPONSOR, OTHER])
    })
  })

  it('is bypassed by skipEscrowPreflight', async () => {
    let called = false
    const gate = await serviceEscrowGate({
      ...GATE_ARGS,
      nodeClient: stubbedClient(),
      evmRegistry: fakeEvmRegistry,
      args: { authToken: fakeAuthToken(), skipEscrowPreflight: true },
      runPreflight: () => {
        called = true
        return Promise.resolve(preflightResult(false))
      }
    })
    expect(gate).to.equal(undefined)
    expect(called).to.equal(false)
  })

  it('proceeds (best-effort) when no evmRegistry is configured', async () => {
    const gate = await serviceEscrowGate({
      ...GATE_ARGS,
      nodeClient: stubbedClient(),
      evmRegistry: undefined,
      args: { authToken: fakeAuthToken() },
      runPreflight: () => Promise.resolve(preflightResult(false))
    })
    expect(gate).to.equal(undefined)
  })

  it('proceeds when the payer cannot be resolved from the auth inputs', async () => {
    const gate = await serviceEscrowGate({
      ...GATE_ARGS,
      nodeClient: stubbedClient(),
      evmRegistry: fakeEvmRegistry,
      args: { authToken: 'not-a-jwt' },
      runPreflight: () => Promise.resolve(preflightResult(false))
    })
    expect(gate).to.equal(undefined)
  })

  it('proceeds when an internal step throws, letting the node decide', async () => {
    const nodeClient = new NodeClient()
    stub(nodeClient, 'status', resolves(new Error('rpc down')))
    const gate = await serviceEscrowGate({
      ...GATE_ARGS,
      nodeClient,
      evmRegistry: fakeEvmRegistry,
      args: { authToken: fakeAuthToken() },
      runPreflight: () => Promise.resolve(preflightResult(false))
    })
    expect(gate).to.equal(undefined)
  })

  it('skips the gate entirely for a zero-cost service instead of building an invalid payment', async () => {
    let called = false
    const gate = await serviceEscrowGate({
      ...GATE_ARGS,
      // Priced at 0 → escrow_preflight's strictly-positive paymentSchema would reject it.
      env: env({
        fees: { '8453': [{ feeToken: TOKEN, prices: [{ id: 'cpu', price: 0 }] }] }
      }),
      nodeClient: stubbedClient(),
      evmRegistry: fakeEvmRegistry,
      args: { authToken: fakeAuthToken() },
      runPreflight: () => {
        called = true
        return Promise.resolve(preflightResult(false))
      }
    })
    expect(gate).to.equal(undefined)
    expect(called).to.equal(false)
  })

  it('proceeds when the env has no fee schedule for the pair (node will 400 authoritatively)', async () => {
    const gate = await serviceEscrowGate({
      ...GATE_ARGS,
      env: env({ fees: {} }),
      nodeClient: stubbedClient(),
      evmRegistry: fakeEvmRegistry,
      args: { authToken: fakeAuthToken() },
      runPreflight: () => Promise.resolve(preflightResult(false))
    })
    expect(gate).to.equal(undefined)
  })
})

describe('serviceContainerSpecSchema: ports & metadata validation', () => {
  const spec = z.object(serviceContainerSpecSchema)

  it('accepts a valid ports + metadata spec', () => {
    const r = spec.safeParse({
      ports: [{ containerPort: 8080, hostPort: 30005 }, { containerPort: 8081 }],
      metadata: { env: 'staging', replicas: 2, pinned: true }
    })
    expect(r.success).to.equal(true)
  })

  it('rejects a non-integer or out-of-range port', () => {
    expect(spec.safeParse({ ports: [{ containerPort: 8080.5 }] }).success).to.equal(false)
    expect(spec.safeParse({ ports: [{ containerPort: 70000 }] }).success).to.equal(false)
    expect(
      spec.safeParse({ ports: [{ containerPort: 8080, hostPort: 70000 }] }).success
    ).to.equal(false)
  })

  it('rejects a ports entry missing containerPort', () => {
    expect(spec.safeParse({ ports: [{ hostPort: 30005 }] }).success).to.equal(false)
  })

  it('rejects a non-scalar metadata value', () => {
    expect(spec.safeParse({ metadata: { nested: { a: 1 } } }).success).to.equal(false)
    expect(spec.safeParse({ metadata: { bad: null } }).success).to.equal(false)
  })

  it('treats both fields as optional', () => {
    expect(spec.safeParse({}).success).to.equal(true)
  })
})
