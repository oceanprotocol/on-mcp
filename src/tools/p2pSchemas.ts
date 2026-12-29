import { z } from 'zod/v4'
import { multiaddr } from '@multiformats/multiaddr'
import type { Multiaddr } from '@multiformats/multiaddr'
import {
  PROTOCOL_COMMANDS,
  type CompleteSignature,
  type SignerOrAuthTokenOrSignature
} from '@oceanprotocol/lib'
import { checkAuthTokenUsable } from '../utils/auth.js'

export type NodeP2PInput = {
  nodeId: string | null
  multiaddress?: Multiaddr[]
}

/** Shared doc block for tools that accept ocean.js SignerOrAuthTokenOrSignature via MCP. */
export const P2P_AUTH_SIGNING_GUIDE = `## Identity modes for an agent
An agent acting for a user proves identity in one of two ways: (1) it **holds a private key** and signs locally (mint a token via create_auth_token, or build a completeSignature), or (2) the user/agent **passes an authToken**. Only the private-key mode can also auto-fix escrow (deposit/authorize). **Auth tokens are per-node** — a token is bound to the node it was minted for and must match the computeStart target peerID. If the user has neither a key nor a token, mint one at **https://dashboard.oncompute.ai/nodes/tokens** (requires the target node peerID).

## Authentication
Provide **exactly one** of:
- **authToken**: JWT string from the node (createAuthToken / generateAuthToken in ocean.js, or minted at https://dashboard.oncompute.ai/nodes/tokens). Sent as the request authorization header; the node derives your consumer address from the token.
- **completeSignature**: Use when the wallet signs outside this MCP server. Object fields:
  - **consumerAddress**: Checksummed or lower-case 0x-prefixed address of the signer.
  - **nonce**: String decimal integer equal to **(nonce returned by getNonce) + 1**. ocean.js \`getSignedCommandParams\` fetches the current nonce from the node, adds 1, and uses that string when signing.
  - **signature**: Hex signature string from your wallet.

### Plaintext string to sign (before hashing)
Build **one string with no separators** (same as BaseProvider \`getSignature\` in ocean.js):
\`message = String(consumerAddress) + String(nonce) + String(protocolCommand) + String(issuerPeerId)\`

\`protocolCommand\` must be the exact command string for this call (see PROTOCOL_COMMANDS in @oceanprotocol/lib), e.g. \`${PROTOCOL_COMMANDS.COMPUTE_START}\` for paid compute start.

\`issuerPeerId\` is the **target node's libp2p peerId** (the \`id\` field from **node_status**) and is appended for **every signed command** (ocean.js v11, anti-replay: a signature made for one node cannot be replayed against another). Omitting it yields a signature the node rejects. When you pass identity as a \`privateKey\`/\`authToken\` the MCP tools derive and append the peerId for you; **only a hand-built \`completeSignature\` must append it itself** (use the target node's \`id\` from **node_status**).

> **create_auth_token is a special case.** Its v11 signed message carries an extra scoped-token suffix (\`|v:…|aud:…|cmd:…|exp:…\`) and a required \`validUntil\`. **Do not hand-build it** — call the \`create_auth_token\` tool (ephemeral or your own key) or mint a JWT in the dashboard, then pass the result as \`authToken\`.

### Nonce workflow
1. Call **getNonce** with the same target node and your **consumerAddress**.
2. Let \`n\` be the returned integer. Set **nonce** in completeSignature to **String(n + 1)** (not \`n\`).

### How ocean.js hashes and signs (SignatureUtils.signRequest)
1. \`consumerMessage = solidityPackedKeccak256(['bytes'], [hexlify(toUtf8Bytes(message))])\` — i.e. Keccak-256 over the UTF-8 bytes of \`message\`.
2. \`messageHashBytes = toBeArray(consumerMessage)\` (32 bytes).
3. \`signer.signMessage(messageHashBytes)\` — EIP-191 personal signature over that 32-byte payload.

If you reimplement signing without ocean.js, your wallet must produce the same EIP-191 signature as ethers v6 \`signMessage\` on those 32 bytes.

### Protocol command strings for this API
| Operation | protocolCommand |
|-----------|-----------------|
| validateDdo | \`${PROTOCOL_COMMANDS.VALIDATE_DDO}\` |
| computeStart | \`${PROTOCOL_COMMANDS.COMPUTE_START}\` |
| freeComputeStart | \`${PROTOCOL_COMMANDS.FREE_COMPUTE_START}\` |
| computeStop | \`${PROTOCOL_COMMANDS.COMPUTE_STOP}\` |
| getComputeResult | \`${PROTOCOL_COMMANDS.COMPUTE_GET_RESULT}\` |
| downloadNodeLogs | \`${PROTOCOL_COMMANDS.GET_LOGS}\` |
| createPersistentStorageBucket | \`${PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET}\` |
| getPersistentStorageBuckets | \`${PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_BUCKETS}\` |
| listPersistentStorageFiles | \`${PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_FILES}\` |
| getPersistentStorageFileObject | \`${PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_FILE_OBJECT}\` |
| deletePersistentStorageFile | \`${PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DELETE_FILE}\` |
| uploadPersistentStorageFile | \`${PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPLOAD_FILE}\` |
| encrypt (p2p_encrypt) | \`${PROTOCOL_COMMANDS.ENCRYPT}\` |
| download_asset_file | \`${PROTOCOL_COMMANDS.DOWNLOAD}\` |
| create_auth_token | \`${PROTOCOL_COMMANDS.CREATE_AUTH_TOKEN}\` — **use the \`create_auth_token\` tool, do not hand-build** (v2 scoped-token message + required validUntil; see above) |
| serviceStart | \`${PROTOCOL_COMMANDS.SERVICE_START}\` |
| serviceStatus | \`${PROTOCOL_COMMANDS.SERVICE_GET_STATUS}\` |
| getServices | \`${PROTOCOL_COMMANDS.SERVICE_LIST}\` |
| serviceExtend | \`${PROTOCOL_COMMANDS.SERVICE_EXTEND}\` |
| serviceRestart | \`${PROTOCOL_COMMANDS.SERVICE_RESTART}\` |
| serviceStop | \`${PROTOCOL_COMMANDS.SERVICE_STOP}\` |
| serviceLogs | \`${PROTOCOL_COMMANDS.SERVICE_GET_STREAMABLE_LOGS}\` |
| getServiceTemplates | \`${PROTOCOL_COMMANDS.SERVICE_GET_TEMPLATES}\` — **no auth**, no signature |

**computeStatus** still requires authToken or completeSignature (ocean.js passes consumerAddress and authorization); there is no separate extra signature field in the body beyond what the library adds.`

