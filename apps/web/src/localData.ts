import { syncOperations } from './api'
import { applyPeerOperation, comparable, snapshotChanges, validatePeerSnapshot } from './peerModel'
import type { PeerSnapshot, PeerOperation, PeerConflict, PeerChange, PeerRecord } from './peerModel'
import type { TrackingSession } from './features/tracking/types'
import type {
  SyncEntity,
  SyncOperation,
  SyncPayload,
  Tag,
  TagPayload,
  TimeSegment,
  WorkBlock,
  WorkBlockChange,
  WorkBlockGroup,
  WorkBlockGroupPayload,
  WorkBlockPayload,
} from './types'

const dbName = 'ergasia.local-first'
const dbVersion = 2
const storeNames = ['workBlocks', 'workBlockGroups', 'tags', 'syncOperations', 'metadata']
const syncSequenceKey = 'ergasia.sync.sequence'
const peerKey = 'ergasia.peer.state'
export const peerListenerKey = 'ergasia.peer.listener'
export const peerConnectorKey = 'ergasia.peer.connector'
export const peerReservationKey = 'ergasia.peer.bootstrap.pending'
const peerReceiptsKey = 'ergasia.peer.bootstrapReceipts'

type PeerJournalEntry =
  | { kind: 'applied'; operation: PeerOperation }
  | { kind: 'conflict'; conflict: PeerConflict }
  | { kind: 'resolved'; id: string; operation?: PeerOperation }

export type PeerState = {
  role: 'listener' | 'connector'
  bind?: string
  address?: string
  bootstrapId: string
  canonical: PeerSnapshot
  optimistic: PeerSnapshot
  pending: PeerOperation[]
  conflicts: PeerConflict[]
  receipts: Record<string, number>
  journal: PeerJournalEntry[]
  cursor: number
}
export type PeerExchangeRequest = { bootstrapId: string; cursor: number; operations: PeerOperation[] }
export type PeerExchangeResponse = {
  bootstrapId: string
  cursor: number
  entries: PeerJournalEntry[]
  acknowledged: string[]
  hasMore: boolean
}

const peerOperationBytes = 1024 * 1024
const peerPageBytes = 6 * 1024 * 1024

export function peerJsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

type MetadataRecord<T = unknown> = { key: string; value: T }

type RawSnapshot = {
  workBlocks: WorkBlock[]
  workBlockGroups: WorkBlockGroup[]
  tags: Tag[]
  operations: SyncOperation[]
}

export type LocalDataSnapshot = Omit<RawSnapshot, 'operations'> & { pendingCount: number }

export type SyncOutcome = {
  status: 'synced' | 'offline' | 'failed'
  snapshot: LocalDataSnapshot
  pendingCount: number
  failedCount: number
  error?: string
}

let dbPromise: Promise<IDBDatabase> | null = null
let activeSync: Promise<SyncOutcome> | null = null

export async function loadLocalData(): Promise<LocalDataSnapshot> {
  return withStores('readonly', async (transaction) => {
    const snapshot = toLocalSnapshot(await readRawSnapshot(transaction))
    const peer = await requestToPromise<MetadataRecord<PeerState> | undefined>(transaction.objectStore('metadata').get(peerKey))
    return peer ? { ...snapshot, pendingCount: peer.value.pending.length } : snapshot
  })
}

export async function createLocalWorkBlock(payload: WorkBlockPayload): Promise<WorkBlock> {
  return withStores('readwrite', async (transaction) => {
    const raw = await readRawSnapshot(transaction)
    assertGroupExists(raw, payload.groupId)
    const block = newBlock(payload, raw.tags)
    transaction.objectStore('workBlocks').add(block)
    await queueOperation(transaction, 'workBlock', 'create', block.id, blockPayload(block))
    return block
  })
}

export async function updateLocalWorkBlock(
  id: string,
  payload: Partial<WorkBlockPayload>,
): Promise<WorkBlock> {
  return withStores('readwrite', async (transaction) => {
    const raw = await readRawSnapshot(transaction)
    const current = findBlock(raw, id)
    assertGroupExists(raw, payload.groupId)
    const updatingTime = payload.startedAt !== undefined || payload.endedAt !== undefined
    if (updatingTime && !payload.segments && current.segments.length > 1) {
      throw new Error('請逐段編輯時間。')
    }
    const segments = normalizeTimeSegments(payload.segments ?? (updatingTime
      ? [{ startedAt: payload.startedAt ?? current.startedAt, endedAt: payload.endedAt ?? current.endedAt }]
      : current.segments))
    const updated: WorkBlock = {
      ...current,
      title: payload.title === undefined ? current.title : requiredTitle(payload.title),
      notes: payload.notes === undefined ? current.notes : optionalNotes(payload.notes),
      ...segmentBounds(segments),
      segments,
      groupId: payload.groupId === undefined ? current.groupId : payload.groupId,
      tags: payload.tagIds === undefined ? current.tags : resolveTags(raw.tags, payload.tagIds),
      updatedAt: new Date().toISOString(),
    }
    const syncPayload = {
      ...(payload.title !== undefined ? { title: updated.title } : {}),
      ...(payload.notes !== undefined ? { notes: updated.notes ?? '' } : {}),
      ...(updatingTime || payload.segments !== undefined
        ? { ...segmentBounds(segments), segments }
        : {}),
      ...(payload.groupId !== undefined ? { groupId: updated.groupId } : {}),
      ...(payload.tagIds !== undefined ? { tagIds: updated.tags.map((tag) => tag.id) } : {}),
    }
    transaction.objectStore('workBlocks').put(updated)
    await queueOperation(transaction, 'workBlock', 'update', id, syncPayload)
    return updated
  })
}

