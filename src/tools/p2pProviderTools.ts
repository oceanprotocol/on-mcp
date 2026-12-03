import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod/v4'
import { DDO, ProviderInstance, PROTOCOL_COMMANDS } from '@oceanprotocol/lib'
import { Wallet } from 'ethers'
import { NodeClient } from '../clients/nodeClient.js'
import type { EvmProviderRegistry } from '../evm/evmProviderRegistry.js'
import { stringifyError, textContent, toCompactJson } from '../utils/format.js'
import { decodeAuthTokenAddress } from '../utils/auth.js'
import { commandResultPayload, toJsonFriendly } from './evmToolUtils.js'
import {
  DEFAULT_PARALLEL_JOBS,
  runEscrowPreflight,
  type PaymentInfo
} from './escrowPreflight.js'
import {
  EPHEMERAL_CONSUMER_KEY_DISCLAIMER,
  findProviderInputSchema,
  P2P_COMPUTE_PAYMENT_POINTER,
  P2P_COMPUTE_POLLING_POINTER,
  P2P_RECOMMENDED_NODES_GUIDE,
  STORAGE_OBJECT_SHAPE_POINTER,
  nodeTargetSchema,
  parseNodeTarget,
  P2P_ADMIN_CONFIG_WARNING,
  P2P_AUTH_SIGNING_POINTER,
  P2P_PERSISTENT_STORAGE_POINTER,
  p2pAuthFieldSchemas,
  resolveAuth,
  timeoutMs
} from './p2pSchemas.js'

type Params = {
  server: McpServer
  nodeClient: NodeClient
  /** Optional: when provided, computeStart runs an on-chain escrow preflight gate before starting. */
  evmRegistry?: EvmProviderRegistry
}

/** Default byte cap for getComputeResult so an uncapped base64 blob can't flood the context. */
const DEFAULT_COMPUTE_RESULT_MAX_BYTES = 1024 * 1024

/**
 * On-chain escrow gate for paid computeStart. Resolves the payer from the auth token / signature
 * (no private key here), derives the job's `payment` via initializeCompute, and runs the shared
 * preflight. Returns an `isError` payload to block when the job cannot be paid for; returns
 * `undefined` to proceed. Best-effort: if the gate cannot run (no evmRegistry, RPC/init failure,
 * unresolved payer) it lets the node enforce payment instead of false-blocking.
 */
