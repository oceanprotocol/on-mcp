import {
  DDO,
  ProviderInstance,
  type AuthTokenOptions,
  type AuthTokenPolicy,
  type ComputeAlgorithm,
  type ComputeAsset,
  type ComputeJobMetadata,
  type ComputeOutput,
  type ComputeResourceRequest,
  type dockerRegistryAuth,
  type FindComputeProvidersRequest,
  type FindComputeProvidersResult,
  type NodeMetricsSnapshot,
  type NodeMetricsHistoryResult,
  type PersistentStorageCreateBucketRequest,
  type ServiceJob,
  type ServiceJobListed,
  type ServiceListFilters,
  type ServicePayment,
  type ServiceRestartParams,
  type ServiceStartParams,
  type ServiceTemplatePublic,
  type SignerOrAuthTokenOrSignature,
  type StorageObject,
  type AssetsQuery,
  type OrdersQuery,
  type TagsQuery,
  type OwnersQuery,
  type StatsQuery,
  type EscrowEventsQuery,
  type AccessListsQuery,
  type QueryResult,
  type FindIndexingProvidersResult
} from '@oceanprotocol/lib'
import type { Multiaddr } from '@multiformats/multiaddr'
import type { Signer } from 'ethers'

type NodeP2P = {
  nodeId: string | null
  multiaddress?: Multiaddr[]
}

