import { expect } from 'chai'
import { PROTOCOL_COMMANDS } from '@oceanprotocol/lib'

import { registerP2pProviderTools } from '../../../tools/p2pProviderTools.js'

type Handler = (args: any) => Promise<any>

// The real scope value an agent must pass (PROTOCOL_COMMANDS.COMPUTE_START === 'startCompute'),
// not the `computeStart` method name — kept as the constant so a lib rename can't silently drift.
const COMPUTE_START_SCOPE = PROTOCOL_COMMANDS.COMPUTE_START

// Hardhat account #0 private key — valid test key, no real funds.
const VALID_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'

function getHandler(nodeClient: any): Handler {
  let handler: Handler | undefined
  const server = {
    registerTool(name: string, _config: unknown, fn: Handler) {
      if (name === 'create_auth_token') handler = fn
    }
  }
  registerP2pProviderTools({ server: server as any, nodeClient })
  if (!handler) throw new Error('create_auth_token was not registered')
  return handler
}

function resultObject(res: any) {
  return JSON.parse(res.content[0].text).result
}

describe('create_auth_token tool', () => {
  it('ephemeral: returns token + generated address + throwaway privateKey', async () => {
    let signerAddress: string | undefined
    let passedOptions: any
    const nodeClient = {
      createAuthTokenWithSigner(_node: any, signer: any, _timeout: number, options: any) {
        signerAddress = signer.address
        passedOptions = options
        return Promise.resolve('jwt-ephemeral')
      }
    }
    const before = Date.now()
    const res = await getHandler(nodeClient)({ nodeId: 'peer-1', ephemeral: true })
    expect(res.isError).to.not.equal(true)
    const out = resultObject(res)
    expect(out.token).to.equal('jwt-ephemeral')
    expect(out.consumerAddress).to.match(/^0x[0-9a-fA-F]{40}$/)
    expect(out.privateKey).to.match(/^0x[0-9a-fA-F]{64}$/)
    expect(out.consumerAddress.toLowerCase()).to.equal(signerAddress?.toLowerCase())
    expect(out.disclaimer).to.be.a('string').and.have.length.greaterThan(0)
    // ocean.js v11: a required validUntil (epoch ms) must be computed and surfaced.
    expect(out.validUntil).to.be.a('number').and.be.greaterThan(before)
    expect(passedOptions.validUntil).to.equal(out.validUntil)
  })

  it('clamps validUntil to the node maxTokenLifetime and passes scope through', async () => {
    let passedOptions: any
    const nodeClient = {
      getNodeAuthTokenPolicy() {
        return Promise.resolve({ maxTokenLifetime: 3600 }) // 1h cap
      },
      createAuthTokenWithSigner(
        _node: any,
        _signer: any,
        _timeout: number,
        options: any
      ) {
        passedOptions = options
        return Promise.resolve('jwt')
      }
    }
    const before = Date.now()
    const res = await getHandler(nodeClient)({
      nodeId: 'peer-1',
      ephemeral: true,
      ttlSeconds: 86_400, // request 24h, node caps at 1h
      scope: [COMPUTE_START_SCOPE]
    })
    const after = Date.now()
    expect(res.isError).to.not.equal(true)
    const out = resultObject(res)
    // Clamped to the node cap LESS the 60s clock-skew margin (3600 - 60 = 3540s), never 24h.
    const expectedTtlMs = (3600 - 60) * 1000
    expect(out.validUntil).to.be.within(before + expectedTtlMs, after + expectedTtlMs)
    expect(passedOptions.scope).to.deep.equal([COMPUTE_START_SCOPE])
    expect(out.scope).to.deep.equal([COMPUTE_START_SCOPE])
  })

  it('forwards allowUnverifiedIssuer only when explicitly set', async () => {
    let opts: any
    const nodeClient = {
      createAuthTokenWithSigner(_n: any, _s: any, _t: number, options: any) {
        opts = options
        return Promise.resolve('jwt')
      }
    }
    await getHandler(nodeClient)({ nodeId: 'peer-1', ephemeral: true })
    expect(opts.allowUnverifiedIssuer).to.equal(undefined)
    await getHandler(nodeClient)({
      nodeId: 'peer-1',
      ephemeral: true,
      allowUnverifiedIssuer: true
    })
    expect(opts.allowUnverifiedIssuer).to.equal(true)
  })

  function capture(policy: () => Promise<any>) {
    const seen: { opts?: any } = {}
    const nodeClient = {
      getNodeAuthTokenPolicy: policy,
      createAuthTokenWithSigner(_n: any, _s: any, _t: number, options: any) {
        seen.opts = options
        return Promise.resolve('jwt')
      }
    }
    return { seen, nodeClient }
  }

  it('policy lookup failure is non-fatal and falls back to the requested/default TTL', async () => {
    const { seen, nodeClient } = capture(() => Promise.reject(new Error('unreachable')))
    const before = Date.now()
    const res = await getHandler(nodeClient)({ nodeId: 'peer-1', ephemeral: true })
    expect(res.isError).to.not.equal(true)
    expect(seen.opts.validUntil).to.be.within(
      before + 86_400_000,
      Date.now() + 86_400_000
    )
  })

  it('legacy node (policy undefined) uses the requested ttlSeconds uncapped', async () => {
    const { seen, nodeClient } = capture(() => Promise.resolve(undefined))
    const before = Date.now()
    await getHandler(nodeClient)({
      nodeId: 'peer-1',
      ephemeral: true,
      ttlSeconds: 7 * 86_400
    })
    expect(seen.opts.validUntil).to.be.at.least(before + 7 * 86_400_000)
  })

  it('a ttlSeconds shorter than maxTokenLifetime is honoured (not raised to the cap)', async () => {
    const { seen, nodeClient } = capture(() =>
      Promise.resolve({ maxTokenLifetime: 3600 })
    )
    const before = Date.now()
    await getHandler(nodeClient)({ nodeId: 'peer-1', ephemeral: true, ttlSeconds: 60 })
    expect(seen.opts.validUntil).to.be.within(before + 60_000, Date.now() + 60_000)
  })

  it('empty scope array is omitted from options and result', async () => {
    const { seen, nodeClient } = capture(() => Promise.resolve({}))
    const res = await getHandler(nodeClient)({
      nodeId: 'peer-1',
      ephemeral: true,
      scope: []
    })
    expect(seen.opts).to.not.have.property('scope')
    expect(resultObject(res)).to.not.have.property('scope')
  })

  it('allowUnverifiedIssuer:false is not forwarded (secure default)', async () => {
    const { seen, nodeClient } = capture(() => Promise.resolve({}))
    await getHandler(nodeClient)({
      nodeId: 'peer-1',
      ephemeral: true,
      allowUnverifiedIssuer: false
    })
    expect(seen.opts).to.not.have.property('allowUnverifiedIssuer')
  })

  it('privateKey path also surfaces validUntil/scope and forwards options', async () => {
    const { seen, nodeClient } = capture(() => Promise.resolve({ maxTokenLifetime: 600 }))
    const res = await getHandler(nodeClient)({
      nodeId: 'peer-1',
      privateKey: VALID_PK,
      scope: [COMPUTE_START_SCOPE]
    })
    const out = resultObject(res)
    expect(out.validUntil).to.equal(seen.opts.validUntil)
    expect(out.scope).to.deep.equal([COMPUTE_START_SCOPE])
    expect(res.content[0].text).to.not.contain(VALID_PK)
  })

  it('privateKey: returns token + derived address and never echoes the key', async () => {
    const nodeClient = {
      createAuthTokenWithSigner() {
        return Promise.resolve('jwt-own')
      }
    }
    const res = await getHandler(nodeClient)({ nodeId: 'peer-1', privateKey: VALID_PK })
    expect(res.content[0].text).to.not.contain(VALID_PK)
    const out = resultObject(res)
    expect(out.token).to.equal('jwt-own')
    expect(out.consumerAddress).to.match(/^0x[0-9a-fA-F]{40}$/)
    expect(out.privateKey).to.equal(undefined)
  })

  it('rejects when no auth source is provided', async () => {
    const res = await getHandler({})({ nodeId: 'peer-1' })
    expect(res.isError).to.equal(true)
  })

  it('rejects when more than one auth source is provided', async () => {
    const res = await getHandler({})({
      nodeId: 'peer-1',
      ephemeral: true,
      privateKey: VALID_PK
    })
    expect(res.isError).to.equal(true)
  })

  it('returns isError on an invalid privateKey and never echoes it', async () => {
    const nodeClient = {
      createAuthTokenWithSigner() {
        return Promise.resolve('x')
      }
    }
    const badKey = 'super-secret-not-hex-passphrase'
    const res = await getHandler(nodeClient)({ nodeId: 'peer-1', privateKey: badKey })
    expect(res.isError).to.equal(true)
    expect(res.content[0].text).to.not.contain(badKey)
  })

  it('does not echo the insecure "allowUnverifiedIssuer" override hint to the agent', async () => {
    // The lib throws this verbatim for a pre-OJ-03 / unverifiable node. Surfacing it would coach
    // an autonomous agent into disabling the node-identity check.
    const libMsg =
      'Node did not return a signedChallenge (pre-OJ-03 node?). Refusing to mint a token over an ' +
      'unverified issuer. Pass { allowUnverifiedIssuer: true } to override (insecure).'
    const nodeClient = {
      createAuthTokenWithSigner() {
        return Promise.reject(new Error(libMsg))
      }
    }
    const res = await getHandler(nodeClient)({ nodeId: 'peer-1', ephemeral: true })
    expect(res.isError).to.equal(true)
    expect(res.content[0].text).to.not.contain('allowUnverifiedIssuer')
    expect(res.content[0].text).to.match(/identity could not be verified/i)
  })

  it('an over-cap lifetime error advises a SMALLER ttlSeconds', async () => {
    const nodeClient = {
      createAuthTokenWithSigner() {
        return Promise.reject(
          new Error(
            "validUntil exceeds the node's maxTokenLifetime (3600s); choose an earlier expiry."
          )
        )
      }
    }
    const res = await getHandler(nodeClient)({ nodeId: 'peer-1', ephemeral: true })
    expect(res.isError).to.equal(true)
    expect(res.content[0].text).to.match(/smaller ttlSeconds/i)
    expect(res.content[0].text).to.not.match(/larger ttlSeconds/i)
  })

  it('an already-past expiry is NOT treated as over-cap (no "smaller ttl" advice)', async () => {
    // "must be in the future" means the computed expiry is in the past (clock skew / tiny TTL);
    // advising a smaller TTL would make it worse, so the two cases must stay distinct.
    const nodeClient = {
      createAuthTokenWithSigner() {
        return Promise.reject(new Error('validUntil must be in the future'))
      }
    }
    const res = await getHandler(nodeClient)({ nodeId: 'peer-1', ephemeral: true })
    expect(res.isError).to.equal(true)
    expect(res.content[0].text).to.not.match(/smaller ttlSeconds/i)
    expect(res.content[0].text).to.match(/larger ttlSeconds/i)
  })

  it('privateKey: a downstream mint failure never echoes the key', async () => {
    const nodeClient = {
      createAuthTokenWithSigner() {
        // Worst case: the underlying error text embeds the key. The handler must
        // not surface it on the user-key path.
        return Promise.reject(new Error(`signing exploded ${VALID_PK}`))
      }
    }
    const res = await getHandler(nodeClient)({ nodeId: 'peer-1', privateKey: VALID_PK })
    expect(res.isError).to.equal(true)
    expect(res.content[0].text).to.not.contain(VALID_PK)
  })
})
