import { syncOperations } from './api'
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
  return withStores('readonly', async (transaction) => toLocalSnapshot(await readRawSnapshot(transaction)))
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
      if (options.block) {
        assertGroupExists(raw, options.block.groupId)
        saved = newBlock(options.block, raw.tags)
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

export async function removeMetadata(key: string): Promise<void> {
  await withStores('readwrite', (transaction) => {
    transaction.objectStore('metadata').delete(key)
  }, ['metadata'])
}

async function performSync(): Promise<SyncOutcome> {
  const before = await withStores('readonly', readRawSnapshot)
  try {
    const operations = [...before.operations].sort(compareOperations)
    const response = await syncOperations(operations)
    if (!Array.isArray(response.workBlockGroups)) throw new Error('同步伺服器尚未支援區塊組。')
    const appliedIds = new Set(response.results
      .filter((result) => result.status === 'applied').map((result) => result.operationId))
    const failed = response.results.filter((result) => result.status === 'failed')
    await withStores('readwrite', async (transaction) => {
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
  if (tags.some((tag) => tag.id !== ignoreId && tag.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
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
): Promise<T> {
  const db = await openDatabase()
  const transaction = db.transaction(names, mode)
  const done = transactionDone(transaction)
  try {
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