function getP2p() {
  return ProviderInstance.getP2PProvider()
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${ms}ms`)),
          ms
        )
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Upload body frame size: split large files into 1 MiB P2P frames rather than one huge frame. */
const UPLOAD_CHUNK_BYTES = 1024 * 1024

async function* chunkedUint8(buf: Uint8Array): AsyncIterable<Uint8Array> {
  for (let off = 0; off < buf.byteLength; off += UPLOAD_CHUNK_BYTES) {
    yield buf.subarray(off, Math.min(off + UPLOAD_CHUNK_BYTES, buf.byteLength))
  }
}

export type CollectedStream = {
  bytes: Uint8Array
  byteLength: number
  /** True when `maxBytes` cut the collection short. */
  truncated: boolean
  /** Bytes read off the wire before truncation, when known. */
  totalRead: number
}

/**
 * Drain an LP-framed byte stream into one buffer, optionally stopping after `maxBytes`.
 * Shared by the compute-result, compute-log and service-log collectors — service logs default
 * to full container history, which for a days-old service is far too large to hand a model.
 */
export async function collectStream(
  raw: unknown,
  maxBytes?: number
): Promise<CollectedStream> {
  const iterable = raw as AsyncIterable<Uint8Array>
  const chunks: Uint8Array[] = []
  let kept = 0
  let totalRead = 0
  let truncated = false
  for await (const chunk of iterable) {
    const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
    totalRead += u8.length
    if (maxBytes !== undefined && kept >= maxBytes) {
      truncated = true
      break
    }
    if (maxBytes !== undefined && kept + u8.length > maxBytes) {
      const slice = u8.subarray(0, maxBytes - kept)
      chunks.push(slice)
      kept += slice.length
      truncated = true
      break
    }
    chunks.push(u8)
    kept += u8.length
  }
  const merged = new Uint8Array(kept)
  let pos = 0
  for (const c of chunks) {
    merged.set(c, pos)
    pos += c.length
  }
  return { bytes: merged, byteLength: kept, truncated, totalRead }
}

export class NodeClient {
  /* async directCommand<T = unknown>(
    command: ProtocolCommand,
    payload: Record<string, unknown> = {},
    node: nodeDetails = {}
  ): Promise<T> {
    const body = {
      command,
      ...payload,
      ...(options.node ? { node: options.node } : {}),
      ...(options.multiAddrs ? { multiAddrs: options.multiAddrs } : {})
    }

    const response = await fetch(`${this.nodeUrl}/directCommand`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })

    const responseText = await response.text()
    if (!response.ok) {
      throw new Error(
        `Ocean node command "${command}" failed (${response.status}): ${responseText}`
      )
    }

    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    if (contentType.includes('application/json')) {
      return JSON.parse(responseText) as T
    }

    return responseText as T
  } */

  async status<T = unknown>(node: NodeP2P, timeout: number): Promise<T> {
    try {
      const result = await ProviderInstance.getNodeStatus(
        node,
        AbortSignal.timeout(timeout)
      )
      return result as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`Failed to fetch node status: ${message}`)
    }
  }

  async findProviderForString<T = unknown>(content: string, timeout: number): Promise<T> {
    try {
      const result = await getP2p().getProvidersForString(
        content,
        AbortSignal.timeout(timeout)
      )
      return result as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`Failed to fetch providers: ${message}`)
    }
  }

  async getComputeEnvironments<T = unknown>(node: NodeP2P, timeout: number): Promise<T> {
    try {
      const result = await getP2p().getComputeEnvironments(
        node,
        AbortSignal.timeout(timeout)
      )
      return result as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`Failed to fetch compute environments: ${message}`)
    }
  }

  async resolveDdo<T = unknown>(node: NodeP2P, did: string, timeout: number): Promise<T> {
    try {
      return (await getP2p().resolveDdo(node, did, AbortSignal.timeout(timeout))) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P resolveDdo failed: ${message}`)
    }
  }

  async validateDdo<T = unknown>(
    node: NodeP2P,
    ddo: DDO,
    auth: SignerOrAuthTokenOrSignature,
    timeout: number
  ): Promise<T> {
    try {
      return (await getP2p().validateDdo(
        node,
        ddo,
        auth,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P validateDdo failed: ${message}`)
    }
  }

  async getNodeJobs<T = unknown>(
    node: NodeP2P,
    timeout: number,
    fromTimestamp?: number
  ): Promise<T> {
    try {
      return (await getP2p().getNodeJobs(
        node,
        fromTimestamp,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getNodeJobs failed: ${message}`)
    }
  }

  async getNonce(
    node: NodeP2P,
    consumerAddress: string,
    timeout: number
  ): Promise<number> {
    try {
      return await getP2p().getNonce(node, consumerAddress, AbortSignal.timeout(timeout))
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getNonce failed: ${message}`)
    }
  }

  async getFileInfo<T = unknown>(
    file: StorageObject,
    node: NodeP2P,
    withChecksum: boolean,
    timeout: number
  ): Promise<T> {
    try {
      return (await getP2p().getFileInfo(
        file,
        node,
        withChecksum,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getFileInfo failed: ${message}`)
    }
  }

  async initializeCompute<T = unknown>(
    node: NodeP2P,
    timeout: number,
    params: {
      assets: ComputeAsset[]
      algorithm: ComputeAlgorithm
      computeEnv: string
      token: string
      validUntil: number
      consumerAddress: string
      resources: ComputeResourceRequest[]
      chainId: number
      policyServer?: unknown
      queueMaxWaitTime?: number
      dockerRegistryAuthData?: dockerRegistryAuth
      output?: ComputeOutput
    }
  ): Promise<T> {
    try {
      return (await getP2p().initializeCompute(
        params.assets,
        params.algorithm,
        params.computeEnv,
        params.token,
        params.validUntil,
        node,
        params.consumerAddress,
        params.resources,
        params.chainId,
        params.policyServer,
        AbortSignal.timeout(timeout),
        params.queueMaxWaitTime,
        params.dockerRegistryAuthData,
        params.output
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P initializeCompute failed: ${message}`)
    }
  }

  async computeStart<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    timeout: number,
    params: {
      computeEnv: string
      datasets: ComputeAsset[]
      algorithm: ComputeAlgorithm
      maxJobDuration: number
      token: string
      resources: ComputeResourceRequest[]
      chainId: number
      metadata?: ComputeJobMetadata
      additionalViewers?: string[]
      output?: ComputeOutput
      policyServer?: unknown
      queueMaxWaitTime?: number
      dockerRegistryAuth?: dockerRegistryAuth
      outputBucketId?: string
      // Consumer-selected subsidy providers (tri-state): omit = node default, [] = none,
      // populated = only these. See ocean-node #1485.
      subsidyProviders?: string[]
    }
  ): Promise<T> {
    try {
      return (await getP2p().computeStart(
        node,
        auth,
        params.computeEnv,
        params.datasets,
        params.algorithm,
        params.maxJobDuration,
        params.token,
        params.resources,
        params.chainId,
        params.metadata,
        params.additionalViewers,
        params.output,
        params.policyServer,
        AbortSignal.timeout(timeout),
        params.queueMaxWaitTime,
        params.dockerRegistryAuth,
        params.outputBucketId,
        params.subsidyProviders
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P computeStart failed: ${message}`)
    }
  }

  async freeComputeStart<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    timeout: number,
    params: {
      computeEnv: string
      datasets: ComputeAsset[]
      algorithm: ComputeAlgorithm
      resources?: ComputeResourceRequest[]
      metadata?: ComputeJobMetadata
      additionalViewers?: string[]
      output?: ComputeOutput
      policyServer?: unknown
      queueMaxWaitTime?: number
      dockerRegistryAuth?: dockerRegistryAuth
    }
  ): Promise<T> {
    try {
      return (await getP2p().freeComputeStart(
        node,
        auth,
        params.computeEnv,
        params.datasets,
        params.algorithm,
        params.resources,
        params.metadata,
        params.additionalViewers,
        params.output,
        params.policyServer,
        AbortSignal.timeout(timeout),
        params.queueMaxWaitTime,
        params.dockerRegistryAuth
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P freeComputeStart failed: ${message}`)
    }
  }

  async computeStop<T = unknown>(
    jobId: string,
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    timeout: number,
    agreementId?: string
  ): Promise<T> {
    try {
      return (await getP2p().computeStop(
        jobId,
        node,
        auth,
        agreementId,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P computeStop failed: ${message}`)
    }
  }

  async computeStatus<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    timeout: number,
    jobId?: string,
    agreementId?: string
  ): Promise<T> {
    try {
      return (await getP2p().computeStatus(
        node,
        auth,
        jobId,
        agreementId,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P computeStatus failed: ${message}`)
    }
  }

  /** Collects streamed compute result bytes; large jobs may produce very large base64. */
  async getComputeResultBase64(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    jobId: string,
    index: number,
    offset: number,
    timeout: number,
    maxBytes?: number
  ): Promise<{
    dataBase64: string
    byteLength: number
    truncated: boolean
    offset: number
    nextOffset?: number
  }> {
    try {
      const stream = await getP2p().getComputeResult(node, auth, jobId, index, offset)
      // Cap collection so an uncapped base64 blob can't flood the model's context. `offset` is a
      // wire offset the node resumes from, so pairing it with maxBytes lets a caller page a result.
      const collected = await collectStream(stream, maxBytes)
      return {
        dataBase64: Buffer.from(collected.bytes).toString('base64'),
        byteLength: collected.byteLength,
        truncated: collected.truncated,
        offset,
        ...(collected.truncated ? { nextOffset: offset + collected.byteLength } : {})
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getComputeResult failed: ${message}`)
    }
  }

  async downloadNodeLogs<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    timeout: number,
    params: {
      startTime: string
      endTime: string
      maxLogs?: number
      moduleName?: string
      level?: string
      page?: number
    }
  ): Promise<T> {
    try {
      return (await getP2p().downloadNodeLogs(
        node,
        auth,
        params.startTime,
        params.endTime,
        params.maxLogs,
        params.moduleName,
        params.level,
        params.page,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P downloadNodeLogs failed: ${message}`)
    }
  }

  async createPersistentStorageBucket<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    payload: PersistentStorageCreateBucketRequest,
    timeout: number
  ): Promise<T> {
    try {
      return (await getP2p().createPersistentStorageBucket(
        node,
        auth,
        payload,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P createPersistentStorageBucket failed: ${message}`)
    }
  }

  async getPersistentStorageBuckets<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    owner: string,
    timeout: number
  ): Promise<T> {
    try {
      return (await getP2p().getPersistentStorageBuckets(
        node,
        auth,
        owner,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getPersistentStorageBuckets failed: ${message}`)
    }
  }

  async listPersistentStorageFiles<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    bucketId: string,
    timeout: number
  ): Promise<T> {
    try {
      return (await getP2p().listPersistentStorageFiles(
        node,
        auth,
        bucketId,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P listPersistentStorageFiles failed: ${message}`)
    }
  }

  async getPersistentStorageFileObject<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    bucketId: string,
    fileName: string,
    timeout: number
  ): Promise<T> {
    try {
      return (await getP2p().getPersistentStorageFileObject(
        node,
        auth,
        bucketId,
        fileName,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getPersistentStorageFileObject failed: ${message}`)
    }
  }

  async deletePersistentStorageFile<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    bucketId: string,
    fileName: string,
    timeout: number
  ): Promise<T> {
    try {
      return (await getP2p().deletePersistentStorageFile(
        node,
        auth,
        bucketId,
        fileName,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P deletePersistentStorageFile failed: ${message}`)
    }
  }

  async getDownloadFees<T = unknown>(
    node: NodeP2P,
    timeout: number,
    params: {
      did: string
      serviceId: string
      fileIndex: number
      consumerAddress: string
      userCustomParameters?: Record<string, unknown>
      computeEnv?: string
      validUntil?: number
    }
  ): Promise<T> {
    try {
      return (await getP2p().initialize(
        params.did,
        params.serviceId,
        params.fileIndex,
        params.consumerAddress,
        node,
        AbortSignal.timeout(timeout),
        params.userCustomParameters as never,
        params.computeEnv,
        params.validUntil
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P initialize (getFees) failed: ${message}`)
    }
  }

  async downloadAssetFileBase64(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    timeout: number,
    params: {
      did: string
      serviceId: string
      fileIndex: number
      transferTxId: string
      policyServer?: unknown
      userCustomParameters?: Record<string, unknown>
    }
  ): Promise<{ dataBase64: string; byteLength: number; filename: string }> {
    try {
      const res = await withTimeout(
        getP2p().getDownloadUrl(
          params.did,
          params.serviceId,
          params.fileIndex,
          params.transferTxId,
          node,
          auth,
          params.policyServer,
          params.userCustomParameters as never
        ),
        timeout,
        'getDownloadUrl'
      )
      const u8 = new Uint8Array(res.data)
      return {
        dataBase64: Buffer.from(u8).toString('base64'),
        byteLength: u8.byteLength,
        filename: res.filename ?? `file${params.fileIndex}`
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getDownloadUrl failed: ${message}`)
    }
  }

  async encryptBlob<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    chainId: number,
    data: string,
    timeout: number,
    policyServer?: unknown
  ): Promise<T> {
    try {
      return (await getP2p().encrypt(
        data,
        chainId,
        node,
        auth,
        policyServer,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P encrypt failed: ${message}`)
    }
  }

  async checkDidFiles<T = unknown>(
    node: NodeP2P,
    did: string,
    serviceId: string,
    withChecksum: boolean,
    timeout: number
  ): Promise<T> {
    try {
      return (await getP2p().checkDidFiles(
        did,
        serviceId,
        node,
        withChecksum,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P checkDidFiles failed: ${message}`)
    }
  }

  /**
   * Mint a JWT from a caller-built signature (the `completeSignature` companion to
   * `createAuthTokenWithSigner`). The signed message includes the target node's peerId —
   * see P2P_AUTH_SIGNING_GUIDE.
   */
  async createAuthToken(
    node: NodeP2P,
    address: string,
    signature: string,
    nonce: string,
    timeout: number,
    validUntil?: number
  ): Promise<string> {
    try {
      const token = await getP2p().generateSignedAuthToken(
        address,
        signature,
        nonce,
        node,
        validUntil,
        AbortSignal.timeout(timeout)
      )
      return typeof token === 'string' ? token : `${token}`
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P createAuthToken failed: ${message}`)
    }
  }

  /**
   * Read the node's auth-token policy (ocean.js v11 scoped-token support). Returns `undefined`
   * when the node responded but predates scoped tokens (no `authTokenPolicy`); throws when the
   * node is unreachable. Callers use `maxTokenLifetime` (seconds) to bound `validUntil`.
   */
  async getNodeAuthTokenPolicy(
    node: NodeP2P,
    timeout: number
  ): Promise<AuthTokenPolicy | undefined> {
    try {
      return await ProviderInstance.getNodeAuthTokenPolicy(
        node,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getNodeAuthTokenPolicy failed: ${message}`)
    }
  }

  /**
   * Mint a JWT by signing with a Signer (ephemeral or user key); ocean.js fetches the nonce and
   * signs internally.
   *
   * ocean.js v11 BREAKING: every token is a node-scoped v2 token and `options.validUntil` (epoch
   * ms) is REQUIRED — the lib does not default it, and an over-cap value is rejected (not clamped)
   * against the node's `maxTokenLifetime`. The caller MUST supply `validUntil` (see the
   * `create_auth_token` tool, which derives it from `getNodeAuthTokenPolicy`). Minting also runs the
   * node-identity (OJ-03) challenge; a pre-OJ-03 node needs `options.allowUnverifiedIssuer: true`.
   */
  async createAuthTokenWithSigner(
    node: NodeP2P,
    signer: Signer,
    timeout: number,
    options: AuthTokenOptions
  ): Promise<string> {
    try {
      const token = await getP2p().generateAuthToken(
        signer,
        node,
        options,
        AbortSignal.timeout(timeout)
      )
      return typeof token === 'string' ? token : `${token}`
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P createAuthToken (signer) failed: ${message}`)
    }
  }

  async policyServerPassthrough<T = unknown>(
    node: NodeP2P,
    request: Record<string, unknown>,
    timeout: number
  ): Promise<T> {
    try {
      return (await getP2p().PolicyServerPassthrough(
        node,
        request as never,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P PolicyServerPassthrough failed: ${message}`)
    }
  }

  async initializePolicyServerVerification<T = unknown>(
    node: NodeP2P,
    request: Record<string, unknown>,
    timeout: number
  ): Promise<T> {
    try {
      return (await getP2p().initializePSVerification(
        node,
        undefined as never,
        request as never,
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P initializePSVerification failed: ${message}`)
    }
  }

  /**
   * Typed compute-provider discovery over the DHT (`ProviderInstance.findComputeProviders`).
   * The first `node` arg only selects the P2P transport — it is validated as a P2P-shaped
   * identifier and never dialed; the DHT walk uses the SDK's own libp2p node. We pass a
   * multiaddr built from our local peer id so it always satisfies that validation. Each
   * requested dimension is an AND-intersection; surviving candidates are verified by the SDK
   * against their real compute environments before being returned. Never throws on "nothing
   * found" — an empty `providers` with a populated `dimensions` says which dimension was empty.
   */
  async findComputeProviders(
    request: Omit<FindComputeProvidersRequest, 'signal'>,
    timeout: number
  ): Promise<FindComputeProvidersResult> {
    try {
      // getP2p().getLibp2pNode() is typed `Libp2p | null`, so the null case (P2P not set up)
      // is forced into a descriptive error instead of a bare TypeError off `.peerId`.
      // findComputeProviders itself lives on BaseProvider (ProviderInstance), not P2pProvider —
      // its DHT walk uses the SDK's own libp2p node; the passed multiaddr is only validated, never dialed.
      const libp2pNode = getP2p().getLibp2pNode()
      if (!libp2pNode) {
        throw new Error('P2P node is not initialized (setupP2P must run first)')
      }
      const peerId = libp2pNode.peerId.toString()
      return await ProviderInstance.findComputeProviders(`/p2p/${peerId}`, {
        ...request,
        signal: AbortSignal.timeout(timeout)
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`findComputeProviders failed: ${message}`)
    }
  }

  /**
   * DHT discovery of nodes that index a given chain (`ProviderInstance.findIndexingProviders`).
   * Returns a typed result even when nothing matched — "no node indexes this chain" is a normal
   * outcome, never a thrown error. Each confirmed `providers[i].node` is directly usable as the
   * `node` target of the query* methods below. Needs the SDK's libp2p node (setupP2P).
   */
  async findIndexingNodes(
    chainId: number,
    timeout: number
  ): Promise<FindIndexingProvidersResult> {
    try {
      return await ProviderInstance.findIndexingProviders({
        chainId,
        signal: AbortSignal.timeout(timeout)
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`findIndexingProviders failed: ${message}`)
    }
  }

  /** Query assets (DDOs) on a node (`ProviderInstance.queryAssets`). */
  async queryAssets(
    node: NodeP2P,
    request: AssetsQuery,
    timeout: number
  ): Promise<QueryResult> {
    try {
      return await ProviderInstance.queryAssets(
        node,
        request,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`queryAssets failed: ${message}`)
    }
  }

  /** Query orders on a node (`ProviderInstance.queryOrders`). */
  async queryOrders(
    node: NodeP2P,
    request: OrdersQuery,
    timeout: number
  ): Promise<QueryResult> {
    try {
      return await ProviderInstance.queryOrders(
        node,
        request,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`queryOrders failed: ${message}`)
    }
  }

  /** Query the top tags on a node (`ProviderInstance.queryTags`). */
  async queryTags(
    node: NodeP2P,
    request: TagsQuery,
    timeout: number
  ): Promise<QueryResult> {
    try {
      return await ProviderInstance.queryTags(node, request, AbortSignal.timeout(timeout))
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`queryTags failed: ${message}`)
    }
  }

  /** Query the top owners/publishers on a node (`ProviderInstance.queryOwners`). */
  async queryOwners(
    node: NodeP2P,
    request: OwnersQuery,
    timeout: number
  ): Promise<QueryResult> {
    try {
      return await ProviderInstance.queryOwners(
        node,
        request,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`queryOwners failed: ${message}`)
    }
  }

  /** Query per-chain asset/order stats on a node (`ProviderInstance.queryStats`). */
  async queryStats(
    node: NodeP2P,
    request: StatsQuery,
    timeout: number
  ): Promise<QueryResult> {
    try {
      return await ProviderInstance.queryStats(
        node,
        request,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`queryStats failed: ${message}`)
    }
  }

  /** Query escrow events on a node (`ProviderInstance.queryEscrowEvents`). Unauthenticated. */
  async queryEscrowEvents(
    node: NodeP2P,
    request: EscrowEventsQuery,
    timeout: number
  ): Promise<QueryResult> {
    try {
      return await ProviderInstance.queryEscrowEvents(
        node,
        request,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`queryEscrowEvents failed: ${message}`)
    }
  }

  /** Query access-list contracts on a node (`ProviderInstance.queryAccessLists`). Unauthenticated. */
  async queryAccessLists(
    node: NodeP2P,
    request: AccessListsQuery,
    timeout: number
  ): Promise<QueryResult> {
    try {
      return await ProviderInstance.queryAccessLists(
        node,
        request,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`queryAccessLists failed: ${message}`)
    }
  }

  /** Live per-node resource snapshot (`getNodeMetrics`); `null` on nodes without the feature. */
  async getNodeMetrics(
    node: NodeP2P,
    timeout: number
  ): Promise<NodeMetricsSnapshot | null> {
    try {
      return await getP2p().getNodeMetrics(node, AbortSignal.timeout(timeout))
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`getNodeMetrics failed: ${message}`)
    }
  }

  /** Hourly averaged node metrics (`getNodeMetricsHistory`); `null` on nodes without the feature. */
  async getNodeMetricsHistory(
    node: NodeP2P,
    startTime: number | undefined,
    stopTime: number | undefined,
    timeout: number
  ): Promise<NodeMetricsHistoryResult | null> {
    try {
      return await getP2p().getNodeMetricsHistory(
        node,
        startTime,
        stopTime,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`getNodeMetricsHistory failed: ${message}`)
    }
  }

  /** Collects streamable compute log bytes (same framing as getComputeResult). */
  async computeStreamableLogsBase64(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    jobId: string,
    timeout: number
  ): Promise<{ dataBase64: string; byteLength: number }> {
    try {
      const raw = await getP2p().computeStreamableLogs(
        node,
        auth,
        jobId,
        AbortSignal.timeout(timeout)
      )
      const collected = await collectStream(raw)
      return {
        dataBase64: Buffer.from(collected.bytes).toString('base64'),
        byteLength: collected.byteLength
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P computeStreamableLogs failed: ${message}`)
    }
  }

  async uploadPersistentStorageFile<T = unknown>(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    bucketId: string,
    fileName: string,
    contentBase64: string,
    timeout: number
  ): Promise<T> {
    try {
      const buf = Buffer.from(contentBase64, 'base64')
      return (await getP2p().uploadPersistentStorageFile(
        node,
        auth,
        bucketId,
        fileName,
        chunkedUint8(buf),
        AbortSignal.timeout(timeout)
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P uploadPersistentStorageFile failed: ${message}`)
    }
  }

  async fetchNodeConfig<T = unknown>(
    node: NodeP2P,
    payload: Record<string, unknown>,
    timeout: number
  ): Promise<T> {
    try {
      return (await withTimeout(
        getP2p().fetchConfig(node, payload) as Promise<T>,
        timeout,
        'fetchConfig'
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P fetchConfig failed: ${message}`)
    }
  }

  async pushNodeConfig<T = unknown>(
    node: NodeP2P,
    payload: Record<string, unknown>,
    timeout: number
  ): Promise<T> {
    try {
      return (await withTimeout(
        getP2p().pushConfig(node, payload) as Promise<T>,
        timeout,
        'pushConfig'
      )) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P pushConfig failed: ${message}`)
    }
  }

  async isValidProvider(node: NodeP2P, timeout: number): Promise<boolean> {
    try {
      return await getP2p().isValidProvider(node, AbortSignal.timeout(timeout))
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P isValidProvider failed: ${message}`)
    }
  }

  async resolvePeerMultiaddr(peerId: string): Promise<string> {
    try {
      return await getP2p().getMultiaddrFromPeerId(peerId)
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getMultiaddrFromPeerId failed: ${message}`)
    }
  }

  async listDiscoveredPeers(): Promise<Array<{ peerId: string; multiaddrs: string[] }>> {
    try {
      return await getP2p().getDiscoveredNodes()
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getDiscoveredNodes failed: ${message}`)
    }
  }

  async cidFromRawString(data: string): Promise<{ str: string }> {
    try {
      const cid = await getP2p().cidFromRawString(data)
      return { str: cid.toString() }
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P cidFromRawString failed: ${message}`)
    }
  }

  /* ── Service-on-Demand ─────────────────────────────────────────────────────
   * The 8 SERVICE_* protocol commands. ocean.js implements all of them on
   * P2pProvider with the same signatures as HttpProvider, so these are thin
   * wrappers like every other method here — no transport work needed.
   */

  /** Operator-curated catalogue. **No auth.** Env-var *values* are stripped (keys only). */
  async getServiceTemplates(
    node: NodeP2P,
    timeout: number,
    chainId?: number
  ): Promise<ServiceTemplatePublic[]> {
    try {
      return await getP2p().getServiceTemplates(
        node,
        chainId,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getServiceTemplates failed: ${message}`)
    }
  }

  /**
   * Start a service. Returns immediately with a `Starting (10)` record — the escrow lock,
   * image pull/build and container start all happen in a background loop, so callers must
   * poll `getServiceStatus`.
   */
  async serviceStart(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    params: ServiceStartParams,
    timeout: number
  ): Promise<ServiceJob[]> {
    try {
      // Routed via ProviderInstance (BaseProvider), not getP2p(): getImpl() dispatches a
      // NodeP2P target to the same P2pProvider, so the wire behaviour is identical — but only
      // BaseProvider carries the notifyIncentiveBackendServiceStarted hook. That hook is a
      // no-op unless INCENTIVE_BACKEND_URL is set (we do not set it); the point is that the
      // call site is correct, so a deployment that later sets it needs no code change.
      // Do not "fix" this to match its getP2p() siblings.
      return await ProviderInstance.serviceStart(
        node,
        auth,
        params,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P serviceStart failed: ${message}`)
    }
  }

  /** Owner-scoped. Omit `serviceId` to get all of the caller's services. */
  async getServiceStatus(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    timeout: number,
    serviceId?: string
  ): Promise<ServiceJob[]> {
    try {
      return await getP2p().getServiceStatus(
        node,
        auth,
        serviceId,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getServiceStatus failed: ${message}`)
    }
  }

  /** Authenticated but **node-wide**, not owner-scoped: every owner's services are returned. */
  async getServices(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    timeout: number,
    filters?: ServiceListFilters
  ): Promise<ServiceJobListed[]> {
    try {
      return await getP2p().getServices(node, auth, filters, AbortSignal.timeout(timeout))
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P getServices failed: ${message}`)
    }
  }

  /** Only `Starting`/`Running`; re-checks the access list; takes a new escrow lock + claim. */
  async serviceExtend(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    serviceId: string,
    additionalDuration: number,
    payment: ServicePayment,
    timeout: number,
    // Consumer-selected subsidy providers (tri-state): omit = node default, [] = none,
    // populated = only these. See ocean-node #1485.
    subsidyProviders?: string[]
  ): Promise<ServiceJob[]> {
    try {
      return await getP2p().serviceExtend(
        node,
        auth,
        serviceId,
        additionalDuration,
        payment,
        AbortSignal.timeout(timeout),
        subsidyProviders
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P serviceExtend failed: ${message}`)
    }
  }

  /** REUSE (no params) or RESPEC (any container param ⇒ `image` mandatory). Asynchronous. */
  async serviceRestart(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    serviceId: string,
    timeout: number,
    params?: ServiceRestartParams
  ): Promise<ServiceJob[]> {
    try {
      // Routed via ProviderInstance for the same reason as serviceStart above: since
      // @oceanprotocol/lib 9.0.0-next.7, BaseProvider.serviceRestart carries a
      // notifyIncentiveBackendServiceRestarted hook (fired only in RESPEC mode, i.e. when
      // image/tag/dockerCmd is present) that P2pProvider does not have. getImpl() dispatches
      // this NodeP2P target to the same P2pProvider, so the wire behaviour is identical.
      // No-op unless INCENTIVE_BACKEND_URL is set.
      return await ProviderInstance.serviceRestart(
        node,
        auth,
        serviceId,
        params,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P serviceRestart failed: ${message}`)
    }
  }

  /** Owner-gated. Tears the container down but **keeps** the paid resource reservation. */
  async serviceStop(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    serviceId: string,
    timeout: number
  ): Promise<ServiceJob[]> {
    try {
      return await getP2p().serviceStop(
        node,
        auth,
        serviceId,
        AbortSignal.timeout(timeout)
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P serviceStop failed: ${message}`)
    }
  }

  /**
   * Collect a running service's container logs. Owner-scoped, and only while the service is
   * `Running`/`Error`. Returns decoded text when the payload is small and valid UTF-8 (logs
   * are text — base64 is pure token waste for a model), else base64. `maxBytes` caps the
   * collection: without `since`, the node streams the container's **whole** history.
   */
  async serviceLogs(
    node: NodeP2P,
    auth: SignerOrAuthTokenOrSignature,
    serviceId: string,
    timeout: number,
    since?: string,
    maxBytes?: number
  ): Promise<{
    text?: string
    dataBase64?: string
    byteLength: number
    truncated: boolean
    bytesAvailableAtLeast?: number
  }> {
    try {
      const raw = await getP2p().serviceGetStreamableLogs(
        node,
        auth,
        serviceId,
        since,
        AbortSignal.timeout(timeout)
      )
      const collected = await collectStream(raw, maxBytes)
      const buf = Buffer.from(collected.bytes)
      const base = {
        byteLength: collected.byteLength,
        truncated: collected.truncated,
        ...(collected.truncated ? { bytesAvailableAtLeast: collected.totalRead } : {})
      }
      const text = buf.toString('utf8')
      // Round-trip check: a lone replacement char means the payload is not (or was cut
      // mid-) UTF-8, so hand back bytes rather than corrupted text.
      if (Buffer.from(text, 'utf8').equals(buf)) return { text, ...base }
      return { dataBase64: buf.toString('base64'), ...base }
    } catch (error) {
      const message = error instanceof Error ? error.message : `${error}`
      throw new Error(`P2P serviceGetStreamableLogs failed: ${message}`)
    }
  }
}
