import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  applyPeerExchange,
  commitPeerBootstrap,
  getCompletedPeerBootstrap,
  getMetadata,
  getPeerSnapshot,
  getPeerState,
  handlePeerExchange,
  listPeerConflicts,
  loadLocalData,
  peerConnectorKey as connectorKey,
  peerJsonBytes,
  peerListenerKey as listenerKey,
  peerReservationKey as bootstrapKey,
  preparePeerExchange,
  releasePeerBootstrap,
  reservePeerBootstrap,
  resolvePeerConflict,
  setMetadata,
  type PeerExchangeRequest,
  type PeerExchangeResponse,
  type SyncOutcome,
} from './localData'
import { previewPeerBootstrap, validatePeerSnapshot, type PeerBootstrapChoice, type PeerSnapshot } from './peerModel'

export const peerChangeEvent = 'ergasia:peer-change'
const maxBootstrapBytes = 4 * 1024 * 1024

type ListenerDetails = { fingerprint: string; pairingCode: string | null }
type BootstrapCommit = {
  action: 'commit'
  id: string
  listenerRevision: string
  connectorSnapshot: PeerSnapshot
  choices: Record<string, PeerBootstrapChoice>
}
type BootstrapReply =
  | { kind: 'snapshot' | 'committed'; snapshot: PeerSnapshot }
  | { kind: 'stale' | 'unresolved' | 'too-large' }
type PeerRequest = { requestId: string; route: 'bootstrap' | 'sync'; body: unknown }

export type PeerPreview = { listener: PeerSnapshot; connector: PeerSnapshot }
export type PendingPeerBootstrap = { address: string; request: BootstrapCommit }

let registration: Promise<unknown> | undefined
let listening: Promise<ListenerDetails> | undefined
let exchanging: Promise<SyncOutcome | null> | undefined
let completing: Promise<boolean> | undefined

function isBootstrapChoice(value: unknown): value is PeerBootstrapChoice {
  return value === 'local' || value === 'remote' || value === 'delete' || Boolean(
    value && typeof value === 'object' && 'renameRemote' in value && typeof value.renameRemote === 'string',
  )
}

export function canUsePeerSync(): boolean {
  return isTauri()
}

export function peerError(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '裝置同步失敗。'
}

function notifyPeerChange() {
  window.dispatchEvent(new Event(peerChangeEvent))
}

function registerListener() {
  registration ??= listen<PeerRequest>('peer-request', ({ payload }) => {
    void answerPeerRequest(payload)
  }).catch((error: unknown) => {
    registration = undefined
    throw error
  })
  return registration
}

async function answerPeerRequest({ requestId, route, body }: PeerRequest) {
  let response: { ok: true; value: unknown } | { ok: false; error: string }
  try {
    const value = route === 'bootstrap' ? await handleBootstrap(body) : await handlePeerExchange(body as PeerExchangeRequest)
    response = { ok: true, value }
  } catch (error: unknown) {
    response = { ok: false, error: peerError(error) }
  }

  try {
    await invoke('peer_respond', { requestId, response })
  } catch (error: unknown) {
    // The peer can retry after a timeout. Committed transactions retain the result.
    console.warn('裝置同步回覆已逾時。', peerError(error))
  }
  notifyPeerChange()
}