export async function deleteLocalWorkBlock(id: string): Promise<void> {
  await withStores('readwrite', async (transaction) => {
    transaction.objectStore('workBlocks').delete(id)
    await queueOperation(transaction, 'workBlock', 'delete', id)
  })
}

export async function createLocalWorkBlockGroup(
  blockIds: string[],
  payload: WorkBlockGroupPayload,
): Promise<WorkBlockGroup> {
  return withStores('readwrite', async (transaction) => {
    const raw = await readRawSnapshot(transaction)
    const blocks = selectedUngroupedBlocks(raw, blockIds)
    const group = newGroup(payload, raw.tags)
    transaction.objectStore('workBlockGroups').add(group)
    const changes = [groupCreate(group), ...assignBlocks(transaction, blocks, group.id)]
    await queueBatch(transaction, group.id, changes)
    return group
  })
}

export async function updateLocalWorkBlockGroup(
  id: string,
  payload: Partial<WorkBlockGroupPayload>,
): Promise<void> {
  await withStores('readwrite', async (transaction) => {
    const raw = await readRawSnapshot(transaction)
    const current = assertGroupExists(raw, id)!
    const updated = {
      ...current,
      title: payload.title === undefined ? current.title : requiredTitle(payload.title),
      notes: payload.notes === undefined ? current.notes : optionalNotes(payload.notes),
      tags: payload.tagIds === undefined ? current.tags : resolveTags(raw.tags, payload.tagIds),
      updatedAt: new Date().toISOString(),
    }
    transaction.objectStore('workBlockGroups').put(updated)
    await queueBatch(transaction, id, [{
      entity: 'workBlockGroup',
      action: 'update',
      recordId: id,
      payload: {
        ...(payload.title !== undefined ? { title: updated.title } : {}),
        ...(payload.notes !== undefined ? { notes: updated.notes ?? '' } : {}),
        ...(payload.tagIds !== undefined ? { tagIds: updated.tags.map((tag) => tag.id) } : {}),
      },
    }])
  })
}

export async function assignLocalWorkBlockGroup(blockIds: string[], groupId: string): Promise<void> {
  await withStores('readwrite', async (transaction) => {
    const raw = await readRawSnapshot(transaction)
    assertGroupExists(raw, groupId)
    const blocks = selectedUngroupedBlocks(raw, blockIds)
    await queueBatch(transaction, groupId, assignBlocks(transaction, blocks, groupId))
  })
}

export async function mergeLocalWorkBlocks(blockIds: string[]): Promise<WorkBlock> {
  return withStores('readwrite', async (transaction) => {
    const raw = await readRawSnapshot(transaction)
    const blocks = [...new Set(blockIds)].map((id) => findBlock(raw, id)).sort(compareWorkBlocks)
    const first = blocks[0]
    if (blocks.length < 2) throw new Error('請選擇至少兩個區塊。')
    const tagKey = (block: WorkBlock) => JSON.stringify(block.tags.map((tag) => tag.id).sort())
    if (blocks.some((block) => block.groupId !== first.groupId || tagKey(block) !== tagKey(first))) {
      throw new Error('僅能合併同組或皆未歸組、且標籤相同的區塊。')
    }
    const siblings = raw.workBlocks.filter((block) => block.groupId === first.groupId).sort(compareWorkBlocks)
    const firstIndex = siblings.findIndex((block) => block.id === first.id)
    if (blocks.some((block, index) => siblings[firstIndex + index]?.id !== block.id)) {
      throw new Error('請選擇相鄰的區塊。')
    }
    const segments = normalizeTimeSegments(blocks.flatMap((block) => block.segments))
    const blocksWithNotes = blocks.filter((block) => block.notes)
    const notes = blocksWithNotes.length > 1
      ? blocksWithNotes.map((block) =>
        `### ${block.title} · ${new Date(block.startedAt).toLocaleString('zh-TW')}\n\n${block.notes}`,
      ).join('\n\n')
      : blocksWithNotes[0]?.notes ?? null
    const updated: WorkBlock = { ...first, ...segmentBounds(segments), segments, notes, updatedAt: new Date().toISOString() }
    const store = transaction.objectStore('workBlocks')
    store.put(updated)
    const changes: WorkBlockChange[] = [{
      entity: 'workBlock',
      action: 'update',
      recordId: first.id,
      payload: { ...segmentBounds(segments), segments, notes: notes ?? '' },
    }]
    for (const block of blocks.slice(1)) {
      store.delete(block.id)
      changes.push({ entity: 'workBlock', action: 'delete', recordId: block.id })
    }
    await queueBatch(transaction, first.id, changes)
    return updated
  })
}

export async function splitLocalWorkBlock(id: string, boundary: number): Promise<WorkBlock> {
  return withStores('readwrite', async (transaction) => {
    const raw = await readRawSnapshot(transaction)
    const block = findBlock(raw, id)
    if (!Number.isInteger(boundary) || boundary < 1 || boundary >= block.segments.length) {
      throw new Error('請選擇有效的計時片段邊界。')
    }
    const before = block.segments.slice(0, boundary)
    const after = block.segments.slice(boundary)
    const first = { ...block, ...segmentBounds(before), segments: before, updatedAt: new Date().toISOString() }
    const second = newBlock(
      { ...blockPayload(block), ...segmentBounds(after), segments: after, notes: '' },
      raw.tags,
    )
    const store = transaction.objectStore('workBlocks')
    store.put(first)
    store.add(second)
    await queueBatch(transaction, id, [
      { entity: 'workBlock', action: 'update', recordId: id, payload: { ...segmentBounds(before), segments: before } },
      { entity: 'workBlock', action: 'create', recordId: second.id, payload: blockPayload(second) },
    ])
    return second
  })
}

