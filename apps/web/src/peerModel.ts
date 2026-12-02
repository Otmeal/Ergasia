import type { Tag, WorkBlock, WorkBlockGroup } from './types'

export type PeerRecord = Tag | WorkBlock | WorkBlockGroup
export type PeerCollection = 'tags' | 'workBlocks' | 'workBlockGroups'
export type PeerSnapshot = {
  revision: string
  tags: Tag[]
  workBlocks: WorkBlock[]
  workBlockGroups: WorkBlockGroup[]
  tombstones: string[]
  versions: Record<string, string>
}
export type PeerChange = { collection: PeerCollection; id: string; before: PeerRecord | null; after: PeerRecord | null; beforeRevision: string }
export type PeerOperation = { id: string; changes: PeerChange[] }
export type PeerConflict = { id: string; kind: string; label: string; local: unknown; remote: unknown }
export type PeerBootstrapChoice = 'local' | 'remote' | 'delete' | { renameRemote: string }
const collections: PeerCollection[] = ['tags', 'workBlockGroups', 'workBlocks']
const key = (collection: PeerCollection, id: string) => `${collection}:${id}`
const name = (tag: Tag) => tag.name.trim().toLowerCase()

// Embedded tags and counts are display caches; property order must not affect equality.
export function comparable(record: PeerRecord | null, includeTimestamps = true): string {
  if (!record) return 'null'
  const timestamps = includeTimestamps ? [record.createdAt, record.updatedAt] : []
  if ('color' in record) return JSON.stringify(['tag', record.id, record.name, record.color, ...timestamps])
  const fields = [record.id, record.title, record.notes, record.tags.map((tag) => tag.id).sort()]
  if ('segments' in record) return JSON.stringify(['workBlock', ...fields, record.startedAt, record.endedAt, record.groupId, record.segments.map((segment) => [segment.startedAt, segment.endedAt]), ...timestamps])
  return JSON.stringify(['workBlockGroup', ...fields, ...timestamps])
}

function validChangeRecord(collection: PeerCollection, id: string, value: unknown): boolean {
  if (value === null) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.id !== id || typeof record.createdAt !== 'string' || typeof record.updatedAt !== 'string') return false
  if (collection === 'tags') return typeof record.name === 'string' && typeof record.color === 'string'
  if (typeof record.title !== 'string' || (record.notes !== null && typeof record.notes !== 'string') || !Array.isArray(record.tags) || record.tags.some((tag) => !tag || typeof tag.id !== 'string')) return false
  return collection !== 'workBlocks' || (typeof record.startedAt === 'string' && typeof record.endedAt === 'string' && (record.groupId === null || typeof record.groupId === 'string') && Array.isArray(record.segments) && record.segments.every((segment) => segment && typeof segment.startedAt === 'string' && typeof segment.endedAt === 'string'))
}

export function snapshotChanges(before: PeerSnapshot, after: PeerSnapshot): PeerChange[] {
  return collections.flatMap((collection) => {
    const left = new Map(before[collection].map((record) => [record.id, record]))
    const right = new Map(after[collection].map((record) => [record.id, record]))
    return [...new Set([...left.keys(), ...right.keys()])].flatMap((id) => {
      const a = left.get(id) ?? null
      const b = right.get(id) ?? null
      return comparable(a) === comparable(b) ? [] : [{ collection, id, before: a, after: b, beforeRevision: before.versions[key(collection, id)] ?? '0' }]
    })
  })
}