/**
 * Compact pointers used *inside tool descriptions* in place of the full guide blocks above. The
 * full text now lives in built-in MCP resources (see `resourceCatalog.ts`); pasting it verbatim
 * into ~25 tool descriptions dominated the `tools/list` manifest. Each pointer keeps the one or two
 * lines an agent needs to act plus a link to the resource for the rest. URIs are kept as string
 * literals here (not imported) to avoid a resources↔tools import cycle; they must match the URIs in
 * `resourceCatalog.ts`.
 */
export const P2P_AUTH_SIGNING_POINTER = `### Authentication (signed request)
Authenticated call: provide **exactly one** of \`authToken\` (a node JWT) or \`completeSignature\`. The full signing workflow — identity modes, the plaintext message layout, \`nonce = getNonce + 1\`, ocean.js EIP-191 hashing, and the protocolCommand-per-operation table — is the resource **\`ocean://docs/auth-signing\`** (fetch with \`get_resource\`); use the row matching this tool's protocolCommand (named above). No key or token? Mint one at https://dashboard.oncompute.ai/nodes/tokens (needs the target node peerID).`

export const P2P_COMPUTE_PAYMENT_POINTER = `### Cost & escrow lock
Trust \`payment.amount\` (raw base units) — never self-compute cost; denominate with \`get_erc20_token_info\` before showing a price. \`payment.minLockSeconds\` (the escrow-lock requirement) is **not** the job duration and is always ≥ it. Full duration-vs-lock rules, the typical paid flow and authorization sizing: resource **\`ocean://docs/compute-payment\`** (\`get_resource\`).`