export async function commitLocalTracking(
  key: string,
  expectedRevision: string | null,
  next: TrackingSession | null,
  options: { block?: WorkBlockPayload; group?: WorkBlockGroupPayload; clearKeys?: string[]; prefillFromGroup?: boolean } = {},
): Promise<{ block: WorkBlock | null; session: TrackingSession | null }> {
  return withStores('readwrite', async (transaction) => {
    const metadata = transaction.objectStore('metadata')
    const current = await requestToPromise<MetadataRecord<TrackingSession> | undefined>(metadata.get(key))
    if ((current?.value.revision ?? null) !== expectedRevision) {
      throw new Error('追蹤已在另一個視窗更新，請重試。')
    }
    const changes: WorkBlockChange[] = []
    let saved: WorkBlock | null = null
    if (options.group || options.block || options.prefillFromGroup) {
      const raw = await readRawSnapshot(transaction)
      if (options.group) {
        const group = newGroup(options.group, raw.tags)
        transaction.objectStore('workBlockGroups').add(group)
        raw.workBlockGroups.push(group)
        changes.push(groupCreate(group))
      }
      const activeGroup = current?.value.groupId
      const removedGroup = activeGroup && !raw.workBlockGroups.some((group) => group.id === activeGroup) &&
        await requestToPromise<MetadataRecord<PeerState> | undefined>(metadata.get(peerKey))
      if (removedGroup && next?.groupId === activeGroup) next = { ...next, groupId: null }
      if (options.block) {
        const block = removedGroup && options.block.groupId === activeGroup ? { ...options.block, groupId: null } : options.block
        assertGroupExists(raw, block.groupId)
        saved = newBlock(block, raw.tags)
        transaction.objectStore('workBlocks').add(saved)
        changes.push({ entity: 'workBlock', action: 'create', recordId: saved.id, payload: blockPayload(saved) })
      }
      if (next && options.prefillFromGroup && next.groupId) {
        const group = assertGroupExists(raw, next.groupId)!
        next = {
          ...next,
          draft: {
            title: group.title,
            notes: '',
            tagIds: resolveTags(raw.tags, group.tags.map((tag) => tag.id)).map((tag) => tag.id),
          },
        }
      }
    }
    if (next) {
      metadata.put({ key, value: next })
    } else {
      metadata.delete(key)
    }
    for (const legacyKey of options.clearKeys ?? []) metadata.delete(legacyKey)
    if (changes.length) await queueBatch(transaction, changes[0].recordId, changes)
    return { block: saved, session: next }
  })
}

export async function createLocalTag(payload: TagPayload): Promise<Tag> {
  return withStores('readwrite', async (transaction) => {
    const raw = await readRawSnapshot(transaction)
    const name = requiredTagName(payload.name)
    const color = validTagColor(payload.color)
    assertUniqueTagName(raw.tags, name)
    const now = new Date().toISOString()
    const record: Tag = {
      id: payload.id ?? crypto.randomUUID(), name, color, createdAt: now, updatedAt: now, _count: { workBlocks: 0 },
    }
    transaction.objectStore('tags').add(record)
    await queueOperation(transaction, 'tag', 'create', record.id, { name, color })
    return record
  })
}

export async function updateLocalTag(id: string, payload: Partial<TagPayload>): Promise<Tag> {
  return withStores('readwrite', async (transaction) => {
    const raw = await readRawSnapshot(transaction)
    const current = raw.tags.find((tag) => tag.id === id)
    if (!current) throw new Error('標籤不存在。')
    const changes = {
      ...(payload.name === undefined ? {} : { name: requiredTagName(payload.name) }),
      ...(payload.color === undefined ? {} : { color: validTagColor(payload.color) }),
    }
    const updated = { ...current, ...changes, updatedAt: new Date().toISOString() }
    assertUniqueTagName(raw.tags, updated.name, id)
    transaction.objectStore('tags').put(updated)
    await queueOperation(transaction, 'tag', 'update', id, changes)
    return updated
  })
}

export async function deleteLocalTag(id: string): Promise<void> {
  await withStores('readwrite', async (transaction) => {
    const raw = await readRawSnapshot(transaction)
    for (const storeName of ['workBlocks', 'workBlockGroups'] as const) {
      const store = transaction.objectStore(storeName)
      for (const record of raw[storeName]) {
        if (record.tags.some((tag) => tag.id === id)) {
          store.put({
            ...record,
            tags: record.tags.filter((tag) => tag.id !== id),
            updatedAt: new Date().toISOString(),
          })
        }
      }
    }
    transaction.objectStore('tags').delete(id)
    await queueOperation(transaction, 'tag', 'delete', id)
  })
}

export async function syncLocalData(): Promise<SyncOutcome> {
  activeSync ??= (navigator.locks ? navigator.locks.request(dbName, performSync) : performSync())
    .finally(() => { activeSync = null })
  return activeSync
}

export async function getMetadata<T>(key: string): Promise<T | null> {
  return withStores('readonly', async (transaction) => {
    const record = await requestToPromise<MetadataRecord<T> | undefined>(
      transaction.objectStore('metadata').get(key),
    )
    return record?.value ?? null
  }, ['metadata'])
}

export async function setMetadata<T>(key: string, value: T): Promise<void> {
  await withStores('readwrite', (transaction) => {
    transaction.objectStore('metadata').put({ key, value })
  }, ['metadata'])
}

