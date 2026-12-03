import { Wallet, getAddress } from 'ethers'
import { AUTH_TOKEN_VERSION, UNRESTRICTED_AUDIENCE } from '@oceanprotocol/lib'
import { peerIdFromString } from '@libp2p/peer-id'

/**
 * Claims readable from an ocean-node auth-token JWT payload. The v2 scoped-token fields
 * (`v`/`audience`/`scope`/`validUntil`) are absent on legacy (pre-v2) tokens, and `audience`/`scope`
 * are omitted on a v2 token that left them unrestricted. Mirror of ocean-node's claim set.
 */
export interface AuthTokenClaims {
  address?: string
  /** Token version. Absent ⇒ legacy (unrestricted) token; 2 ⇒ node-scoped v2 token. */
  v?: number
  /** Node peerIds the token is valid at. Absent/empty ⇒ unrestricted (any node). */
  audience?: string[]
  /** Protocol commands the token may perform (PROTOCOL_COMMANDS values). Absent/empty ⇒ any. */
  scope?: string[]
  /** Absolute expiry, epoch ms. Required on every v2 token. */
  validUntil?: number
}

/**
 * Base64url-decode an auth-token JWT payload **without verifying** the signature — the token is
 * HS256-signed with the node's own secret, which this MCP server does not hold. Returns null when
 * the token is not a decodable JWT. The claims are a client-side hint only (consumer address,
 * scoped-token pre-flight); the node re-validates authoritatively on every call.
 */
export function decodeAuthTokenClaims(authToken: string): AuthTokenClaims | null {
  const parts = authToken.split('.')
  if (parts.length < 2) return null
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    const payload = JSON.parse(json) as Record<string, unknown>
    if (!payload || typeof payload !== 'object') return null
    const strArray = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.filter((e): e is string => typeof e === 'string') : undefined
    return {
      address: typeof payload.address === 'string' ? payload.address : undefined,
      v: typeof payload.v === 'number' ? payload.v : undefined,
      audience: strArray(payload.audience),
      scope: strArray(payload.scope),
      validUntil: typeof payload.validUntil === 'number' ? payload.validUntil : undefined
    }
  } catch {
    return null
  }
}

/**
 * Decode the `address` claim from an ocean-node auth-token JWT **without verifying** the
 * signature. See {@link decodeAuthTokenClaims}. Treat the returned address as a hint, never as
 * authenticated identity.
 */
export function decodeAuthTokenAddress(authToken: string): string {
  if (authToken.split('.').length < 2) {
    throw new Error('Invalid auth token: not a JWT (expected header.payload.signature)')
  }
  const claims = decodeAuthTokenClaims(authToken)
  if (!claims) {
    throw new Error('Invalid auth token: payload is not valid base64url JSON')
  }
  if (!claims.address) {
    throw new Error('Invalid auth token: missing `address` claim')
  }
  return getAddress(claims.address)
}

/**
 * Canonicalize a peerId to the base58 string ocean-node stores and compares against (the same form
 * the lib writes into a token's audience). Returns null when the value does not parse as a peerId,
 * so the caller can skip a comparison it cannot make reliably rather than risk a false mismatch.
 */
function canonicalPeerId(value: string): string | null {
  try {
    return peerIdFromString(value).toString()
  } catch {
    return null
  }
}

/**
 * Client-side pre-flight for a scoped (v2) auth token, mirroring ocean-node's `enforceScopedClaims`.
 * Returns a human-readable reason the token would be REJECTED for this command at this node, or
 * null when it is usable or cannot be pre-checked.
 *
 * It reports ONLY a positive, certain mismatch — an expired v2 token, a target peerId absent from a
 * present `audience`, or a command absent from a present `scope`. Anything uncertain (undecodable
 * token, legacy token, absent claim, unknown target peerId or command, the unrestricted-audience
 * sentinel) returns null, so the pre-flight can never block a token the node would accept. It does
 * not replace node authorization: revocation, payment, policy and the node's own clock still apply.
 */
export function checkAuthTokenUsable(
  authToken: string,
  target: { nodePeerId?: string; command?: string }
): string | null {
  const claims = decodeAuthTokenClaims(authToken)
  // Not decodable, or a legacy (pre-v2) token carrying no scoped claims ⇒ nothing to pre-check.
  if (!claims || claims.v !== AUTH_TOKEN_VERSION) return null

  // Expiry — the one gate that needs no target context.
  if (typeof claims.validUntil === 'number' && claims.validUntil <= Date.now()) {
    const agoSeconds = Math.round((Date.now() - claims.validUntil) / 1000)
    return `the token expired ${agoSeconds}s ago (validUntil ${claims.validUntil} epoch-ms); mint a fresh token`
  }
  // Audience — only when both the claim and the concrete target peerId are known. A lone
  // unrestricted sentinel is treated as no restriction (the lib omits it, but stay lenient).
  const audience = claims.audience?.filter((a) => a !== UNRESTRICTED_AUDIENCE)
  if (audience && audience.length && target.nodePeerId) {
    // Compare canonical peer identities, not raw strings: one peerId has several valid encodings
    // (base58btc vs base32 CIDv1), so a raw-string compare could falsely reject a matching node.
    // Canonicalize both sides the way the lib does. If the target peerId does not canonicalize, skip
    // this gate (fail open) rather than risk a false block; an audience entry that does not parse
    // falls back to its raw string (a genuinely malformed entry still won't match, as the node too
    // would reject it).
    const targetId = canonicalPeerId(target.nodePeerId)
    if (targetId) {
      const audienceIds = audience.map((a) => canonicalPeerId(a) ?? a)
      if (!audienceIds.includes(targetId)) {
        return `the token is bound to node(s) [${audience.join(', ')}] and is not valid at the target node ${target.nodePeerId}`
      }
    }
  }
  // Scope — only when both the claim and the concrete command are known.
  if (claims.scope && claims.scope.length && target.command) {
    if (!claims.scope.includes(target.command)) {
      return `the token scope [${claims.scope.join(', ')}] does not permit the '${target.command}' command`
    }
  }
  return null
}

/**
 * Resolve the consumer (payer) ethereum address from one of the supported identity inputs.
 * Precedence: `privateKey` (the signer) → explicit `consumerAddress` → `authToken` (decoded).
 * Throws when none is supplied.
 */
export function resolveConsumerAddress(opts: {
  authToken?: string
  privateKey?: string
  consumerAddress?: string
}): string {
  const { authToken, privateKey, consumerAddress } = opts
  if (privateKey && privateKey.length > 0) {
    try {
      return new Wallet(privateKey).address
    } catch {
      // Never surface the raw ethers error — it embeds the supplied key value.
      throw new Error(
        'Invalid private key format (must be a 0x-prefixed 32-byte hex string)'
      )
    }
  }
  if (consumerAddress && consumerAddress.length > 0) return getAddress(consumerAddress)
  if (authToken && authToken.length > 0) return decodeAuthTokenAddress(authToken)
  throw new Error('Provide an identity: one of consumerAddress, privateKey, or authToken')
}