async function handleBootstrap(body: unknown): Promise<BootstrapReply> {
  if (!body || typeof body !== 'object' || !('action' in body)) throw new Error('裝置配對資料格式錯誤。')

  const bind = await getMetadata<string>(listenerKey)
  if (!bind) throw new Error('本機尚未開啟監聽。')
  if (body.action === 'snapshot') {
    if (await getPeerState()) throw new Error('此裝置已完成初次同步。')
    const snapshot = await getPeerSnapshot()
    return peerJsonBytes(snapshot) > maxBootstrapBytes ? { kind: 'too-large' } : { kind: 'snapshot', snapshot }
  }

  const request = body as BootstrapCommit
  if (request.action !== 'commit' || typeof request.id !== 'string' || !/^[0-9a-f-]{36}$/.test(request.id) ||
    typeof request.listenerRevision !== 'string' || !request.connectorSnapshot || !request.choices ||
    typeof request.choices !== 'object' || Array.isArray(request.choices) ||
    !Object.values(request.choices).every(isBootstrapChoice) || validatePeerSnapshot(request.connectorSnapshot)) {
    throw new Error('裝置配對資料格式錯誤。')
  }

  const readReceipt = async (): Promise<BootstrapReply> => {
    const completed = await getCompletedPeerBootstrap(request.id)
    return completed ? { kind: 'committed', snapshot: completed } : { kind: 'stale' }
  }
  const receipt = await readReceipt()
  if (receipt.kind === 'committed') return receipt
  const local = await getPeerSnapshot()
  if (local.revision !== request.listenerRevision || await getPeerState()) return readReceipt()
  const preview = previewPeerBootstrap(local, request.connectorSnapshot, request.choices)
  if (preview.conflicts.length || validatePeerSnapshot(preview.snapshot)) return { kind: 'unresolved' }
  if (peerJsonBytes(preview.snapshot) > maxBootstrapBytes) return { kind: 'too-large' }
  const snapshot = await commitPeerBootstrap({
    role: 'listener', bind, bootstrapId: request.id, expectedRevision: local.revision, merged: preview.snapshot,
  })
  return snapshot ? { kind: 'committed', snapshot } : readReceipt()
}

async function ensureListening(bind: string): Promise<ListenerDetails> {
  // Register the IPC handler before Rust can accept authenticated requests.
  await registerListener()
  listening ??= invoke<ListenerDetails>('peer_listen', { bind }).finally(() => { listening = undefined })
  return listening
}

export async function openPeerListener(bind: string): Promise<ListenerDetails> {
  const address = bind.trim()
  const current = await getPeerState()
  if (current?.role === 'connector' || await getMetadata(connectorKey) || await getMetadata(bootstrapKey)) {
    throw new Error('本機已選用連線端。')
  }
  const previous = await getMetadata<string>(listenerKey)
  await setMetadata(listenerKey, address)
  try {
    return await ensureListening(address)
  } catch (error: unknown) {
    await setMetadata(listenerKey, previous)
    throw error
  }
}

export async function closePeerListener() {
  if (await getPeerState()) throw new Error('本機已完成裝置配對。')
  await invoke('peer_stop')
  await setMetadata(listenerKey, null)
}

export async function getPeerSettings() {
  const [state, bind, address, pending, conflicts] = await Promise.all([
    getPeerState(), getMetadata<string>(listenerKey), getMetadata<string>(connectorKey),
    getMetadata<PendingPeerBootstrap>(bootstrapKey), listPeerConflicts(),
  ])
  return { state, bind, address, pending, conflicts }
}

export async function loadPeerPreview(): Promise<PeerPreview> {
  const [remote, connector] = await Promise.all([
    invoke<BootstrapReply>('peer_request', { route: 'bootstrap', body: { action: 'snapshot' } }),
    getPeerSnapshot(),
  ])
  if (remote?.kind === 'too-large') throw new Error('監聽端資料超過首次合併的傳輸上限。')
  if (remote?.kind !== 'snapshot' || validatePeerSnapshot(remote.snapshot)) throw new Error('接收到無效的裝置資料。')
  return { listener: remote.snapshot, connector }
}

export async function pairPeer(address: string, fingerprint: string, pairingCode: string): Promise<PeerPreview> {
  if (await getPeerState() || await getMetadata(listenerKey)) throw new Error('本機已有裝置同步設定。')
  const endpoint = address.trim()
  await invoke('peer_pair', { address: endpoint, fingerprint: fingerprint.trim(), pairingCode: pairingCode.trim() })
  await setMetadata(connectorKey, endpoint)
  return loadPeerPreview()
}