async function performSync(): Promise<SyncOutcome> {
  const before = await withStores('readonly', readRawSnapshot)
  try {
    if (await withStores('readonly', (transaction) => hasPeerConfiguration(transaction.objectStore('metadata')), ['metadata'])) {
      throw new Error('裝置同步啟用中。')
    }
    const operations = [...before.operations].sort(compareOperations)
    const response = await syncOperations(operations)
    if (!Array.isArray(response.workBlockGroups)) throw new Error('同步伺服器尚未支援區塊組。')
    const appliedIds = new Set(response.results
      .filter((result) => result.status === 'applied').map((result) => result.operationId))
    const failed = response.results.filter((result) => result.status === 'failed')
    await withStores('readwrite', async (transaction) => {
      if (await hasPeerConfiguration(transaction.objectStore('metadata'))) throw new Error('裝置同步啟用中。')
      const raw = await readRawSnapshot(transaction)
      const pending = raw.operations.filter((operation) => !appliedIds.has(operation.operationId))
      const changes = pending.flatMap<Pick<WorkBlockChange, 'recordId'> & { entity: string }>((operation) => operation.entity === 'workBlockBatch'
        ? (operation.payload?.changes as WorkBlockChange[] | undefined) ?? []
        : [{ entity: operation.entity, recordId: operation.recordId }])
      const pendingIds = (entity: 'tag' | 'workBlock' | 'workBlockGroup') =>
        new Set(changes.filter((change) => change.entity === entity).map((change) => change.recordId))
      for (const id of appliedIds) transaction.objectStore('syncOperations').delete(id)
      mergeRemoteRecords(transaction.objectStore('tags'), raw.tags, response.tags, pendingIds('tag'))
      mergeRemoteRecords(transaction.objectStore('workBlocks'), raw.workBlocks,
        response.workBlocks.map(normalizeStoredBlock), pendingIds('workBlock'))
      mergeRemoteRecords(transaction.objectStore('workBlockGroups'), raw.workBlockGroups,
        response.workBlockGroups, pendingIds('workBlockGroup'))
      const metadata = transaction.objectStore('metadata')
      const counter = await requestToPromise<MetadataRecord<number> | undefined>(metadata.get(syncSequenceKey))
      metadata.put({ key: syncSequenceKey, value: (counter?.value ?? 0) + 1 })
    })
    const snapshot = await loadLocalData()
    return {
      status: failed.length ? 'failed' : 'synced',
      snapshot,
      pendingCount: snapshot.pendingCount,
      failedCount: failed.length,
      error: failed[0]?.message,
    }
  } catch (error: unknown) {
    const snapshot = await loadLocalData()
    return {
      status: 'offline', snapshot, pendingCount: snapshot.pendingCount, failedCount: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function hasPeerConfiguration(metadata: IDBObjectStore): Promise<boolean> {
  const values = await Promise.all([peerKey, peerListenerKey, peerConnectorKey, peerReservationKey]
    .map((key) => requestToPromise<MetadataRecord | undefined>(metadata.get(key))))
  return values.some((record) => Boolean(record?.value))
}

function mergeRemoteRecords<T extends { id: string }>(
  store: IDBObjectStore,
  local: T[],
  remote: T[],
  pending: Set<string>,
): void {
  const remoteIds = new Set(remote.map((record) => record.id))
  for (const record of remote) {
    if (!pending.has(record.id)) store.put(record)
  }
  for (const record of local) {
    if (!pending.has(record.id) && !remoteIds.has(record.id)) store.delete(record.id)
  }
}

async function readRawSnapshot(transaction: IDBTransaction): Promise<RawSnapshot> {
  const [workBlocks, workBlockGroups, tags, operations] = await Promise.all([
    requestToPromise<WorkBlock[]>(transaction.objectStore('workBlocks').getAll()),
    requestToPromise<WorkBlockGroup[]>(transaction.objectStore('workBlockGroups').getAll()),
    requestToPromise<Tag[]>(transaction.objectStore('tags').getAll()),
    requestToPromise<SyncOperation[]>(transaction.objectStore('syncOperations').getAll()),
  ])
  return { workBlocks: workBlocks.map(normalizeStoredBlock), workBlockGroups, tags, operations }
}

function normalizeStoredBlock(block: WorkBlock): WorkBlock {
  const { startedAt, endedAt } = block
  return { ...block, groupId: block.groupId ?? null, segments: block.segments ?? [{ startedAt, endedAt }] }
}

function toLocalSnapshot(raw: RawSnapshot): LocalDataSnapshot {
  const tagsById = new Map(raw.tags.map((tag) => [tag.id, tag]))
  const resolve = <T extends { tags: Tag[] }>(record: T): T => ({
    ...record,
    tags: record.tags.flatMap((tag) => {
      const current = tagsById.get(tag.id)
      return current ? [current] : []
    }),
  })
  const workBlocks = raw.workBlocks.map(resolve).sort(compareWorkBlocks)
  const workBlockGroups = raw.workBlockGroups.map(resolve).sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  const tags = raw.tags.map((tag) => ({
    ...tag,
    _count: { workBlocks: workBlocks.filter((block) => block.tags.some((item) => item.id === tag.id)).length },
  })).sort((left, right) => left.name.localeCompare(right.name))
  return { workBlocks, workBlockGroups, tags, pendingCount: raw.operations.length }
}

export function normalizeTimeSegments(segments: TimeSegment[]): TimeSegment[] {
  if (segments.length === 0) throw new Error('請保留至少一個計時片段。')
  const normalized = segments.map(({ startedAt, endedAt }) => {
    const start = new Date(startedAt)
    const end = new Date(endedAt)
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) throw new Error('時間格式不正確。')
    if (end <= start) throw new Error('結束時間須晚於開始時間。')
    return { startedAt: start.toISOString(), endedAt: end.toISOString() }
  }).sort((left, right) => left.startedAt.localeCompare(right.startedAt))
  if (normalized.some((segment, index) => index > 0 && normalized[index - 1].endedAt > segment.startedAt)) {
    throw new Error('計時片段不可重疊。')
  }
  return normalized
}

function segmentBounds(segments: TimeSegment[]): TimeSegment {
  return { startedAt: segments[0].startedAt, endedAt: segments[segments.length - 1].endedAt }
}

function newBlock(payload: WorkBlockPayload, tags: Tag[]): WorkBlock {
  const segments = normalizeTimeSegments(payload.segments ?? [
    { startedAt: payload.startedAt, endedAt: payload.endedAt },
  ])
  const now = new Date().toISOString()
  return {
    id: payload.id ?? crypto.randomUUID(),
    title: requiredTitle(payload.title),
    notes: optionalNotes(payload.notes),
    ...segmentBounds(segments),
    segments,
    groupId: payload.groupId ?? null,
    tags: resolveTags(tags, payload.tagIds ?? []),
    createdAt: now,
    updatedAt: now,
  }
}

function newGroup(payload: WorkBlockGroupPayload, tags: Tag[]): WorkBlockGroup {
  const now = new Date().toISOString()
  return {
    id: payload.id ?? crypto.randomUUID(),
    title: requiredTitle(payload.title),
    notes: optionalNotes(payload.notes),
    tags: resolveTags(tags, payload.tagIds ?? []),
    createdAt: now,
    updatedAt: now,
  }
}

function blockPayload(block: WorkBlock): Omit<WorkBlockPayload, 'id'> {
  return {
    title: block.title,
    notes: block.notes ?? '',
    startedAt: block.startedAt,
    endedAt: block.endedAt,
    groupId: block.groupId,
    segments: block.segments,
    tagIds: block.tags.map((tag) => tag.id),
  }
}

function groupCreate(group: WorkBlockGroup): WorkBlockChange {
  return {
    entity: 'workBlockGroup',
    action: 'create',
    recordId: group.id,
    payload: { title: group.title, notes: group.notes ?? '', tagIds: group.tags.map((tag) => tag.id) },
  }
}

function assertGroupExists(raw: RawSnapshot, id: string | null | undefined): WorkBlockGroup | undefined {
  if (!id) return undefined
  const group = raw.workBlockGroups.find((item) => item.id === id)
  if (!group) throw new Error('區塊組不存在。')
  return group
}

function findBlock(raw: RawSnapshot, id: string): WorkBlock {
  const block = raw.workBlocks.find((item) => item.id === id)
  if (!block) throw new Error('時間區塊不存在。')
  return block
}

function selectedUngroupedBlocks(raw: RawSnapshot, blockIds: string[]): WorkBlock[] {
  const blocks = [...new Set(blockIds)].map((id) => findBlock(raw, id))
  if (!blocks.length) throw new Error('請選擇至少一個區塊。')
  if (blocks.some((block) => block.groupId !== null)) throw new Error('請選擇尚未歸組的區塊。')
  return blocks
}

function assignBlocks(transaction: IDBTransaction, blocks: WorkBlock[], groupId: string): WorkBlockChange[] {
  const store = transaction.objectStore('workBlocks')
  const updatedAt = new Date().toISOString()
  return blocks.map((block) => {
    store.put({ ...block, groupId, updatedAt })
    return { entity: 'workBlock', action: 'update', recordId: block.id, payload: { groupId } }
  })
}

function requiredTitle(title: string): string {
  const normalized = title.trim()
  if (!normalized) throw new Error('標題不可為空。')
  return normalized
}

function optionalNotes(notes?: string): string | null {
  return notes?.trim() || null
}

function requiredTagName(name: string): string {
  const normalized = name.trim()
  if (!normalized) throw new Error('標籤名稱不可為空。')
  return normalized
}

function validTagColor(color: string): string {
  if (!/^#(?:[0-9a-fA-F]{3}){1,2}$/.test(color)) throw new Error('標籤顏色格式不正確。')
  return color
}

function resolveTags(tags: Tag[], tagIds: string[]): Tag[] {
  const tagMap = new Map(tags.map((tag) => [tag.id, tag]))
  return [...new Set(tagIds)].map((id) => tagMap.get(id)).filter((tag): tag is Tag => Boolean(tag))
}

function assertUniqueTagName(tags: Tag[], name: string, ignoreId?: string): void {
  if (tags.some((tag) => tag.id !== ignoreId && tag.name.trim().toLowerCase() === name.toLowerCase())) {
    throw new Error('標籤名稱已存在。')
  }
}

function queueBatch(transaction: IDBTransaction, recordId: string, changes: WorkBlockChange[]): Promise<void> {
  return queueOperation(transaction, 'workBlockBatch', 'update', recordId, { changes })
}

async function queueOperation(
  transaction: IDBTransaction,
  entity: SyncEntity,
  action: SyncOperation['action'],
  recordId: string,
  payload?: SyncPayload,
): Promise<void> {
  const metadata = transaction.objectStore('metadata')
  const counter = await requestToPromise<MetadataRecord<number> | undefined>(metadata.get(syncSequenceKey))
  const sequence = (counter?.value ?? 0) + 1
  const queuedAt = new Date().toISOString()
  metadata.put({ key: syncSequenceKey, value: sequence })
  const peer = await requestToPromise<MetadataRecord<PeerState> | undefined>(metadata.get(peerKey))
  if (peer) {
    const next = await peerSnapshotInTransaction(transaction, String(sequence), peer.value.optimistic.tombstones, peer.value.optimistic.versions)
    const changes = snapshotChanges(peer.value.optimistic, next)
    if (changes.length) {
      const operation: PeerOperation = { id: crypto.randomUUID(), changes }
      if (peerJsonBytes(operation) > peerOperationBytes) throw new Error('本次變更過大，請分批儲存。')
      const appliedOptimistic = applyPeerOperation(peer.value.optimistic, operation)
      if (appliedOptimistic.conflict) throw new Error(appliedOptimistic.conflict.label)
      next.versions = appliedOptimistic.snapshot.versions
      next.tombstones = appliedOptimistic.snapshot.tombstones
      if (peer.value.role === 'listener') {
        peer.value.canonical = appliedOptimistic.snapshot
        peer.value.journal.push({ kind: 'applied', operation })
      } else {
        peer.value.pending.push(operation)
      }
      peer.value.optimistic = next
      metadata.put({ key: peerKey, value: peer.value })
    }
    return
  }
  transaction.objectStore('syncOperations').add({
    operationId: `${queuedAt}-${crypto.randomUUID()}`, entity, action, recordId, payload, queuedAt, sequence,
  } satisfies SyncOperation)
}

function compareOperations(left: SyncOperation, right: SyncOperation): number {
  return (left.sequence ?? 0) - (right.sequence ?? 0)
    || left.queuedAt.localeCompare(right.queuedAt)
    || left.operationId.localeCompare(right.operationId)
}

function compareWorkBlocks(left: WorkBlock, right: WorkBlock): number {
  return left.startedAt.localeCompare(right.startedAt)
    || left.createdAt.localeCompare(right.createdAt)
    || left.id.localeCompare(right.id)
}

async function withStores<T>(
  mode: IDBTransactionMode,
  process: (transaction: IDBTransaction) => T | Promise<T>,
  names = storeNames,
  bypassPeerGate = false,
): Promise<T> {
  const db = await openDatabase()
  const transaction = db.transaction(names, mode)
  const done = transactionDone(transaction)
  try {
    if (mode === 'readwrite' && names === storeNames && !bypassPeerGate) {
      const reserved = await requestToPromise<MetadataRecord<unknown> | undefined>(transaction.objectStore('metadata').get(peerReservationKey))
      if (reserved) throw new Error('同步設定進行中，請稍後再修改資料。')
    }
    const result = await process(transaction)
    await done
    return result
  } catch (error: unknown) {
    try {
      transaction.abort()
    } catch {
      // The storage error may already have aborted the transaction.
    }
    await done.catch(() => undefined)
    throw error
  }
}

function openDatabase(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, dbVersion)
    request.onupgradeneeded = () => {
      const db = request.result
      for (const name of storeNames) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, {
            keyPath: name === 'metadata' ? 'key' : name === 'syncOperations' ? 'operationId' : 'id',
          })
        }
      }
    }
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close()
        dbPromise = null
      }
      resolve(request.result)
    }
    request.onerror = () => {
      dbPromise = null
      reject(request.error ?? new Error('無法開啟本機資料庫。'))
    }
  })
  return dbPromise
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('本機資料庫讀取失敗。'))
  })
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error ?? new Error('本機資料庫交易中止。'))
  })
}