export const P2P_COMPUTE_POLLING_POINTER = `### After starting: poll to completion
Poll \`computeStatus\` every ~5–10s until terminal — **do not** pause to ask between polls. \`70\`/\`71\` = success → fetch with \`getComputeResult\`; a failed/expired status → stop and report; anything else → keep polling. Full status-code map: resource **\`ocean://docs/compute-polling\`**.`

export const STORAGE_OBJECT_SHAPE_POINTER = `### fileObject shape
Each \`type\` (\`url\`/\`ipfs\`/\`arweave\`/\`s3\`/\`ftp\`/\`nodePersistentStorage\`) has its own required fields — e.g. a \`url\` object needs a lowercase \`method\`, and \`nodePersistentStorage\` is datasets-only. Full per-type field reference: resource **\`ocean://docs/storage-object-shape\`** (\`get_resource\`).`

export const P2P_PERSISTENT_STORAGE_POINTER = `### Node capability check (required first)
Call \`node_status\` on the **same** target first — the persistent-storage tools work only when the status payload includes \`persistentStorage\`. Buckets are scoped to the \`authToken\` consumer, so reuse the same token across create/upload/list/read/delete and the consuming compute job. Details: resource **\`ocean://docs/persistent-storage\`**.`

export const P2P_ADMIN_CONFIG_WARNING = `**Operator-only:** Misuse can break or leak node configuration. Payload must match ocean-node signing expectations for \`fetchConfig\` / \`pushConfig\`.`

/** Shape rules for fileObject — verified against ocean-node @types/fileObject.ts and @types/PersistentStorage.ts. Required fields per type. */
export const STORAGE_OBJECT_SHAPE_GUIDE = `## fileObject shape (required fields per \`type\`)
- \`{ "type": "url", "url": "...", "method": "get" | "post", "headers"?: {...} }\` — **\`method\` is REQUIRED** (lowercase \`get\` or \`post\`; the node rejects with *"URL or method are missing"* otherwise). The URL must not look like a bare file path.
- \`{ "type": "ipfs", "hash": "..." }\`
- \`{ "type": "arweave", "transactionId": "..." }\`
- \`{ "type": "s3", "s3Access": { "endpoint", "objectKey", "bucket", "accessKeyId", "secretAccessKey", "region"?, "forcePathStyle"? } }\`
- \`{ "type": "ftp", "url": "ftp://[user:password@]host[:port]/path" }\`
- \`{ "type": "nodePersistentStorage", "bucketId": "...", "fileName": "..." }\` — **datasets only** (rejected as an algorithm fileObject). Both fields required (else *"nodePersistentStorage requires bucketId and fileName"*). **Recommended:** call **\`getPersistentStorageFileObject\`** with the \`bucketId\` + \`fileName\` (from \`listPersistentStorageFiles\` or what \`createPersistentStorageBucket\` + upload returned) and pass its returned descriptor as the dataset's \`fileObject\`. You can also build the literal \`{ type, bucketId, fileName }\` yourself — the node accepts both. Either way, pass it as a **bare-fileObject dataset** (omit \`documentId\` and \`serviceId\`). Inside the C2D container the file mounts at \`/data/persistentStorage/<bucketId>/<fileName>\` (not \`/data/inputs/\`).`