async function escrowPreflightGate(
  nodeClient: NodeClient,
  evmRegistry: EvmProviderRegistry | undefined,
  args: any
): Promise<{ content: { type: 'text'; text: string }[]; isError: true } | undefined> {
  if (!evmRegistry || args.skipEscrowPreflight === true) return undefined

  let payer: string | undefined
  try {
    if (args.authToken) payer = decodeAuthTokenAddress(args.authToken)
    else if (args.completeSignature?.consumerAddress)
      payer = args.completeSignature.consumerAddress
  } catch {
    payer = undefined
  }
  if (!payer) return undefined

  try {
    const node = parseNodeTarget(args.nodeId, args.multiaddress)
    const init = await nodeClient.initializeCompute<{ payment?: PaymentInfo }>(
      node,
      timeoutMs(args.timeout),
      {
        assets: args.datasets as never,
        algorithm: args.algorithm as never,
        computeEnv: args.computeEnv,
        token: args.token,
        validUntil: args.maxJobDuration,
        consumerAddress: payer,
        resources: args.resources as never,
        chainId: args.chainId,
        policyServer: args.policyServer,
        queueMaxWaitTime: args.queueMaxWaitTime,
        dockerRegistryAuthData: args.dockerRegistryAuth as never,
        output: args.output as never
      }
    )
    const payment = init?.payment
    if (!payment || !payment.escrowAddress) return undefined

    const preflight = await runEscrowPreflight({
      evmRegistry,
      payer,
      payment,
      maxJobDuration: args.maxJobDuration,
      parallelJobs: args.parallelJobs ?? DEFAULT_PARALLEL_JOBS,
      // Forward the same tri-state selection sent to the node: a sponsored lock relaxes the
      // payer-funded gate (a fully-sponsored user can start with zero deposit).
      subsidyProviders: args.subsidyProviders,
      caller: 'compute_gate'
    })
    // Proceed when the only blocker is payer funding that a selected subsidy provider may cover
    // (payerFundingUncertain) — the node/contract settles the payer portion authoritatively.
    if (!preflight.canStartThisJob && !preflight.payerFundingUncertain) {
      return {
        ...textContent(
          toCompactJson({
            command: 'computeStart',
            error: 'escrow_preflight_failed',
            message:
              'Escrow is not funded/authorized for this job. Resolve it (dashboard Manage escrow, ' +
              'or escrow_preflight with a privateKey for auto-fix) then retry. ' +
              'Pass skipEscrowPreflight=true to bypass this gate.',
            preflight: toJsonFriendly(preflight)
          })
        ),
        isError: true as const
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

// ── Auth-token lifetime bounds (ocean.js v11 scoped tokens) ────────────────────────────────────
/** Default token lifetime when the caller gives no `ttlSeconds`. */
const DEFAULT_TOKEN_TTL_SECONDS = 86_400 // 24h
/** Client-side hard ceiling, used when the node advertises no `maxTokenLifetime`. */
const MAX_TOKEN_TTL_SECONDS = 7 * 86_400 // 7d
/** Shaved off the node cap so an at-cap token isn't rejected by a node whose clock runs ahead. */
const CLOCK_SKEW_MARGIN_SECONDS = 60

/**
 * Turn a mint error into an agent-safe message. Two jobs:
 *  1. Never surface the lib's "Pass { allowUnverifiedIssuer: true } to override (insecure)" hint —
 *     echoing it to an autonomous agent coaches it into disabling the OJ-03 node-identity check.
 *  2. On the private-key path, never echo text that could embed the pasted key: map the few
 *     key-free, actionable lib errors to fixed strings and fall back to a generic message.
 */
function sanitizeMintError(
  error: unknown,
  opts: { hasPrivateKey: boolean; privateKey?: string }
): string {
  const raw = error instanceof Error ? error.message : `${error}`
  // Node identity could not be verified — state it neutrally, never the insecure override.
  if (/allowUnverifiedIssuer|OJ-03|signedChallenge|issuer identity/i.test(raw)) {
    return (
      'The node did not prove control of its peerId, so its identity could not be verified; ' +
      'not minting a token. The node may be unreachable, spoofed, or too old to support ' +
      'identity verification.'
    )
  }
  // Key-free, actionable lib errors are safe to relay even on the private-key path.
  // Distinguish an already-past expiry from an over-cap one: a smaller TTL only fixes the latter,
  // and would make the former (clock skew / too-small TTL) worse, so keep the advice apart.
  if (/validUntil must be in the future/i.test(raw)) {
    return 'The computed token expiry was not in the future (system clock skew or too-small ttlSeconds) — check the clock and retry with a larger ttlSeconds.'
  }
  if (/validUntil|maxTokenLifetime/i.test(raw)) {
    return "Requested token lifetime exceeds the node's maximum — retry with a smaller ttlSeconds."
  }
  if (/scope/i.test(raw)) {
    return 'Invalid token scope — pass only known, scopable protocol commands, or omit scope.'
  }
  if (opts.hasPrivateKey) {
    // Anything else on the key path: redact. Final guard against the key appearing verbatim.
    return 'Failed to mint auth token from the provided private key (node unreachable or rejected the request)'
  }
  return raw
}

export function registerP2pProviderTools({
  server,
  nodeClient,
  evmRegistry
}: Params): void {
  server.registerTool(
    'mcp_server_peers',
    {
      title: 'Get all peers for MCP Server',
      description: 'Gets all peers connected to this MCP Server (libp2p peer store).'
    },
    async () => {
      try {
        const result = await ProviderInstance.getLibp2pNode().peerStore.all()
        return commandResultPayload('mcp_server_peers', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'node_status',
    {
      title: 'Get node status',
      description: `Gets ocean-node status via the P2P **status** command. Use **nodeId** and/or **multiaddress** to target the peer. The payload may include **persistentStorage** (object, optionally with **accessLists**) only when the node has persistent storage configured—agents must use this to decide if persistent storage bucket/file tools are allowed for that node.

${P2P_RECOMMENDED_NODES_GUIDE}`,
      inputSchema: { ...nodeTargetSchema }
    },
    async ({ nodeId, multiaddress, timeout }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.status(node, timeoutMs(timeout))
        return commandResultPayload('node_status', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'find_compute_providers',
    {
      title: 'Find compute (C2D) providers by resources',
      description: `Typed compute-provider discovery over the DHT (\`ProviderInstance.findComputeProviders\`). Pass ordinary resource values — no hand-built search string, no bucket math.

Provide **free** (true = free tier, false = paid) and one or more **resources** (e.g. \`[{ "resource": "cpu", "value": 4 }, { "resource": "ram", "value": 8 }]\`). Multiple resources are **AND-intersected** in a single call. Optional **models** (e.g. \`{ "gpu": "A100" }\`) is applied only when verifying a candidate's real environments.

**How it works:** each dimension is a DHT lookup against power-of-two buckets (rounded down, so a match is a prefilter); every surviving candidate is then **verified** against its real compute environments before being returned. So \`providers[].environments\` are real.

**Result:** \`{ providers: [{ node, environments }], dimensions: [{ resource, value, bucket, providerIds, partial?, error? }] }\`. "Nothing found" is a normal result (never an error) — inspect \`dimensions\` to see exactly which requested resource came up empty.

**Requires the fleet to run ocean-node ≥ 4.1.0** (older nodes don't advertise the resource buckets, so they won't be found). Resource names are open strings — \`cpu\`, \`gpu\`, \`ram\`, \`disk\`, or anything a compute engine reports.`,
      inputSchema: {
        free: z
          .boolean()
          .describe('true = free-tier compute environments; false = paid-tier.'),
        resources: z
          .array(
            z.object({
              resource: z
                .string()
                .describe('Resource name, e.g. "cpu", "gpu", "ram", "disk".'),
              value: z.number().describe('Requested amount (cores, or GB for ram/disk).')
            })
          )
          .min(1)
          .describe('One entry per dimension; all are AND-intersected.'),
        models: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'Optional per-resource qualifier applied at verification, e.g. { "gpu": "A100" }.'
          ),
        timeout: nodeTargetSchema.timeout
      }
    },
    async (args) => {
      try {
        const result = await nodeClient.findComputeProviders(
          { free: args.free, resources: args.resources, models: args.models },
          timeoutMs(args.timeout)
        )
        return commandResultPayload('find_compute_providers', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'find_provider',
    {
      title: 'Find provider for specific string',
      description:
        'DHT lookup: hashes content (SHA-256) and returns peers that provided that exact string (e.g. a DID). Results are `{ id, multiaddrs, partial?, error? }` per peer — `partial` marks a walk that ended early. For compute (C2D) capacity discovery use **find_compute_providers** (typed resource search with verification) instead of hand-building a key here.',
      inputSchema: { ...findProviderInputSchema }
    },
    async ({ content, timeout }) => {
      try {
        const result = await nodeClient.findProviderForString(content, timeoutMs(timeout))
        return commandResultPayload('find_provider', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'getComputeEnvironments',
    {
      title: 'Get compute environments for a specific node',
      description: `Calls P2pProvider.getComputeEnvironments — lists compute environments exposed by the target node (no auth).

${P2P_RECOMMENDED_NODES_GUIDE}`,
      inputSchema: { ...nodeTargetSchema }
    },
    async ({ nodeId, multiaddress, timeout }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.getComputeEnvironments(node, timeoutMs(timeout))
        return commandResultPayload('getComputeEnvironments', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'get_node_metrics',
    {
      title: 'Get node resource metrics (live)',
      description: `Live per-node resource snapshot (\`getNodeMetrics\`): CPU, memory, storage, GPU and per-environment usage collected at \`collectedAt\`. No auth.

**Returns:** a \`NodeMetricsSnapshot\`, or \`null\` if the target node does not expose this feature (older ocean-node).

${P2P_RECOMMENDED_NODES_GUIDE}`,
      inputSchema: { ...nodeTargetSchema }
    },
    async ({ nodeId, multiaddress, timeout }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.getNodeMetrics(node, timeoutMs(timeout))
        return commandResultPayload('get_node_metrics', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'get_node_metrics_history',
    {
      title: 'Get node resource metrics (hourly history)',
      description: `Hourly-averaged node resource metrics over a time window (\`getNodeMetricsHistory\`). No auth.

**Returns:** a \`NodeMetricsHistoryResult\` with an \`buckets\` array, or \`null\` if the target node does not expose this feature (older ocean-node).`,
      inputSchema: {
        ...nodeTargetSchema,
        startTime: z
          .number()
          .optional()
          .describe('Window start (unix seconds). Omit for the node default.'),
        stopTime: z
          .number()
          .optional()
          .describe('Window end (unix seconds). Omit for the node default.')
      }
    },
    async ({ nodeId, multiaddress, timeout, startTime, stopTime }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.getNodeMetricsHistory(
          node,
          startTime,
          stopTime,
          timeoutMs(timeout)
        )
        return commandResultPayload('get_node_metrics_history', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'resolveDdo',
    {
      title: 'P2P resolve DDO (getDDO)',
      description: `Fetches a DDO by DID from a target ocean-node over libp2p (\`P2pProvider.resolveDdo\`). No consumer signature.

**Returns:** Raw node response for \`getDDO\` (typically the DDO JSON object or node-specific envelope).`,
      inputSchema: {
        ...nodeTargetSchema,
        did: z.string().describe('Asset DID to resolve (e.g. did:op:...).')
      }
    },
    async ({ nodeId, multiaddress, timeout, did }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.resolveDdo(node, did, timeoutMs(timeout))
        return commandResultPayload('resolveDdo', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'validateDdo',
    {
      title: 'P2P validate DDO',
      description: `Runs \`validateDDO\` on the node with a full DDO payload. Requires auth.

${P2P_AUTH_SIGNING_POINTER}

**protocolCommand for signing:** \`validateDDO\` (PROTOCOL_COMMANDS.VALIDATE_DDO).

**Returns:** Validation metadata (\`valid\`, \`hash\`, \`proof\` with validator fields) or null if the node reports an error.`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        ddo: z
          .record(z.string(), z.unknown())
          .describe(
            'Complete DDO object as JSON (same shape as on-chain / Aquarius DDO).'
          )
      }
    },
    async ({ nodeId, multiaddress, timeout, authToken, completeSignature, ddo }) => {
      try {
        const auth = resolveAuth(authToken, completeSignature, {
          nodePeerId: nodeId,
          command: PROTOCOL_COMMANDS.VALIDATE_DDO
        })
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.validateDdo(
          node,
          ddo as unknown as DDO,
          auth,
          timeoutMs(timeout)
        )
        return commandResultPayload('validateDdo', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'getNodeJobs',
    {
      title: 'P2P list node compute jobs',
      description: `Calls \`jobs\` on the node (\`P2pProvider.getNodeJobs\`). No auth.

**Inputs:** optional \`fromTimestamp\` filters jobs (Unix ms) when supported by the node.

**Returns:** Array of \`NodeComputeJob\` objects (jobId, status, environment, payment, etc.) or empty array on failure paths inside the library.`,
      inputSchema: {
        ...nodeTargetSchema,
        fromTimestamp: z
          .number()
          .optional()
          .describe('Optional Unix timestamp (ms) — only jobs after this time.')
      }
    },
    async ({ nodeId, multiaddress, timeout, fromTimestamp }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.getNodeJobs(
          node,
          timeoutMs(timeout),
          fromTimestamp
        )
        return commandResultPayload('getNodeJobs', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'getNonce',
    {
      title: 'P2P get consumer nonce',
      description: `Returns the node’s current nonce for an address (\`P2pProvider.getNonce\`). **No auth.** Use this before building a \`completeSignature\`: the value you sign with must use **nonce = String(returnedNonce + 1)** (see auth guide).

**Returns:** Integer nonce (number).`,
      inputSchema: {
        ...nodeTargetSchema,
        consumerAddress: z
          .string()
          .describe('Ethereum address (0x...) for which the node tracks nonces.')
      }
    },
    async ({ nodeId, multiaddress, timeout, consumerAddress }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.getNonce(
          node,
          consumerAddress,
          timeoutMs(timeout)
        )
        return commandResultPayload('getNonce', { nonce: result })
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'getFileInfo',
    {
      title: 'P2P get file info',
      description: `Resolves file metadata via \`fileInfo\` (\`P2pProvider.getFileInfo\`). No consumer signature.

${STORAGE_OBJECT_SHAPE_POINTER}

**Returns:** Array of \`FileInfo\` entries (length 1 for a single object).`,
      inputSchema: {
        ...nodeTargetSchema,
        file: z
          .record(z.string(), z.unknown())
          .describe(
            'StorageObject JSON, e.g. { type: "url", url, method, headers } or { type: "ipfs", hash }.'
          ),
        withChecksum: z
          .boolean()
          .optional()
          .describe('Request checksum in file info when true. Default: false.')
      }
    },
    async ({ nodeId, multiaddress, timeout, file, withChecksum }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.getFileInfo(
          file as never,
          node,
          withChecksum ?? false,
          timeoutMs(timeout)
        )
        return commandResultPayload('getFileInfo', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  const computeAssetList = z.array(z.record(z.string(), z.unknown())).describe(
    `ComputeAsset[]. Two valid dataset shapes — pick ONE per entry:

1. **DID-based asset** — \`{ documentId, serviceId, transferTxId?, userdata? }\`. The node resolves \`documentId\` on-chain; required for published datasets. Triggers full DDO + order validation.
2. **fileObject-only** (URL fileObject, nodePersistentStorage, IPFS, etc.) — \`{ fileObject: {...}, userdata? }\` with **NO \`documentId\` and NO \`serviceId\`**. The ocean-node free/paid compute handler skips DDO resolution when \`documentId\` is absent (\`if (!('documentId' in elem)) continue\`), so this is the correct shape for bring-your-own files.

Example — persistent-storage dataset (use the \`bucketId\`/\`fileName\` from \`listPersistentStorageFiles\` directly; **no need to call \`getPersistentStorageFileObject\`**):
\`\`\`json
{ "fileObject": { "type": "nodePersistentStorage", "bucketId": "<id>", "fileName": "<name>" } }
\`\`\`

${STORAGE_OBJECT_SHAPE_POINTER}`
  )

  const computeAlgorithmSchema = z
    .record(z.string(), z.unknown())
    .describe(
      'ComputeAlgorithm. Recommended no-build path: `meta.rawcode` (inline source) + `meta.container = { image: "oceanprotocol/c2d_examples", tag: <one of py-lite|py-panda|py-sql|py-general|js-general>, entrypoint: "python $ALGO" }`. **Tag is a CLOSED LIST — never `latest`, never `python-branin`, never any other tag or image; pick the closest curated tag from that list.** **Omit `checksum`** (a stale digest only causes pull failures). Or reference a published algorithm via documentId/serviceId/transferTxId. See `ocean://docs/c2d-algorithm-authoring` for the package list per tag and the filesystem contract.'
    )

  const computeResourcesSchema = z
    .array(z.record(z.string(), z.unknown()))
    .describe('ComputeResourceRequest[]: { id, amount } per requested resource.')

  server.registerTool(
    'initializeCompute',
    {
      title: 'P2P initialize compute',
      description: `Pricing/validation for compute (\`initializeCompute\`). No auth required. **Always call before \`computeStart\` to learn the real cost.**

${P2P_COMPUTE_PAYMENT_POINTER}

**Returns:** \`{ algorithm?, datasets?, payment: { escrowAddress, payee, chainId, token, amount, minLockSeconds } }\`. \`amount\` is raw token units; \`minLockSeconds\` is the escrow-lock requirement (not job duration).`,
      inputSchema: {
        ...nodeTargetSchema,
        assets: computeAssetList,
        algorithm: computeAlgorithmSchema,
        computeEnv: z
          .string()
          .describe('Compute environment id from getComputeEnvironments.'),
        token: z.string().describe('Fee token address (0x) for payment on chainId.'),
        validUntil: z
          .number()
          .describe(
            'Container run time in seconds (= computeStart `maxJobDuration`). NOT the escrow lock — see Duration vs escrow lock in the description.'
          ),
        consumerAddress: z.string(),
        resources: computeResourcesSchema,
        chainId: z.number(),
        policyServer: z.record(z.string(), z.unknown()).optional(),
        queueMaxWaitTime: z.number().optional(),
        dockerRegistryAuthData: z.record(z.string(), z.unknown()).optional(),
        output: z.record(z.string(), z.unknown()).optional()
      }
    },
    async (args) => {
      try {
        const {
          nodeId,
          multiaddress,
          timeout,
          assets,
          algorithm,
          computeEnv,
          token,
          validUntil,
          consumerAddress,
          resources,
          chainId,
          policyServer,
          queueMaxWaitTime,
          dockerRegistryAuthData,
          output
        } = args
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.initializeCompute(node, timeoutMs(timeout), {
          assets: assets as never,
          algorithm: algorithm as never,
          computeEnv,
          token,
          validUntil,
          consumerAddress,
          resources: resources as never,
          chainId,
          policyServer,
          queueMaxWaitTime,
          dockerRegistryAuthData: dockerRegistryAuthData as never,
          output: output as never
        })
        return commandResultPayload('initializeCompute', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'computeStart',
    {
      title: 'P2P start paid compute',
      description: `Starts a paid compute job (\`startCompute\`). Requires auth.

**Paid jobs need on-chain escrow deposit + authorization.** This tool runs an escrow **preflight gate**: it resolves your consumer address (from \`authToken\` / \`completeSignature\`), checks funds + the node authorization, and **refuses to start** if escrow can't back the job (bypass with \`skipEscrowPreflight: true\`). To provision ahead of time, call **escrow_preflight** (with a \`privateKey\` it deposits + authorizes for you). Two distinct redirects when something is missing:
- **No auth token?** Mint one at **https://dashboard.oncompute.ai/nodes/tokens** (needs the target node peerID), then pass it as \`authToken\`.
- **Escrow not funded/authorized?** Open **https://dashboard.oncompute.ai/profile/escrow** (Manage escrow) and deposit / authorize for the node's payee address, then retry.

${P2P_COMPUTE_PAYMENT_POINTER}

${P2P_COMPUTE_POLLING_POINTER}

${P2P_AUTH_SIGNING_POINTER}

**protocolCommand:** \`startCompute\`. **Returns:** \`ComputeJob\` or array.`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        computeEnv: z.string(),
        datasets: computeAssetList,
        algorithm: computeAlgorithmSchema,
        maxJobDuration: z
          .number()
          .describe(
            'Container run time in seconds (= initializeCompute `validUntil`). NOT the escrow lock — see Duration vs escrow lock in the description.'
          ),
        token: z.string().describe('Fee token contract address.'),
        resources: computeResourcesSchema,
        chainId: z.number(),
        metadata: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional(),
        additionalViewers: z.array(z.string()).optional(),
        output: z.record(z.string(), z.unknown()).optional(),
        policyServer: z.record(z.string(), z.unknown()).optional(),
        queueMaxWaitTime: z.number().optional(),
        dockerRegistryAuth: z.record(z.string(), z.unknown()).optional(),
        subsidyProviders: z
          .array(z.string())
          .optional()
          .describe(
            'Consumer-selected subsidy provider contract addresses (Escrow v2 / ocean-node #1485). ' +
              'Tri-state: omit = use the node default, [] = no subsidy, populated = only these ' +
              '(subject to the node policy). Get the list from subsidy_recommend (pass a scenario `selected` ' +
              'verbatim — it applies the node image gate and quotes each provider).'
          ),
        parallelJobs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `Escrow preflight: concurrent jobs to provision authorization for (default ${DEFAULT_PARALLEL_JOBS}).`
          ),
        skipEscrowPreflight: z
          .boolean()
          .optional()
          .describe(
            'Skip the on-chain escrow funds/authorization gate (use when already provisioned). Default false.'
          )
      }
    },
    async (args) => {
      try {
        const auth = resolveAuth(args.authToken, args.completeSignature, {
          nodePeerId: args.nodeId,
          command: PROTOCOL_COMMANDS.COMPUTE_START
        })
        const node = parseNodeTarget(args.nodeId, args.multiaddress)

        const gate = await escrowPreflightGate(nodeClient, evmRegistry, args)
        if (gate) return gate

        const result = await nodeClient.computeStart(
          node,
          auth,
          timeoutMs(args.timeout),
          {
            computeEnv: args.computeEnv,
            datasets: args.datasets as never,
            algorithm: args.algorithm as never,
            maxJobDuration: args.maxJobDuration,
            token: args.token,
            resources: args.resources as never,
            chainId: args.chainId,
            metadata: args.metadata,
            additionalViewers: args.additionalViewers,
            output: args.output as never,
            policyServer: args.policyServer,
            queueMaxWaitTime: args.queueMaxWaitTime,
            dockerRegistryAuth: args.dockerRegistryAuth as never,
            subsidyProviders: args.subsidyProviders
          }
        )
        return commandResultPayload('computeStart', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'freeComputeStart',
    {
      title: 'P2P start free compute',
      description: `Starts a free compute job (\`freeStartCompute\`). Requires auth.

**Need auth?** Pass an existing JWT as \`authToken\`, or call \`create_auth_token\` first (ephemeral or own key) and pass the returned JWT. Ephemeral works on open free envs; check \`env.free.access\` from getComputeEnvironments — if \`addresses\` or \`accessLists\` is non-empty, the consumer must be allowed.

${P2P_COMPUTE_POLLING_POINTER}

${P2P_AUTH_SIGNING_POINTER}

**protocolCommand:** \`freeStartCompute\`.

**Returns:** \`ComputeJob\` or array.`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        computeEnv: z.string(),
        datasets: computeAssetList,
        algorithm: computeAlgorithmSchema,
        resources: computeResourcesSchema.optional(),
        metadata: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional(),
        additionalViewers: z.array(z.string()).optional(),
        output: z.record(z.string(), z.unknown()).optional(),
        policyServer: z.record(z.string(), z.unknown()).optional(),
        queueMaxWaitTime: z.number().optional(),
        dockerRegistryAuth: z.record(z.string(), z.unknown()).optional()
      }
    },
    async (args) => {
      try {
        const auth = resolveAuth(args.authToken, args.completeSignature, {
          nodePeerId: args.nodeId,
          command: PROTOCOL_COMMANDS.FREE_COMPUTE_START
        })
        const node = parseNodeTarget(args.nodeId, args.multiaddress)
        const result = await nodeClient.freeComputeStart(
          node,
          auth,
          timeoutMs(args.timeout),
          {
            computeEnv: args.computeEnv,
            datasets: args.datasets as never,
            algorithm: args.algorithm as never,
            resources: args.resources as never,
            metadata: args.metadata,
            additionalViewers: args.additionalViewers,
            output: args.output as never,
            policyServer: args.policyServer,
            queueMaxWaitTime: args.queueMaxWaitTime,
            dockerRegistryAuth: args.dockerRegistryAuth as never
          }
        )
        return commandResultPayload('freeComputeStart', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'computeStop',
    {
      title: 'P2P stop compute job',
      description: `Stops a running job (\`stopCompute\`). Requires auth.

${P2P_AUTH_SIGNING_POINTER}

**protocolCommand:** \`stopCompute\`.

**Returns:** Updated \`ComputeJob\` (or array).`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        jobId: z
          .string()
          .describe('Job id returned from computeStart / freeComputeStart.'),
        agreementId: z
          .string()
          .optional()
          .describe('Optional agreement id if the node expects it.')
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      authToken,
      completeSignature,
      jobId,
      agreementId
    }) => {
      try {
        const auth = resolveAuth(authToken, completeSignature, {
          nodePeerId: nodeId,
          command: PROTOCOL_COMMANDS.COMPUTE_STOP
        })
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.computeStop(
          jobId,
          node,
          auth,
          timeoutMs(timeout),
          agreementId
        )
        return commandResultPayload('computeStop', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'computeStatus',
    {
      title: 'P2P compute status',
      description: `Queries job status (\`getComputeStatus\`). Requires auth.

${P2P_COMPUTE_POLLING_POINTER}

${P2P_AUTH_SIGNING_POINTER}

**Returns:** \`ComputeJob\` or list of jobs.`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        jobId: z.string().optional().describe('Filter to a single job when set.'),
        agreementId: z.string().optional()
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      authToken,
      completeSignature,
      jobId,
      agreementId
    }) => {
      try {
        const auth = resolveAuth(authToken, completeSignature, {
          nodePeerId: nodeId,
          command: PROTOCOL_COMMANDS.COMPUTE_GET_STATUS
        })
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.computeStatus(
          node,
          auth,
          timeoutMs(timeout),
          jobId,
          agreementId
        )
        return commandResultPayload('computeStatus', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'getComputeResult',
    {
      title: 'P2P get compute result (binary)',
      description: `Streams a compute result file and returns it as base64 (\`getComputeResult\`). Requires auth.

${P2P_AUTH_SIGNING_POINTER}

**protocolCommand:** \`getComputeResult\`.

**Parameters:** \`index\` is the result index from the job’s \`results\` array; \`offset\` resumes a partial download (bytes); \`maxBytes\` caps how much is collected into base64 (default ${DEFAULT_COMPUTE_RESULT_MAX_BYTES}) so a large blob can't flood context.

**Returns:** \`{ dataBase64, byteLength, truncated, offset, nextOffset? }\`. When \`truncated\` is true, re-call with \`offset = nextOffset\` to fetch the next chunk. To reassemble a paged result, **base64-decode each page's \`dataBase64\` to bytes and concatenate the decoded bytes in \`offset\` order** — do NOT concatenate the base64 strings (each page is padded independently to its own byte length, so string concatenation yields corrupt output).`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        jobId: z.string(),
        index: z
          .number()
          .describe('Result index (0-based) matching ComputeResult.index when present.'),
        offset: z
          .number()
          .optional()
          .describe('Byte offset for resumable download. Default: 0.'),
        maxBytes: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `Cap on bytes collected into base64 (default ${DEFAULT_COMPUTE_RESULT_MAX_BYTES}). Collection stops there and reports truncated:true with nextOffset.`
          )
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      authToken,
      completeSignature,
      jobId,
      index,
      offset,
      maxBytes
    }) => {
      try {
        const auth = resolveAuth(authToken, completeSignature, {
          nodePeerId: nodeId,
          command: PROTOCOL_COMMANDS.COMPUTE_GET_RESULT
        })
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.getComputeResultBase64(
          node,
          auth,
          jobId,
          index,
          offset ?? 0,
          timeoutMs(timeout),
          maxBytes ?? DEFAULT_COMPUTE_RESULT_MAX_BYTES
        )
        return commandResultPayload('getComputeResult', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'downloadNodeLogs',
    {
      title: 'P2P download node logs',
      description: `Fetches operator logs from the node (\`getLogs\`). Requires auth.

${P2P_AUTH_SIGNING_POINTER}

**protocolCommand:** \`getLogs\`.

**Returns:** \`NodeLogEntry[]\` (timestamp, level, moduleName, message, optional meta).`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        startTime: z
          .string()
          .describe('ISO or node-accepted time string for range start.'),
        endTime: z.string().describe('ISO or node-accepted time string for range end.'),
        maxLogs: z.number().optional(),
        moduleName: z.string().optional(),
        level: z.string().optional(),
        page: z.number().optional()
      }
    },
    async (args) => {
      try {
        const auth = resolveAuth(args.authToken, args.completeSignature, {
          nodePeerId: args.nodeId,
          command: PROTOCOL_COMMANDS.GET_LOGS
        })
        const node = parseNodeTarget(args.nodeId, args.multiaddress)
        const result = await nodeClient.downloadNodeLogs(
          node,
          auth,
          timeoutMs(args.timeout),
          {
            startTime: args.startTime,
            endTime: args.endTime,
            maxLogs: args.maxLogs,
            moduleName: args.moduleName,
            level: args.level,
            page: args.page
          }
        )
        return commandResultPayload('downloadNodeLogs', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'createPersistentStorageBucket',
    {
      title: 'P2P create persistent storage bucket',
      description: `Creates a bucket (\`persistentStorageCreateBucket\`). Requires auth.

${P2P_PERSISTENT_STORAGE_POINTER}

${P2P_AUTH_SIGNING_POINTER}

**Returns:** \`{ bucketId, owner, accessList }\` (shape per node / ocean.js).`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        accessLists: z
          .array(z.record(z.string(), z.unknown()))
          .optional()
          .describe('Access list entries; forwarded as payload.accessLists.')
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      authToken,
      completeSignature,
      accessLists
    }) => {
      try {
        const auth = resolveAuth(authToken, completeSignature, {
          nodePeerId: nodeId,
          command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_CREATE_BUCKET
        })
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.createPersistentStorageBucket(
          node,
          auth,
          { accessLists: accessLists as never },
          timeoutMs(timeout)
        )
        return commandResultPayload('createPersistentStorageBucket', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'getPersistentStorageBuckets',
    {
      title: 'P2P list persistent storage buckets',
      description: `Lists buckets for an owner (\`persistentStorageGetBuckets\`). Requires auth.

${P2P_PERSISTENT_STORAGE_POINTER}

${P2P_AUTH_SIGNING_POINTER}

**Returns:** \`PersistentStorageBucket[]\`.`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        owner: z.string().describe('Ethereum address of the bucket owner to query.')
      }
    },
    async ({ nodeId, multiaddress, timeout, authToken, completeSignature, owner }) => {
      try {
        const auth = resolveAuth(authToken, completeSignature, {
          nodePeerId: nodeId,
          command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_BUCKETS
        })
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.getPersistentStorageBuckets(
          node,
          auth,
          owner,
          timeoutMs(timeout)
        )
        return commandResultPayload('getPersistentStorageBuckets', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'listPersistentStorageFiles',
    {
      title: 'P2P list persistent storage files',
      description: `Lists files in a bucket (\`persistentStorageListFiles\`). Requires auth.

${P2P_PERSISTENT_STORAGE_POINTER}

${P2P_AUTH_SIGNING_POINTER}

**Returns:** \`PersistentStorageFileEntry[]\` (bucketId, name, size, lastModified).`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        bucketId: z.string()
      }
    },
    async ({ nodeId, multiaddress, timeout, authToken, completeSignature, bucketId }) => {
      try {
        const auth = resolveAuth(authToken, completeSignature, {
          nodePeerId: nodeId,
          command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_LIST_FILES
        })
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.listPersistentStorageFiles(
          node,
          auth,
          bucketId,
          timeoutMs(timeout)
        )
        return commandResultPayload('listPersistentStorageFiles', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'getPersistentStorageFileObject',
    {
      title: 'P2P get persistent storage file object',
      description: `Returns the node's \`PersistentStorageObject\` descriptor for a bucket file (\`persistentStorageGetFileObject\`). Requires auth.

**This is the intended way to obtain the \`fileObject\` for a persistent-storage dataset in a compute job:** call this with the \`bucketId\` + \`fileName\` (from \`listPersistentStorageFiles\` or what \`createPersistentStorageBucket\` + upload returned), then pass the returned descriptor as the dataset's \`fileObject\` in \`computeStart\`/\`freeComputeStart\` — with no \`documentId\`/\`serviceId\` on that dataset entry.

${P2P_PERSISTENT_STORAGE_POINTER}

${P2P_AUTH_SIGNING_POINTER}

**Returns:** \`PersistentStorageObject\` = \`{ type: "nodePersistentStorage", bucketId, fileName, ... }\`.`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        bucketId: z.string(),
        fileName: z.string()
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      authToken,
      completeSignature,
      bucketId,
      fileName
    }) => {
      try {
        const auth = resolveAuth(authToken, completeSignature, {
          nodePeerId: nodeId,
          command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_GET_FILE_OBJECT
        })
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.getPersistentStorageFileObject(
          node,
          auth,
          bucketId,
          fileName,
          timeoutMs(timeout)
        )
        return commandResultPayload('getPersistentStorageFileObject', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'deletePersistentStorageFile',
    {
      title: 'P2P delete persistent storage file',
      description: `Deletes a file from a bucket (\`persistentStorageDeleteFile\`). Requires auth.

${P2P_PERSISTENT_STORAGE_POINTER}

${P2P_AUTH_SIGNING_POINTER}

**Returns:** \`PersistentStorageDeleteFileResponse\` (\`{ success: boolean }\` or node extension).`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        bucketId: z.string(),
        fileName: z.string()
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      authToken,
      completeSignature,
      bucketId,
      fileName
    }) => {
      try {
        const auth = resolveAuth(authToken, completeSignature, {
          nodePeerId: nodeId,
          command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_DELETE_FILE
        })
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.deletePersistentStorageFile(
          node,
          auth,
          bucketId,
          fileName,
          timeoutMs(timeout)
        )
        return commandResultPayload('deletePersistentStorageFile', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'get_download_fees',
    {
      title: 'P2P get download fees (initialize)',
      description: `Runs \`initialize\` / \`${PROTOCOL_COMMANDS.GET_FEES}\` for a dataset service file. **No auth.** Returns provider pricing / validation (\`ProviderInitialize\`) before download.

**Returns:** Node-dependent fee / initialization object.`,
      inputSchema: {
        ...nodeTargetSchema,
        did: z.string().describe('Asset DID (ddoId).'),
        serviceId: z.string(),
        fileIndex: z.number().int().nonnegative(),
        consumerAddress: z.string(),
        userCustomParameters: z.record(z.string(), z.unknown()).optional(),
        computeEnv: z.string().optional(),
        validUntil: z.number().optional()
      }
    },
    async (args) => {
      try {
        const node = parseNodeTarget(args.nodeId, args.multiaddress)
        const result = await nodeClient.getDownloadFees(node, timeoutMs(args.timeout), {
          did: args.did,
          serviceId: args.serviceId,
          fileIndex: args.fileIndex,
          consumerAddress: args.consumerAddress,
          userCustomParameters: args.userCustomParameters,
          computeEnv: args.computeEnv,
          validUntil: args.validUntil
        })
        return commandResultPayload('get_download_fees', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'download_asset_file',
    {
      title: 'P2P download asset file',
      description: `Streams a file over P2P (\`${PROTOCOL_COMMANDS.DOWNLOAD}\` / \`getDownloadUrl\`). Requires auth. Returns **base64** of file bytes plus length (large assets → large JSON).

${P2P_AUTH_SIGNING_POINTER}

**protocolCommand:** \`${PROTOCOL_COMMANDS.DOWNLOAD}\`.`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        did: z.string(),
        serviceId: z.string(),
        fileIndex: z.number().int().nonnegative(),
        transferTxId: z.string(),
        policyServer: z.record(z.string(), z.unknown()).optional(),
        userCustomParameters: z.record(z.string(), z.unknown()).optional()
      }
    },
    async (args) => {
      try {
        const auth = resolveAuth(args.authToken, args.completeSignature, {
          nodePeerId: args.nodeId,
          command: PROTOCOL_COMMANDS.DOWNLOAD
        })
        const node = parseNodeTarget(args.nodeId, args.multiaddress)
        const result = await nodeClient.downloadAssetFileBase64(
          node,
          auth,
          timeoutMs(args.timeout),
          {
            did: args.did,
            serviceId: args.serviceId,
            fileIndex: args.fileIndex,
            transferTxId: args.transferTxId,
            policyServer: args.policyServer,
            userCustomParameters: args.userCustomParameters
          }
        )
        return commandResultPayload('download_asset_file', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'p2p_encrypt',
    {
      title: 'P2P encrypt blob',
      description: `Encrypts data via the node (\`${PROTOCOL_COMMANDS.ENCRYPT}\`). Requires auth.

${P2P_AUTH_SIGNING_POINTER}

**protocolCommand:** \`${PROTOCOL_COMMANDS.ENCRYPT}\`.

**Returns:** Hex string (ocean.js \`bufToHex\` of ciphertext).`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        chainId: z.number().int(),
        blob: z
          .string()
          .describe('UTF-8 payload to encrypt (sent as blob; non-JSON strings OK).'),
        policyServer: z.record(z.string(), z.unknown()).optional()
      }
    },
    async (args) => {
      try {
        const auth = resolveAuth(args.authToken, args.completeSignature, {
          nodePeerId: args.nodeId,
          command: PROTOCOL_COMMANDS.ENCRYPT
        })
        const node = parseNodeTarget(args.nodeId, args.multiaddress)
        const result = await nodeClient.encryptBlob(
          node,
          auth,
          args.chainId,
          args.blob,
          timeoutMs(args.timeout),
          args.policyServer
        )
        return commandResultPayload('p2p_encrypt', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'check_did_files',
    {
      title: 'P2P list files for DID service',
      description: `Lists file entries for a DID + service (\`checkDidFiles\` / \`${PROTOCOL_COMMANDS.FILE_INFO}\`). **No auth.**

**Returns:** \`FileInfo[]\`.`,
      inputSchema: {
        ...nodeTargetSchema,
        did: z.string(),
        serviceId: z.string(),
        withChecksum: z.boolean().optional().describe('Request checksums when true.')
      }
    },
    async (args) => {
      try {
        const node = parseNodeTarget(args.nodeId, args.multiaddress)
        const result = await nodeClient.checkDidFiles(
          node,
          args.did,
          args.serviceId,
          args.withChecksum ?? false,
          timeoutMs(args.timeout)
        )
        return commandResultPayload('check_did_files', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'create_auth_token',
    {
      title: 'P2P create auth token',
      description: `Mints a node JWT via \`${PROTOCOL_COMMANDS.CREATE_AUTH_TOKEN}\`. The token's identity is the **consumer** for later compute calls.

**Mint once per session, reuse the JWT.** Buckets/jobs/results are owned by the consumer address; re-minting (especially \`ephemeral\`) creates a new consumer that can't see prior resources. If the user already has a JWT, skip this tool and pass it as \`authToken\` directly. **Tokens are per-node** — bound to the target peerID. A user who won't share a private key can instead mint a token in the dashboard at **https://dashboard.oncompute.ai/nodes/tokens** (needs the node peerID) and paste it back as \`authToken\`.

**Ask which key to use**, then pass exactly one:
- **ephemeral: true** — server-generated throwaway key; the returned \`privateKey\` is shown so the user can keep or fund it (funded ephemeral = paid jobs).
- **privateKey** — user's existing key (typically already funded). **Pasted keys transit the chat/LLM — testnet only.** Never echoed back.

**Token expiry & scope (ocean.js v11):** every token is a **node-scoped v2 token** with a required expiry. By default it lives for 24h, clamped down to the node's advertised \`maxTokenLifetime\`; pass \`ttlSeconds\` to shorten it. Optionally restrict it to specific protocol commands with \`scope\` (e.g. just \`${PROTOCOL_COMMANDS.COMPUTE_START}\`). Minting runs a node-identity challenge; only a legacy node that predates it needs \`allowUnverifiedIssuer: true\` (insecure — avoid).

**Returns:** \`token\` (pass as \`authToken\` later), \`consumerAddress\`, \`validUntil\` (epoch ms), and \`scope\` when set. For \`ephemeral\`, also \`privateKey\` + disclaimer.`,
      inputSchema: {
        ...nodeTargetSchema,
        ephemeral: z
          .boolean()
          .optional()
          .describe('Generate a throwaway consumer key; returns the privateKey.'),
        privateKey: z
          .string()
          .optional()
          .describe(
            "User's own 0x-hex key. Testnet only — pasted keys transit the chat/LLM. Never echoed back."
          ),
        ttlSeconds: z
          .number()
          .int()
          .positive()
          .max(MAX_TOKEN_TTL_SECONDS)
          .optional()
          .describe(
            `Token lifetime in seconds (default 86400 = 24h, hard ceiling ${MAX_TOKEN_TTL_SECONDS} = 7d). Clamped down to the node maxTokenLifetime.`
          ),
        scope: z
          .array(z.string())
          .min(1)
          .max(32)
          .optional()
          .describe(
            'Restrict the token to these protocol commands (PROTOCOL_COMMANDS values). Omit for any command; an empty array is rejected.'
          ),
        allowUnverifiedIssuer: z
          .boolean()
          .optional()
          .describe(
            'Legacy nodes only: skip the node-identity (OJ-03) check. Insecure — leave unset for v11 nodes.'
          )
      }
    },
    async ({
      nodeId,
      multiaddress,
      timeout,
      ephemeral,
      privateKey,
      ttlSeconds,
      scope,
      allowUnverifiedIssuer
    }) => {
      try {
        const sources = [ephemeral === true, !!privateKey].filter(Boolean).length
        if (sources !== 1) {
          throw new Error('Provide exactly one of: ephemeral or privateKey')
        }
        const node = parseNodeTarget(nodeId, multiaddress)

        // ocean.js v11 requires an explicit validUntil (epoch ms) and rejects — does not clamp — a
        // value over the node's maxTokenLifetime. Read the node's policy and bound the request to
        // it. A policy lookup failure is non-fatal: when the node advertises no cap we fall back to
        // the client-side hard ceiling (MAX_TOKEN_TTL_SECONDS), and generateAuthToken still surfaces
        // the real unreachable/rejected error on the ephemeral path below.
        let maxTokenLifetime: number | undefined
        try {
          const policy = await nodeClient.getNodeAuthTokenPolicy(node, timeoutMs(timeout))
          maxTokenLifetime = policy?.maxTokenLifetime
        } catch {
          maxTokenLifetime = undefined
        }
        // Cap the request to our hard ceiling first (defends the no-policy / lookup-failed path
        // against an unbounded lifetime), then to the node's advertised cap when it has one.
        const requestedTtl = Math.min(
          ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS,
          MAX_TOKEN_TTL_SECONDS
        )
        let effectiveTtl = requestedTtl
        // `!= null && > 0` so an absent cap OR a nonsensical advertised 0 both mean "no node cap".
        if (maxTokenLifetime != null && maxTokenLifetime > 0) {
          // Clamp a hair under the node cap: validUntil is computed here, several round-trips
          // (nonce, OJ-03 challenge, mint) before the node checks it against its OWN clock. A
          // token requested exactly at-cap can be rejected by a node whose clock runs ahead.
          const cappedTtl = Math.max(maxTokenLifetime - CLOCK_SKEW_MARGIN_SECONDS, 1)
          effectiveTtl = Math.min(requestedTtl, cappedTtl)
        }
        const validUntil = Date.now() + effectiveTtl * 1000
        const tokenOptions = {
          validUntil,
          ...(scope && scope.length > 0 ? { scope } : {}),
          ...(allowUnverifiedIssuer ? { allowUnverifiedIssuer: true } : {})
        }

        if (privateKey) {
          let wallet: Wallet
          try {
            wallet = new Wallet(privateKey)
          } catch {
            // Never surface the raw ethers error — it embeds the supplied key value.
            throw new Error(
              'Invalid private key format (must be a 0x-prefixed 32-byte hex string)'
            )
          }
          let token: string
          try {
            token = await nodeClient.createAuthTokenWithSigner(
              node,
              wallet,
              timeoutMs(timeout),
              tokenOptions
            )
          } catch (error) {
            // Never surface the raw error on the user-key path — it could echo the supplied key.
            // sanitizeMintError relays only key-free, actionable messages and redacts the rest.
            throw new Error(sanitizeMintError(error, { hasPrivateKey: true, privateKey }))
          }
          return commandResultPayload('create_auth_token', {
            token,
            consumerAddress: wallet.address,
            validUntil,
            ...(scope && scope.length > 0 ? { scope } : {})
          })
        }

        const ephemeralWallet = Wallet.createRandom()
        let token: string
        try {
          token = await nodeClient.createAuthTokenWithSigner(
            node,
            ephemeralWallet,
            timeoutMs(timeout),
            tokenOptions
          )
        } catch (error) {
          // No user key on this path, but still strip the insecure "allowUnverifiedIssuer"
          // coaching from the lib error before it reaches the agent.
          throw new Error(sanitizeMintError(error, { hasPrivateKey: false }))
        }
        return commandResultPayload('create_auth_token', {
          token,
          consumerAddress: ephemeralWallet.address,
          validUntil,
          ...(scope && scope.length > 0 ? { scope } : {}),
          privateKey: ephemeralWallet.privateKey,
          disclaimer: EPHEMERAL_CONSUMER_KEY_DISCLAIMER
        })
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'policy_server_passthrough',
    {
      title: 'P2P policy server passthrough',
      description: `Forwards a policy-server request over P2P (\`${PROTOCOL_COMMANDS.POLICY_SERVER_PASSTHROUGH}\`). Shape is node- and integration-specific.

**Returns:** Node response object.`,
      inputSchema: {
        ...nodeTargetSchema,
        request: z
          .record(z.string(), z.unknown())
          .describe('PolicyServerPassthroughCommand-compatible JSON.')
      }
    },
    async ({ nodeId, multiaddress, timeout, request }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.policyServerPassthrough(
          node,
          request,
          timeoutMs(timeout)
        )
        return commandResultPayload('policy_server_passthrough', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'policy_server_initialize_verification',
    {
      title: 'P2P policy server initialize verification',
      description: `Initializes policy-server verification (\`initializePSVerification\`, \`${PROTOCOL_COMMANDS.POLICY_SERVER_PASSTHROUGH}\`).

**Returns:** Node response object.`,
      inputSchema: {
        ...nodeTargetSchema,
        request: z.record(z.string(), z.unknown())
      }
    },
    async ({ nodeId, multiaddress, timeout, request }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.initializePolicyServerVerification(
          node,
          request,
          timeoutMs(timeout)
        )
        return commandResultPayload('policy_server_initialize_verification', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'compute_streamable_logs',
    {
      title: 'P2P compute streamable logs',
      description: `Fetches streamable job logs (\`${PROTOCOL_COMMANDS.COMPUTE_GET_STREAMABLE_LOGS}\`) and returns **base64** of the collected bytes (same framing as compute result streaming).

${P2P_AUTH_SIGNING_POINTER}

**protocolCommand:** \`${PROTOCOL_COMMANDS.COMPUTE_GET_STREAMABLE_LOGS}\`.`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        jobId: z.string()
      }
    },
    async (args) => {
      try {
        const auth = resolveAuth(args.authToken, args.completeSignature, {
          nodePeerId: args.nodeId,
          command: PROTOCOL_COMMANDS.COMPUTE_GET_STREAMABLE_LOGS
        })
        const node = parseNodeTarget(args.nodeId, args.multiaddress)
        const result = await nodeClient.computeStreamableLogsBase64(
          node,
          auth,
          args.jobId,
          timeoutMs(args.timeout)
        )
        return commandResultPayload('compute_streamable_logs', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'upload_persistent_storage_file',
    {
      title: 'P2P upload persistent storage file',
      description: `Uploads file bytes to a bucket (\`${PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPLOAD_FILE}\`). Requires auth. Body is sent as one LP chunk from **contentBase64**.

${P2P_PERSISTENT_STORAGE_POINTER}

${P2P_AUTH_SIGNING_POINTER}`,
      inputSchema: {
        ...nodeTargetSchema,
        ...p2pAuthFieldSchemas,
        bucketId: z.string(),
        fileName: z.string(),
        contentBase64: z
          .string()
          .describe('File bytes encoded as standard base64 (not data: URLs).')
      }
    },
    async (args) => {
      try {
        const auth = resolveAuth(args.authToken, args.completeSignature, {
          nodePeerId: args.nodeId,
          command: PROTOCOL_COMMANDS.PERSISTENT_STORAGE_UPLOAD_FILE
        })
        const node = parseNodeTarget(args.nodeId, args.multiaddress)
        const result = await nodeClient.uploadPersistentStorageFile(
          node,
          auth,
          args.bucketId,
          args.fileName,
          args.contentBase64,
          timeoutMs(args.timeout)
        )
        return commandResultPayload('upload_persistent_storage_file', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'fetch_node_config',
    {
      title: 'P2P fetch node config',
      description: `Calls \`${PROTOCOL_COMMANDS.FETCH_CONFIG}\`. ${P2P_ADMIN_CONFIG_WARNING}

**Returns:** Node-dependent (often encrypted or signed config blob).`,
      inputSchema: {
        ...nodeTargetSchema,
        payload: z
          .record(z.string(), z.unknown())
          .describe('Pre-built signed request body per ocean-node.')
      }
    },
    async ({ nodeId, multiaddress, timeout, payload }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.fetchNodeConfig(node, payload, timeoutMs(timeout))
        return commandResultPayload('fetch_node_config', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'push_node_config',
    {
      title: 'P2P push node config',
      description: `Calls \`${PROTOCOL_COMMANDS.PUSH_CONFIG}\`. ${P2P_ADMIN_CONFIG_WARNING}`,
      inputSchema: {
        ...nodeTargetSchema,
        payload: z.record(z.string(), z.unknown())
      }
    },
    async ({ nodeId, multiaddress, timeout, payload }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.pushNodeConfig(node, payload, timeoutMs(timeout))
        return commandResultPayload('push_node_config', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'is_valid_provider',
    {
      title: 'P2P check node reachable',
      description:
        'Returns whether the peer responds to STATUS with a provider address (`isValidProvider`). **No auth.**',
      inputSchema: { ...nodeTargetSchema }
    },
    async ({ nodeId, multiaddress, timeout }) => {
      try {
        const node = parseNodeTarget(nodeId, multiaddress)
        const result = await nodeClient.isValidProvider(node, timeoutMs(timeout))
        return commandResultPayload('is_valid_provider', { valid: result })
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'resolve_peer_multiaddr',
    {
      title: 'Resolve peer multiaddr from id',
      description:
        'Looks up a dialable multiaddr for a libp2p peer id (connections, peer store, then DHT). Uses the MCP server’s local P2P stack — **not** a remote ocean-node call.',
      inputSchema: {
        peerId: z.string().describe('Peer id string, with or without /p2p/ prefix.')
      }
    },
    async ({ peerId }) => {
      try {
        const result = await nodeClient.resolvePeerMultiaddr(peerId)
        return commandResultPayload('resolve_peer_multiaddr', { multiaddr: result })
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'list_discovered_peers',
    {
      title: 'List discovered libp2p peers',
      description:
        'Returns peers from the local peer store (`getDiscoveredNodes`). **No remote node target.** Requires P2P initialized on this MCP process.',
      inputSchema: {}
    },
    async () => {
      try {
        const result = await nodeClient.listDiscoveredPeers()
        return commandResultPayload('list_discovered_peers', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )

  server.registerTool(
    'cid_from_raw_string',
    {
      title: 'CID from raw string (DHT key)',
      description:
        'SHA-256 raw CID for a UTF-8 string (`cidFromRawString`) — same hashing as **find_provider** content keys. **No network call.**',
      inputSchema: {
        data: z
          .string()
          .describe('Exact UTF-8 string to hash (e.g. find_provider / advertise key).')
      }
    },
    async ({ data }) => {
      try {
        const result = await nodeClient.cidFromRawString(data)
        return commandResultPayload('cid_from_raw_string', result)
      } catch (error) {
        return { ...textContent(stringifyError(error)), isError: true }
      }
    }
  )
}