async function peerSnapshotInTransaction(transaction: IDBTransaction, revision?: string, tombstones: string[] = [], versions?: Record<string, string>): Promise<PeerSnapshot> {
  const raw = await readRawSnapshot(transaction)
  const counter = revision ?? String((await requestToPromise<MetadataRecord<number> | undefined>(transaction.objectStore('metadata').get(syncSequenceKey)))?.value ?? 0)
  const deleted = new Set(tombstones)
  for (const operation of versions ? [] : [...raw.operations].sort(compareOperations)) {
    const changes = operation.entity === 'workBlockBatch'
      ? (operation.payload?.changes as WorkBlockChange[] | undefined) ?? []
      : [operation]
    for (const change of changes) {
      const collection = change.entity === 'tag' ? 'tags' : change.entity === 'workBlock' ? 'workBlocks' : change.entity === 'workBlockGroup' ? 'workBlockGroups' : null
      if (!collection) continue
      const key = `${collection}:${change.recordId}`
      if (change.action === 'delete') deleted.add(key)
      else if (change.action === 'create') deleted.delete(key)
    }
  }
  return { revision: counter, workBlocks: raw.workBlocks, workBlockGroups: raw.workBlockGroups, tags: raw.tags, tombstones: [...deleted], versions: { ...versions } }
}