/** Ocean Protocol's recommended compute nodes — default targets when the user has not specified one. */
export const OCEAN_RECOMMENDED_NODES = [
  {
    peerId: '16Uiu2HAmR9z4EhF9zoZcErrdcEJKCjfTpXJfBcmbNppbT3QYtBpi',
    useFor: 'free' as const,
    note: '**Free compute** (`freeComputeStart`).'
  },
  {
    peerId: '16Uiu2HAm94yL3Sjem2piKmGkiHCdJyTn3F3aWueZTXKT38ekjuzr',
    useFor: 'paid' as const,
    note: '**Paid compute** (`computeStart`) — accepts **COMPY** (Ocean grant token) on Base.'
  }
] as const

export const P2P_RECOMMENDED_NODES_GUIDE = `## Default node targets
If the user has not specified a \`nodeId\` / \`multiaddress\`, default to Ocean's recommended compute nodes by use case:
${OCEAN_RECOMMENDED_NODES.map(({ peerId, note }) => `- \`${peerId}\` — ${note}`).join('\n')}

Resolve their multiaddrs with \`resolve_peer_multiaddr\` before calling node-targeted tools. Only use \`find_provider\` for capacity/feature discovery beyond these defaults.

**For Service-on-Demand, do not use this list or \`find_provider\`.** Service capability is advertised per compute environment (\`features.services\`) and has **no DHT advertise string**, so discovery is a fan-out: use \`findServiceNodes\` / \`findServiceEnvironments\`. The feature is mid-rollout — only some nodes have it enabled today — which is why capability is probed rather than hardcoded.`

/** Returned alongside an ephemeral consumer key so the user understands its throwaway nature. */
export const EPHEMERAL_CONSUMER_KEY_DISCLAIMER =
  'Throwaway key — not persisted server-side. Save the returned privateKey to reuse. No funds initially; fund the address for paid jobs. Ocean Network is not liable for lost or leaked keys.'

/** Shared payment/duration semantics for initializeCompute + computeStart. Field names verified against ocean-node @types/Fees.ts and C2D.ts. */
export const P2P_COMPUTE_PAYMENT_GUIDE = `## Duration vs escrow lock — different things
- **maxJobDuration** / **validUntil**: container run time (seconds). Clamped to env \`[minJobDuration, maxJobDuration]\`; billed at ≥ \`minJobDuration\`. Use \`env.minJobDuration\` for a quick test.
- **payment.minLockSeconds**: escrow-lock requirement = \`maxJobDuration + queueMaxWaitTime + claimDurationTimeout\` (node config; default 3600s). Always ≥ job duration. Your escrow authorization's \`maxLockSeconds\` must be **≥** this — don't shrink job duration to match.

## Cost — never self-compute; always denominate for the user
Node enforces \`resources[].min\`, so requesting \`cpu: 1\` may bill the env minimum. Trust **payment.amount** (raw token base units). Before showing the cost: call **get_erc20_token_info(chainId, payment.token, rawAmount=payment.amount)** and display \`<formattedAmount> <symbol>\` (raw only as a parenthetical). Use the raw value for the on-chain comparisons below.

## Typical paid flow
1. **getComputeEnvironments** → pick env; note \`minJobDuration\`, \`maxJobDuration\`, and \`resources[].min\`.
2. **initializeCompute** with \`validUntil = env.minJobDuration\` → read \`payment.{escrowAddress,amount,minLockSeconds,token,payee}\`.
3. **escrow_preflight** with that \`payment\`, the env \`maxJobDuration\`, and an identity (\`authToken\` / \`privateKey\` / \`consumerAddress\`). It resolves the payer, checks escrow funds + the payee authorization, and returns \`ready\` / \`canStartThisJob\`. With a \`privateKey\` it auto-deposits + authorizes; otherwise it returns a Manage-escrow redirect. Authorizations are provisioned **generously** (\`maxLockedAmount ≥ amount × parallelJobs\`, \`maxLockSeconds ≥ maxJobDuration + 24h\`, \`maxLockCounts ≥ parallelJobs\`) so they are set once and reused — each running job locks the full amount up front. (The low-level \`escrow_get_authorizations\` / \`escrow_get_user_funds\` / \`escrow_deposit\` / \`escrow_authorize\` tools remain for finer control.)
4. **computeStart** with \`maxJobDuration = env.minJobDuration\`. computeStart re-runs this preflight as a hard gate and refuses to start when escrow can't back the job (bypass with \`skipEscrowPreflight: true\`).`

