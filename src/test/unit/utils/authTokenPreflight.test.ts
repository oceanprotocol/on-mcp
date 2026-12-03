import { expect } from 'chai'
import {
  AUTH_TOKEN_VERSION,
  PROTOCOL_COMMANDS,
  UNRESTRICTED_AUDIENCE
} from '@oceanprotocol/lib'

import { checkAuthTokenUsable } from '../../../utils/auth.js'
import { resolveAuth } from '../../../tools/p2pSchemas.js'

// Real libp2p peerIds (so canonicalization is exercised, not a no-op on placeholder strings).
const NODE_A = '12D3KooWEyoppNCUx8Yx66oV9fJnriXwCcXwDDUA2kj6vnc6iDEp'
const NODE_B = '12D3KooWGBNjxKWVKmGaXm8DQEt1xEBYt3JxfHEBHbTubZCg5qsq'
// NODE_A in base32 CIDv1 — a different valid encoding of the *same* identity.
const NODE_A_BASE32 = 'bafzaajaiaejcatfvvp3k26p36wv3zsx4yju5qxgsmupnjoefwwdj6ja25xyklorj'
// DOWNLOAD === 'download', COMPUTE_START === 'startCompute'
const { DOWNLOAD, COMPUTE_START: START } = PROTOCOL_COMMANDS

/** Build an unsigned JWT (header.payload.signature) with the given claims — signature not verified. */
function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString(
    'base64url'
  )
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig-not-verified`
}

/** A v2 scoped token. Omit audience/scope to leave that dimension unrestricted. */
function v2Token(claims: {
  audience?: string[]
  scope?: string[]
  validUntil?: number
}): string {
  return makeJwt({
    address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    nonce: 1,
    v: AUTH_TOKEN_VERSION,
    validUntil: Date.now() + 3_600_000, // +1h unless overridden below
    ...claims
  })
}

describe('checkAuthTokenUsable (scoped-token pre-flight)', () => {
  it('returns null for an undecodable token (nothing to pre-check)', () => {
    expect(checkAuthTokenUsable('not-a-jwt', { command: DOWNLOAD })).to.equal(null)
  })

  it('returns null for a legacy (pre-v2) token regardless of command/node', () => {
    const legacy = makeJwt({ address: '0xabc', nonce: 1 }) // no `v`
    expect(
      checkAuthTokenUsable(legacy, { nodePeerId: NODE_A, command: DOWNLOAD })
    ).to.equal(null)
  })

  it('blocks a v2 token whose validUntil is already in the past', () => {
    const token = v2Token({ validUntil: Date.now() - 5_000 })
    const reason = checkAuthTokenUsable(token, { nodePeerId: NODE_A, command: DOWNLOAD })
    expect(reason)
      .to.be.a('string')
      .and.match(/expired/i)
  })

  it('blocks when the target node is not in a present audience', () => {
    const token = v2Token({ audience: [NODE_B] })
    const reason = checkAuthTokenUsable(token, { nodePeerId: NODE_A, command: DOWNLOAD })
    expect(reason).to.match(/not valid at the target node/i)
    expect(reason).to.contain(NODE_A)
  })

  it('passes when the target node IS in the audience', () => {
    const token = v2Token({ audience: [NODE_A, NODE_B] })
    expect(
      checkAuthTokenUsable(token, { nodePeerId: NODE_A, command: DOWNLOAD })
    ).to.equal(null)
  })

  it('does NOT block on audience when the target peerId is unknown (fail open)', () => {
    const token = v2Token({ audience: [NODE_B] })
    expect(checkAuthTokenUsable(token, { command: DOWNLOAD })).to.equal(null)
  })

  it('matches the same identity across encodings: base32 audience vs base58 target', () => {
    const token = v2Token({ audience: [NODE_A_BASE32] })
    expect(
      checkAuthTokenUsable(token, { nodePeerId: NODE_A, command: DOWNLOAD })
    ).to.equal(null)
  })

  it('matches the same identity across encodings: base58 audience vs base32 target', () => {
    const token = v2Token({ audience: [NODE_A] })
    expect(
      checkAuthTokenUsable(token, { nodePeerId: NODE_A_BASE32, command: DOWNLOAD })
    ).to.equal(null)
  })

  it('skips the audience gate when the target peerId cannot be canonicalized (fail open)', () => {
    const token = v2Token({ audience: [NODE_A] })
    expect(
      checkAuthTokenUsable(token, { nodePeerId: 'not-a-peer-id', command: DOWNLOAD })
    ).to.equal(null)
  })

  it('treats a lone unrestricted-audience sentinel as no restriction', () => {
    const token = v2Token({ audience: [UNRESTRICTED_AUDIENCE] })
    expect(
      checkAuthTokenUsable(token, { nodePeerId: NODE_A, command: DOWNLOAD })
    ).to.equal(null)
  })

  it('blocks when the command is not in a present scope', () => {
    const token = v2Token({ scope: [START] })
    const reason = checkAuthTokenUsable(token, { nodePeerId: NODE_A, command: DOWNLOAD })
    expect(reason).to.match(/does not permit/i)
    expect(reason).to.contain(DOWNLOAD)
  })

  it('passes when the command IS in the scope', () => {
    const token = v2Token({ scope: [DOWNLOAD, START] })
    expect(
      checkAuthTokenUsable(token, { nodePeerId: NODE_A, command: DOWNLOAD })
    ).to.equal(null)
  })

  it('does NOT block on scope when the command is unknown (fail open)', () => {
    const token = v2Token({ scope: [START] })
    expect(checkAuthTokenUsable(token, { nodePeerId: NODE_A })).to.equal(null)
  })

  it('passes a fully-matching node-scoped, command-scoped token', () => {
    const token = v2Token({ audience: [NODE_A], scope: [DOWNLOAD] })
    expect(
      checkAuthTokenUsable(token, { nodePeerId: NODE_A, command: DOWNLOAD })
    ).to.equal(null)
  })
})

describe('resolveAuth scoped-token guard', () => {
  it('throws a clear error when the token cannot be used for this command', () => {
    const token = v2Token({ scope: [START] })
    expect(() =>
      resolveAuth(token, undefined, { nodePeerId: NODE_A, command: DOWNLOAD })
    ).to.throw(/will not work for this call/i)
  })

  it('throws when the token is bound to a different node', () => {
    const token = v2Token({ audience: [NODE_B] })
    expect(() =>
      resolveAuth(token, undefined, { nodePeerId: NODE_A, command: DOWNLOAD })
    ).to.throw(/not valid at the target node/i)
  })

  it('returns the token unchanged when the claims permit the call', () => {
    const token = v2Token({ audience: [NODE_A], scope: [DOWNLOAD] })
    expect(
      resolveAuth(token, undefined, { nodePeerId: NODE_A, command: DOWNLOAD })
    ).to.equal(token)
  })

  it('skips the pre-flight entirely when no context is passed (back-compat)', () => {
    // A token that WOULD mismatch is still returned when the caller gives no preflight context.
    const token = v2Token({ scope: [START] })
    expect(resolveAuth(token, undefined)).to.equal(token)
  })

  it('still rejects supplying both authToken and completeSignature', () => {
    const token = v2Token({ scope: [DOWNLOAD] })
    const sig = { consumerAddress: '0xabc', nonce: '1', signature: '0xsig' }
    expect(() =>
      resolveAuth(token, sig, { nodePeerId: NODE_A, command: DOWNLOAD })
    ).to.throw(/not both/i)
  })
})