function writePeerSnapshot(transaction: IDBTransaction, snapshot: PeerSnapshot): void {
  const error = validatePeerSnapshot(snapshot)
  if (error) throw new Error(error)
  for (const name of ['tags', 'workBlockGroups', 'workBlocks'] as const) {
    const store = transaction.objectStore(name)
    store.clear()
    for (const record of snapshot[name]) store.put(record)
  }
}

export async function getPeerState(): Promise<PeerState | null> {
  return getMetadata<PeerState>(peerKey)
}

export async function getPeerSnapshot(): Promise<PeerSnapshot> {
  return withStores('readonly', async (transaction) => {
    const state = await requestToPromise<MetadataRecord<PeerState> | undefined>(transaction.objectStore('metadata').get(peerKey))
    return peerSnapshotInTransaction(transaction, undefined, state?.value.optimistic.tombstones, state?.value.optimistic.versions)
  })
}

export async function reservePeerBootstrap(expectedRevision: string, staging: unknown): Promise<boolean> {
  return withStores('readwrite', async (transaction) => {
    const metadata = transaction.objectStore('metadata')
    const existing = await requestToPromise<MetadataRecord<unknown> | undefined>(metadata.get(peerReservationKey))
    if (existing) throw new Error('已有尚未完成的同步設定。')
    const snapshot = await peerSnapshotInTransaction(transaction)
    if (snapshot.revision !== expectedRevision) return false
    metadata.put({ key: peerReservationKey, value: staging })
    return true
  }, storeNames, true)
}

export async function releasePeerBootstrap(id: string): Promise<void> {
  await withStores('readwrite', async (transaction) => {
    const metadata = transaction.objectStore('metadata')
    const pending = await requestToPromise<MetadataRecord<{ request?: { id?: string } }> | undefined>(metadata.get(peerReservationKey))
    if (pending?.value.request?.id === id) metadata.delete(peerReservationKey)
  }, storeNames, true)
}