/** Tells the calling model to poll a started job to completion and fetch output without pausing to ask. Status values verified against ocean-node C2DStatusNumber/C2DStatusText. */
export const P2P_COMPUTE_POLLING_GUIDE = `## After starting: poll to completion, fetch output — do NOT ask between polls
Call **computeStatus** every ~5–10s until terminal, then fetch the result without asking. Status (\`C2DStatusNumber\`):
- **70 / 71** → success. Fetch via **getComputeResult** (base64). (There is no URL variant over P2P — the node returns the result bytes directly.)
- **Failure** (\`statusText\` contains "failed" / "expired" / "vulnerabilities" / "disk quota exceeded"; e.g. 11, 13, 32, 41, 61, 62) → stop and report.
- Anything else → in progress; keep polling.`

/** Instructs MCP clients to confirm the node exposes persistent storage via status before calling PS tools. Mirrors ocean-node statusHandler (persistentStorage only when config.persistentStorage is set). */
export const P2P_PERSISTENT_STORAGE_PREREQUISITE = `## Node capability check (required first)
Before **createPersistentStorageBucket**, **getPersistentStorageBuckets**, **listPersistentStorageFiles**, **getPersistentStorageFileObject**, or **deletePersistentStorageFile**, call **node_status** on the **same** target (\`nodeId\` / \`multiaddress\`).

Ocean-node only adds **\`persistentStorage\`** to the status JSON when **\`config.persistentStorage\`** is enabled: the handler sets \`nodeStatus.persistentStorage\` to an object and may attach **\`accessLists\`** from config. If **\`persistentStorage\`** is **missing** from the status response, persistent storage is **not** available on that node—do not call the tools above for that peer.

**Bucket ownership is scoped to the consumer of the \`authToken\` used.** Reuse the **same** \`authToken\` for create/upload/list/read/delete and for the compute job that consumes the bucket — a different token means a different consumer and access errors. Inside a C2D container, \`nodePersistentStorage\` inputs mount at \`/data/persistentStorage/<bucketId>/<fileName>\` (not \`/data/inputs/\`).`

export const nodeTargetSchema = {
  nodeId: z
    .string()
    .optional()
    .describe(
      'Libp2p PeerId string for the target ocean-node. Best to use with multiaddress if you have them already.'
    ),
  multiaddress: z
    .array(z.string())
    .optional()
    .describe(
      'Dial addresses for the node, e.g. ["/ip4/127.0.0.1/tcp/9001"]. Parsed with @multiformats/multiaddr.'
    ),
  timeout: z
    .number()
    .optional()
    .describe(
      'Max wait in **seconds** for the P2P round-trip (converted to AbortSignal.timeout). Default: 10.'
    )
}

/** find_provider / DHT search — same timeout semantics as node target tools. */
export const findProviderInputSchema = {
  content: z
    .string()
    .describe(
      'Exact UTF-8 key for DHT lookup (SHA-256 → CID) — e.g. a DID or other advertised string. For compute (C2D) capacity discovery use the dedicated **find_compute_providers** tool, and for persistent-storage discovery use **find_storage_providers** (both are typed searches with verification), instead of hand-building a key here.'
    ),
  timeout: nodeTargetSchema.timeout
}

export const completeSignatureSchema = z.object({
  consumerAddress: z
    .string()
    .describe(
      'Ethereum address of the consumer; must match the key used to produce signature.'
    ),
  nonce: z
    .string()
    .describe(
      'Decimal nonce string: **String((getNonce result) + 1)**. Must match the nonce used inside the signed message.'
    ),
  signature: z
    .string()
    .describe(
      '0x-hex EIP-191 signature from signMessage(keccak256(utf8(message))) workflow described in the tool description.'
    )
})