export function validatePeerSnapshot(snapshot: PeerSnapshot): string | null {
  if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.revision !== 'string' || !Array.isArray(snapshot.tombstones) || snapshot.tombstones.some((item) => typeof item !== 'string') || !snapshot.versions || typeof snapshot.versions !== 'object' || Array.isArray(snapshot.versions) || Object.values(snapshot.versions).some((value) => typeof value !== 'string')) return '同步資料格式錯誤。'
  for (const collection of collections) {
    if (!Array.isArray(snapshot[collection])) return '同步資料格式錯誤。'
    const ids: string[] = []
    for (const record of snapshot[collection]) {
      if (!record || typeof record !== 'object' || typeof record.id !== 'string' || !record.id || typeof record.createdAt !== 'string' || typeof record.updatedAt !== 'string') return '同步資料格式錯誤。'
      ids.push(record.id)
      if (collection === 'tags') {
        const tag = record as Tag
        if (typeof tag.name !== 'string' || !tag.name.trim() || typeof tag.color !== 'string' || !/^#(?:[0-9a-fA-F]{3}){1,2}$/.test(tag.color)) return '標籤格式錯誤。'
      } else {
        const item = record as WorkBlock | WorkBlockGroup
        if (typeof item.title !== 'string' || !item.title.trim() || (item.notes !== null && typeof item.notes !== 'string') || !Array.isArray(item.tags) || item.tags.some((tag) => !tag || typeof tag.id !== 'string')) return '區塊格式錯誤。'
        if (collection === 'workBlocks') {
          const block = item as WorkBlock
          if (typeof block.startedAt !== 'string' || typeof block.endedAt !== 'string' || (block.groupId !== null && typeof block.groupId !== 'string') || !Array.isArray(block.segments) || !block.segments.length || block.segments.some((segment, index) => !segment || typeof segment.startedAt !== 'string' || typeof segment.endedAt !== 'string' || !Number.isFinite(Date.parse(segment.startedAt)) || !Number.isFinite(Date.parse(segment.endedAt)) || Date.parse(segment.startedAt) >= Date.parse(segment.endedAt) || (index > 0 && Date.parse(block.segments[index - 1].endedAt) > Date.parse(segment.startedAt))) || Date.parse(block.startedAt) !== Date.parse(block.segments[0].startedAt) || Date.parse(block.endedAt) !== Date.parse(block.segments[block.segments.length - 1].endedAt)) return '時間區塊格式錯誤。'
        }
      }
    }
    if (new Set(ids).size !== ids.length || ids.some((id) => snapshot.tombstones.includes(key(collection, id)))) return '資料識別碼重複。'
  }
  if (new Set(snapshot.tags.map(name)).size !== snapshot.tags.length) return '標籤名稱重複。'
  const tags = new Set(snapshot.tags.map((tag) => tag.id))
  const groups = new Set(snapshot.workBlockGroups.map((group) => group.id))
  for (const record of [...snapshot.workBlocks, ...snapshot.workBlockGroups]) {
    if (record.tags.some((tag) => !tags.has(tag.id))) return '標籤參照不存在。'
    if ('groupId' in record && typeof record.groupId === 'string' && record.groupId && !groups.has(record.groupId)) return '區塊組參照不存在。'
  }
  return null
}

export function applyPeerOperation(snapshot: PeerSnapshot, operation: PeerOperation): { snapshot: PeerSnapshot; conflict?: PeerConflict } {
  if (!operation || typeof operation.id !== 'string' || !operation.id || !Array.isArray(operation.changes) || operation.changes.some((change) => !change || !collections.includes(change.collection) || typeof change.id !== 'string' || !change.id || typeof change.beforeRevision !== 'string' || !validChangeRecord(change.collection, change.id, change.before) || !validChangeRecord(change.collection, change.id, change.after))) throw new Error('操作格式錯誤。')
  const conflict = (reason: string) => ({ snapshot, conflict: { id: operation.id, kind: 'operation', label: reason, local: operation.changes.map((change) => (snapshot[change.collection] as PeerRecord[]).find((item) => item.id === change.id) ?? null), remote: operation.changes } })
  const next = structuredClone(snapshot)
  for (const change of operation.changes) {
    const records = next[change.collection] as PeerRecord[]
    const current = records.find((record) => record.id === change.id) ?? null
    if ((next.versions[key(change.collection, change.id)] ?? '0') !== change.beforeRevision || comparable(current) !== comparable(change.before)) return conflict('同一筆資料已於另一端修改。')
    const index = records.findIndex((record) => record.id === change.id)
    if (index >= 0) records.splice(index, 1)
    if (change.after) records.push(change.after)
    const tombstone = key(change.collection, change.id)
    next.tombstones = next.tombstones.filter((item) => item !== tombstone)
    if (!change.after) next.tombstones.push(tombstone)
    next.versions[tombstone] = operation.id
  }
  const invalid = validatePeerSnapshot(next)
  if (invalid) return conflict(invalid)
  next.revision = crypto.randomUUID()
  return { snapshot: next }
}