export async function getCompletedPeerBootstrap(id: string): Promise<PeerSnapshot | null> {
  const receipts = await getMetadata<Record<string, PeerSnapshot>>(peerReceiptsKey)
  return receipts && Object.hasOwn(receipts, id) ? receipts[id] : null
}

export async function commitPeerBootstrap(options: { role: 'listener' | 'connector'; bind?: string; address?: string; bootstrapId: string; expectedRevision: string; merged: PeerSnapshot }): Promise<PeerSnapshot | null> {
  return withStores('readwrite', async (transaction) => {
    const metadata = transaction.objectStore('metadata')
    if (!/^[0-9a-f-]{36}$/i.test(options.bootstrapId)) throw new Error('同步識別碼格式錯誤。')
    const receipts = (await requestToPromise<MetadataRecord<Record<string, PeerSnapshot>> | undefined>(metadata.get(peerReceiptsKey)))?.value ?? {}
    if (Object.hasOwn(receipts, options.bootstrapId)) return receipts[options.bootstrapId]
    const reservation = await requestToPromise<MetadataRecord<{ request?: { id?: string } }> | undefined>(metadata.get(peerReservationKey))
    if (options.role === 'connector' && reservation?.value.request?.id !== options.bootstrapId) throw new Error('同步設定不符。')
    if (options.role === 'listener' && reservation) throw new Error('同步設定進行中。')
    const current = await peerSnapshotInTransaction(transaction)
    if (current.revision !== options.expectedRevision) return null
    const previous = await requestToPromise<MetadataRecord<PeerState> | undefined>(metadata.get(peerKey))
    if (previous) throw new Error('對等同步已啟用。')
    writePeerSnapshot(transaction, options.merged)
    const revision = Number(current.revision) + 1
    metadata.put({ key: syncSequenceKey, value: revision })
    const merged = { ...options.merged, revision: String(revision) }
    const state: PeerState = {
      role: options.role, bind: options.bind, address: options.address, bootstrapId: options.bootstrapId,
      canonical: merged, optimistic: merged, pending: [], conflicts: [], receipts: {}, journal: [], cursor: 0,
    }
    receipts[options.bootstrapId] = merged
    metadata.put({ key: peerKey, value: state })
    metadata.put({ key: peerReceiptsKey, value: receipts })
    metadata.delete(peerReservationKey)
    return merged
  }, storeNames, true)
}

export async function preparePeerExchange(): Promise<PeerExchangeRequest> {
  const state = await getPeerState()
  if (!state || state.role !== 'connector') throw new Error('未設定連線端。')
  return { bootstrapId: state.bootstrapId, cursor: state.cursor, operations: takePeerPage(state.pending, 100) }
}

function takePeerPage<Item>(items: Item[], count: number): Item[] {
  let bytes = 0
  const page: Item[] = []
  for (const item of items.slice(0, count)) {
    bytes += peerJsonBytes(item) + 1
    if (bytes > peerPageBytes) {
      if (page.length === 0) throw new Error('同步資料超過單次傳輸大小。')
      break
    }
    page.push(item)
  }
  return page
}

export async function handlePeerExchange(request: PeerExchangeRequest): Promise<PeerExchangeResponse> {
  return withStores('readwrite', async (transaction) => {
    const metadata = transaction.objectStore('metadata')
    const state = (await requestToPromise<MetadataRecord<PeerState> | undefined>(metadata.get(peerKey)))?.value
    if (!state || state.role !== 'listener') throw new Error('未設定接聽端。')
    if (!request || request.bootstrapId !== state.bootstrapId || !Number.isSafeInteger(request.cursor) ||
      request.cursor < 0 || request.cursor > state.journal.length || !Array.isArray(request.operations) || request.operations.length > 100) {
      throw new Error('同步資料格式錯誤。')
    }
    const previousLength = state.journal.length
    const previousSnapshot = state.canonical
    for (const operation of request.operations) {
      if (!operation || typeof operation.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(operation.id) ||
        !Array.isArray(operation.changes) || !operation.changes.length || operation.changes.length > 10000 ||
        peerJsonBytes(operation) > peerOperationBytes) throw new Error('同步操作格式錯誤。')
      if (Object.hasOwn(state.receipts, operation.id)) continue
      const applied = applyPeerOperation(state.canonical, operation)
      state.canonical = applied.snapshot
      if (applied.conflict) {
        const conflict = { ...applied.conflict, local: conflictRecords(state.canonical, operation.changes) }
        state.conflicts.push(conflict)
        state.journal.push({ kind: 'conflict', conflict })
      } else {
        state.journal.push({ kind: 'applied', operation })
      }
      state.receipts[operation.id] = state.journal.length
    }
    if (state.journal.length !== previousLength) {
      state.optimistic = state.canonical
      if (state.canonical !== previousSnapshot) writePeerSnapshot(transaction, state.canonical)
      metadata.put({ key: peerKey, value: state })
    }
    const entries = takePeerPage(state.journal.slice(request.cursor, request.cursor + 500), 500)
    const cursor = request.cursor + entries.length
    const acknowledged = request.operations.filter((operation) => state.receipts[operation.id] <= cursor).map((operation) => operation.id)
    return { bootstrapId: state.bootstrapId, cursor, entries, acknowledged, hasMore: cursor < state.journal.length }
  })
}