export async function confirmPeerBootstrap(preview: PeerPreview, choices: Record<string, PeerBootstrapChoice>) {
  const address = await getMetadata<string>(connectorKey)
  if (!address) throw new Error('請先配對。')
  const { snapshot, conflicts } = previewPeerBootstrap(preview.listener, preview.connector, choices)
  if (conflicts.length) throw new Error('請先選定衝突資料的處理方式。')
  const invalid = validatePeerSnapshot(snapshot)
  if (invalid) throw new Error(invalid)
  const pending: PendingPeerBootstrap = {
    address,
    request: {
      action: 'commit', id: crypto.randomUUID(), listenerRevision: preview.listener.revision,
      connectorSnapshot: preview.connector, choices,
    },
  }
  if (peerJsonBytes(pending.request) > maxBootstrapBytes || peerJsonBytes(snapshot) > maxBootstrapBytes) {
    throw new Error('資料超過首次合併的傳輸上限。')
  }
  if (!await reservePeerBootstrap(preview.connector.revision, pending)) {
    throw new Error('本機資料已更新，請重新預覽。')
  }
  notifyPeerChange()
  await resumePeerBootstrap()
}

export function resumePeerBootstrap(): Promise<boolean> {
  completing ??= completePeerBootstrap().finally(() => { completing = undefined })
  return completing
}

async function completePeerBootstrap(): Promise<boolean> {
  const pending = await getMetadata<PendingPeerBootstrap>(bootstrapKey)
  if (!pending) return false
  const { address, request } = pending
  const result = await invoke<BootstrapReply>('peer_request', { route: 'bootstrap', body: request })
  if (result.kind === 'stale' || result.kind === 'unresolved' || result.kind === 'too-large') {
    await releasePeerBootstrap(request.id)
    notifyPeerChange()
    if (result.kind === 'too-large') throw new Error('資料超過首次合併的傳輸上限。')
    throw new Error('合併資料已更新，請重新預覽。')
  }
  if (result.kind !== 'committed' || validatePeerSnapshot(result.snapshot)) throw new Error('接收到無效的合併結果。')
  const committed = await commitPeerBootstrap({
    role: 'connector', address, bootstrapId: request.id,
    expectedRevision: request.connectorSnapshot.revision, merged: result.snapshot,
  })
  if (!committed) throw new Error('本機無法提交合併資料，請重試。')
  notifyPeerChange()
  return true
}

export async function choosePeerConflict(id: string, choice: 'local' | 'remote') {
  await resolvePeerConflict(id, choice)
  notifyPeerChange()
}

export function runPeerSync(): Promise<SyncOutcome | null> {
  if (!canUsePeerSync()) return Promise.resolve(null)
  exchanging ??= exchangePeerData().finally(() => { exchanging = undefined })
  return exchanging
}

async function exchangePeerData(): Promise<SyncOutcome | null> {
  try {
    await resumePeerBootstrap()
    const state = await getPeerState()
    if (state?.role === 'connector') {
      for (let page = 0; page < 10; page++) {
        const request = await preparePeerExchange()
        const response = await invoke<PeerExchangeResponse>('peer_request', { route: 'sync', body: request })
        await applyPeerExchange(response)
        if (response.entries.length || response.acknowledged.length) notifyPeerChange()
        if (!response.hasMore && !response.acknowledged.length) break
      }
      const snapshot = await loadLocalData()
      return { status: 'synced', snapshot, pendingCount: snapshot.pendingCount, failedCount: 0 }
    }
    const bind = state?.bind ?? await getMetadata<string>(listenerKey)
    if (bind) await ensureListening(bind)
    if (!state && !bind && !await getMetadata(connectorKey)) return null
    const snapshot = await loadLocalData()
    return { status: 'synced', snapshot, pendingCount: snapshot.pendingCount, failedCount: 0 }
  } catch (error: unknown) {
    const snapshot = await loadLocalData()
    return { status: 'offline', snapshot, pendingCount: snapshot.pendingCount, failedCount: 0, error: peerError(error) }
  }
}