/** Optional fields; callers must pass exactly one to resolveAuth() for secured tools. */
export const p2pAuthFieldSchemas = {
  authToken: z
    .string()
    .optional()
    .describe('JWT from user or dashboard; use alone or with completeSignature omitted.'),
  completeSignature: completeSignatureSchema
    .optional()
    .describe('Pre-built signature object; omit authToken when using this.')
}

// Paid-storage pack selection, shared by initialize/pay and the paid create.
export const packSelectionFieldSchemas = {
  chainId: z.number().int().positive().describe('Payment chain id.'),
  feeToken: z.string().describe('Payment token address (the pack group’s feeToken).'),
  packId: z
    .string()
    .describe('Id of the pack to quote/buy (see listPersistentStoragePacks).'),
  subsidyProviders: z
    .array(z.string())
    .optional()
    .describe(
      'Optional subsidy-provider addresses that may (partly) sponsor the escrow lock.'
    )
}

// User-mounted persistent-storage buckets (ocean-node #1679), shared by computeStart /
// freeComputeStart / serviceStart. Each is bind-mounted at /data/persistentStorage/<bucketId>/.
export const bucketMountsFieldSchema = {
  buckets: z
    .array(
      z.object({
        bucketId: z.string().describe('Id of a persistent-storage bucket to mount.'),
        mode: z
          .enum(['ro', 'rw'])
          .optional()
          .describe(
            "Mount mode; 'ro' (default) or 'rw' (needs write access + node support)."
          )
      })
    )
    .optional()
    .describe(
      'Persistent-storage buckets to mount into the container at /data/persistentStorage/<bucketId>/.'
    )
}

// Escrow-gate controls for the paid bucket tools (parity with compute/service).
export const escrowGateFieldSchemas = {
  skipEscrowPreflight: z
    .boolean()
    .optional()
    .describe(
      'Skip the read-only escrow preflight gate and let the node enforce payment.'
    )
}

export function parseNodeTarget(
  nodeId: string | undefined,
  multiaddress: string[] | undefined
): NodeP2PInput {
  const multiaddressList = multiaddress?.map((addr) => multiaddr(addr))
  return {
    nodeId: nodeId ?? null,
    ...(multiaddressList?.length ? { multiaddress: multiaddressList } : {})
  }
}

export function timeoutMs(timeoutSeconds: number | undefined): number {
  return (timeoutSeconds ?? 10) * 1000
}

export function resolveAuth(
  authToken: string | undefined,
  completeSignature: CompleteSignature | undefined,
  // Optional scoped-token pre-flight context: the target node peerId and the PROTOCOL_COMMANDS
  // value this tool issues. When given and an authToken is used, a v2 token whose signed claims
  // already rule out this command/node is rejected here — before a pointless network round-trip —
  // with a clear reason. Omit either field to skip that gate (the node still enforces it).
  preflight?: { nodePeerId?: string | null; command?: string }
): SignerOrAuthTokenOrSignature {
  const hasToken = authToken !== undefined && authToken.length > 0
  const hasSig = completeSignature !== undefined
  if (hasToken && hasSig) {
    throw new Error('Provide either authToken or completeSignature, not both')
  }
  if (!hasToken && !hasSig) {
    throw new Error('Provide exactly one of authToken or completeSignature')
  }
  if (hasToken) {
    if (preflight) {
      const reason = checkAuthTokenUsable(authToken, {
        nodePeerId: preflight.nodePeerId ?? undefined,
        command: preflight.command
      })
      if (reason) {
        throw new Error(
          `This auth token will not work for this call: ${reason}. ` +
            '(Checked locally from the token claims; the node makes the final decision.)'
        )
      }
    }
    return authToken
  }
  return completeSignature as CompleteSignature
}