export async function applyPeerExchange(response: PeerExchangeResponse): Promise<void> {
  await withStores('readwrite', async (transaction) => {
    const metadata = transaction.objectStore('metadata')
    const state = (await requestToPromise<MetadataRecord<PeerState> | undefined>(metadata.get(peerKey)))?.value
    if (!state || state.role !== 'connector') throw new Error('未設定連線端。')
    if (!response || response.bootstrapId !== state.bootstrapId || !Array.isArray(response.entries) ||
      !Array.isArray(response.acknowledged) || response.acknowledged.some((id) => typeof id !== 'string') ||
      response.cursor !== state.cursor + response.entries.length) throw new Error('同步回應格式錯誤。')
    if (!response.entries.length && !response.acknowledged.length) return
    let canonical = state.canonical
    const conflicts = new Map(state.conflicts.map((conflict) => [conflict.id, conflict]))
    for (const entry of response.entries) {
      if (entry.kind === 'conflict') {
        conflicts.set(entry.conflict.id, entry.conflict)
        continue
      }
      if (entry.kind === 'resolved') conflicts.delete(entry.id)
      else if (entry.kind !== 'applied') throw new Error('同步回應格式錯誤。')
      if (entry.operation) {
        const applied = applyPeerOperation(canonical, entry.operation)
        if (applied.conflict) throw new Error('同步紀錄不一致，請重試。')
        canonical = applied.snapshot
      }
    }
    state.canonical = canonical
    state.cursor = response.cursor
    let optimistic = canonical
    const acknowledged = new Set(response.acknowledged)
    const pending = state.pending.filter((operation) => !acknowledged.has(operation.id))
    for (const operation of pending) {
      const applied = applyPeerOperation(optimistic, operation)
      if (!applied.conflict) optimistic = applied.snapshot
    }
    state.conflicts = [...conflicts.values()]
    state.pending = pending
    state.optimistic = optimistic
    writePeerSnapshot(transaction, optimistic)
    metadata.put({ key: peerKey, value: state })
  })
}

export async function listPeerConflicts(): Promise<PeerConflict[]> {
  return (await getPeerState())?.conflicts ?? []
}

function conflictRecords(snapshot: PeerSnapshot, changes: PeerChange[]): (PeerRecord | null)[] {
  return changes.flatMap((change) => {
    const current = snapshot[change.collection].find((record) => record.id === change.id) ?? null
    const tag = change.collection === 'tags' ? change.after as Tag | null : null
    const existing = tag && snapshot.tags.find((item) => item.id !== tag.id && item.name.trim().toLowerCase() === tag.name.trim().toLowerCase())
    if (!existing) return [current]
    return current ? [current, existing] : [existing]
  })
}

function replacePeerTagReferences(snapshot: PeerSnapshot, removedId: string, replacement?: Tag) {
  for (const record of [...snapshot.workBlocks, ...snapshot.workBlockGroups]) {
    const tags = new Map(record.tags.map((tag) => [tag.id, tag]))
    if (!tags.delete(removedId)) continue
    if (replacement) tags.set(replacement.id, replacement)
    record.tags = [...tags.values()]
  }
}

function resolveRemoteChanges(base: PeerSnapshot, changes: PeerChange[]): PeerOperation {
  const proposed = structuredClone(base)
  for (const { collection, id, after } of changes) {
    const records = proposed[collection] as PeerRecord[]
    const index = records.findIndex((record) => record.id === id)
    if (index >= 0) records.splice(index, 1)
    if (after) records.push(after)
  }
  for (const change of changes) {
    if (change.collection === 'workBlockGroups' && !change.after) {
      for (const block of proposed.workBlocks) {
        if (block.groupId === change.id) block.groupId = null
      }
    }
    if (change.collection !== 'tags') continue
    if (!change.after) {
      replacePeerTagReferences(proposed, change.id)
      continue
    }
    const tag = change.after as Tag
    const duplicate = proposed.tags.find((item) => item.id !== tag.id && item.name.trim().toLowerCase() === tag.name.trim().toLowerCase())
    if (!duplicate) continue
    proposed.tags = proposed.tags.filter((item) => item.id !== duplicate.id)
    replacePeerTagReferences(proposed, duplicate.id, tag)
  }
  return { id: crypto.randomUUID(), changes: snapshotChanges(base, proposed) }
}

export async function resolvePeerConflict(id: string, choice: 'local' | 'remote'): Promise<void> {
  const resolved = await withStores('readwrite', async (transaction) => {
    const metadata = transaction.objectStore('metadata')
    const state = (await requestToPromise<MetadataRecord<PeerState> | undefined>(metadata.get(peerKey)))?.value
    const conflict = state?.conflicts.find((item) => item.id === id)
    if (state?.role !== 'listener' || !conflict || !Array.isArray(conflict.remote)) throw new Error('衝突不存在。')
    let operation: PeerOperation | undefined
    if (choice === 'remote') {
      const changes = conflict.remote as PeerChange[]
      const current = conflictRecords(state.canonical, changes)
      const shown = conflict.local as (PeerRecord | null)[]
      if (current.length !== shown.length || current.some((record, index) => comparable(record) !== comparable(shown[index]))) {
        conflict.local = current
        state.journal.push({ kind: 'conflict', conflict: { ...conflict } })
        metadata.put({ key: peerKey, value: state })
        return false
      }
      const replacement = resolveRemoteChanges(state.canonical, changes)
      if (peerJsonBytes(replacement) > peerPageBytes - 1024) throw new Error('本次變更過大，請分批儲存。')
      if (replacement.changes.length) {
        const applied = applyPeerOperation(state.canonical, replacement)
        if (applied.conflict) throw new Error(applied.conflict.label)
        state.optimistic = state.canonical = applied.snapshot
        writePeerSnapshot(transaction, applied.snapshot)
        operation = replacement
      }
    }
    state.conflicts = state.conflicts.filter((item) => item.id !== id)
    state.journal.push({ kind: 'resolved', id, operation })
    metadata.put({ key: peerKey, value: state })
    return true
  })
  if (!resolved) throw new Error('監聽端資料已更新，請核對兩邊版本後再選擇。')
}