export function previewPeerBootstrap(local: PeerSnapshot, remote: PeerSnapshot, choices: Record<string, PeerBootstrapChoice> = {}): { snapshot: PeerSnapshot; conflicts: PeerConflict[] } {
  const invalid = validatePeerSnapshot(local) ?? validatePeerSnapshot(remote)
  if (invalid) throw new Error(invalid)
  if (!choices || typeof choices !== 'object' || Array.isArray(choices) || Object.values(choices).some((choice) => choice !== 'local' && choice !== 'remote' && choice !== 'delete' && (!choice || typeof choice !== 'object' || typeof choice.renameRemote !== 'string'))) throw new Error('合併選擇格式錯誤。')
  const result: PeerSnapshot = { revision: crypto.randomUUID(), tags: [], workBlocks: [], workBlockGroups: [], tombstones: [], versions: {} }
  const conflicts: PeerConflict[] = []
  const tagOrigins = new Map<string, 'local' | 'remote'>()
  for (const collection of collections) {
    const left = new Map(local[collection].map((record) => [record.id, record]))
    const right = new Map(remote[collection].map((record) => [record.id, record]))
    const ids = new Set([...left.keys(), ...right.keys(), ...local.tombstones.filter((item) => item.startsWith(`${collection}:`)).map((item) => item.slice(collection.length + 1)), ...remote.tombstones.filter((item) => item.startsWith(`${collection}:`)).map((item) => item.slice(collection.length + 1))])
    for (const id of ids) {
      const localValue = left.get(id) ?? null
      const remoteValue = right.get(id) ?? null
      const deletedLocal = local.tombstones.includes(key(collection, id))
      const deletedRemote = remote.tombstones.includes(key(collection, id))
      const conflict = (localValue && remoteValue && comparable(localValue, false) !== comparable(remoteValue, false)) || (localValue && deletedRemote) || (remoteValue && deletedLocal)
      const conflictId = key(collection, id)
      if (conflict && !choices[conflictId]) conflicts.push({ id: conflictId, kind: 'record', label: '資料不一致', local: localValue, remote: remoteValue })
      const choice = choices[conflictId]
      const selected = choice === 'delete' ? null : choice === 'local' ? localValue : choice === 'remote' ? remoteValue : localValue ?? remoteValue
      if (selected) {
        (result[collection] as PeerRecord[]).push(structuredClone(selected))
        if (collection === 'tags') tagOrigins.set(id, selected === remoteValue && selected !== localValue ? 'remote' : 'local')
      } else if (deletedLocal || deletedRemote || choice === 'delete' || (choice === 'local' && !localValue) || (choice === 'remote' && !remoteValue)) result.tombstones.push(conflictId)
    }
  }
  const remap = new Map<string, string>()
  const visited = new Set<string>()
  while (true) {
    const tags = [...result.tags].sort((a, b) => a.id.localeCompare(b.id))
    let pair: [Tag, Tag] | undefined
    for (let i = 0; i < tags.length && !pair; i++) {
      for (let j = i + 1; j < tags.length; j++) {
        const id = `tag-name:${tags[i].id}:${tags[j].id}`
        if (name(tags[i]) === name(tags[j]) && !visited.has(id)) { pair = [tags[i], tags[j]]; break }
      }
    }
    if (!pair) break
    const [first, second] = pair
    const id = `tag-name:${first.id}:${second.id}`
    visited.add(id)
    const localTag = tagOrigins.get(first.id) === 'remote' && tagOrigins.get(second.id) !== 'remote' ? second : first
    const remoteTag = localTag === first ? second : first
    const choice = choices[id]
    if (!choice) { conflicts.push({ id, kind: 'tag-name', label: '標籤名稱重複', local: localTag, remote: remoteTag }); continue }
    if (typeof choice === 'object') {
      const renamed = choice.renameRemote.trim()
      if (!renamed || result.tags.some((item) => item.id !== remoteTag.id && name(item) === renamed.toLowerCase())) {
        conflicts.push({ id, kind: 'tag-name', label: '新標籤名稱無效或重複', local: localTag, remote: remoteTag })
      } else remoteTag.name = renamed
      continue
    }
    const keep = choice === 'remote' ? remoteTag : localTag
    const removed = choice === 'delete' ? [first, second] : [keep === first ? second : first]
    for (const tag of removed) {
      result.tags = result.tags.filter((item) => item.id !== tag.id)
      result.tombstones.push(key('tags', tag.id))
      remap.set(tag.id, choice === 'delete' ? '' : keep.id)
    }
  }
  for (const tombstone of result.tombstones) {
    if (tombstone.startsWith('tags:') && !remap.has(tombstone.slice(5))) remap.set(tombstone.slice(5), '')
  }
  const resolveTag = (id: string): string => {
    const seen = new Set<string>()
    while (remap.has(id) && !seen.has(id)) { seen.add(id); id = remap.get(id)! }
    return id
  }
  for (const record of [...result.workBlocks, ...result.workBlockGroups]) {
    record.tags = [...new Set(record.tags.map((tag) => resolveTag(tag.id)))].flatMap((id) => {
      if (!id) return []
      const tag = result.tags.find((item) => item.id === id)
      if (!tag) throw new Error('合併後標籤參照不存在。')
      return [tag]
    })
    if ('groupId' in record && typeof record.groupId === 'string' && record.groupId && result.tombstones.includes(key('workBlockGroups', record.groupId))) record.groupId = null
  }
  const remainingConflicts = conflicts.filter((conflict) => {
    if (conflict.kind !== 'tag-name') return true
    const left = conflict.local as Tag
    const right = conflict.remote as Tag
    const currentLeft = result.tags.find((tag) => tag.id === left.id)
    const currentRight = result.tags.find((tag) => tag.id === right.id)
    return Boolean(currentLeft && currentRight && name(currentLeft) === name(currentRight))
  })
  if (!remainingConflicts.length) {
    const invalidResult = validatePeerSnapshot(result)
    if (invalidResult) throw new Error(invalidResult)
  }
  return { snapshot: result, conflicts: remainingConflicts }
}
