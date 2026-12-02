import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyPeerOperation, previewPeerBootstrap, snapshotChanges } from '../src/peerModel.ts'

const empty = () => ({ revision: '0', tags: [], workBlocks: [], workBlockGroups: [], tombstones: [], versions: {} })
const tag = (id, name) => ({ id, name, color: '#fff', createdAt: '2026-01-01', updatedAt: '2026-01-01' })

test('same-name bootstrap tags can merge or rename without mutating source', () => {
  const local = { ...empty(), tags: [tag('a', 'Task')] }
  const remote = { ...empty(), tags: [tag('b', 'task')] }
  const { conflicts } = previewPeerBootstrap(local, remote)
  assert.equal(conflicts.length, 1)
  const merged = previewPeerBootstrap(local, remote, { [conflicts[0].id]: 'local' })
  assert.deepEqual(merged.snapshot.tags.map((item) => item.id), ['a'])
  const renamed = previewPeerBootstrap(local, remote, { [conflicts[0].id]: { renameRemote: 'Other' } })
  assert.deepEqual(renamed.snapshot.tags.map((item) => item.name), ['Task', 'Other'])
  assert.equal(remote.tags[0].name, 'task')
})

test('versions detect a record changed and later restored', () => {
  const initial = empty()
  const created = { ...empty(), tags: [tag('a', 'Task')] }
  const original = snapshotChanges(initial, created)
  const first = applyPeerOperation(initial, { id: 'first', changes: original })
  const reverted = applyPeerOperation(first.snapshot, { id: 'second', changes: snapshotChanges(first.snapshot, initial) })
  assert.ok(applyPeerOperation(reverted.snapshot, { id: 'third', changes: original }).conflict)
})

test('rejected batches do not partially modify the snapshot', () => {
  const initial = { ...empty(), tags: [tag('a', 'Task')] }
  const proposed = { ...empty(), tags: [tag('a', 'Task'), tag('b', 'task')] }
  const result = applyPeerOperation(initial, { id: 'duplicate', changes: snapshotChanges(initial, proposed) })
  assert.ok(result.conflict)
  assert.deepEqual(result.snapshot, initial)
})

test('explicit deletion conflicts with a live record on bootstrap', () => {
  const local = { ...empty(), tombstones: ['tags:a'] }
  const remote = { ...empty(), tags: [tag('a', 'Task')] }
  const preview = previewPeerBootstrap(local, remote)
  assert.equal(preview.conflicts.length, 1)
  assert.deepEqual(previewPeerBootstrap(local, remote, { 'tags:a': 'local' }).snapshot.tags, [])
})

test('bootstrap compares fields deterministically and ignores timestamp-only differences', () => {
  const local = { ...empty(), tags: [tag('a', 'Task')] }
  const remote = { ...empty(), tags: [{ updatedAt: 'later', createdAt: 'later', color: '#fff', name: 'Task', id: 'a', _count: { workBlocks: 4 } }] }
  assert.equal(previewPeerBootstrap(local, remote).conflicts.length, 0)
  const changed = { ...remote, tags: [{ ...remote.tags[0], color: '#000' }] }
  assert.equal(previewPeerBootstrap(local, changed).conflicts.length, 1)
})

test('same-name choice follows the selected record source, even when IDs overlap', () => {
  const local = { ...empty(), tags: [tag('b', 'X'), tag('a', 'Y')] }
  const remote = { ...empty(), tags: [tag('a', 'X')] }
  const choices = { 'tags:a': 'remote' }
  const preview = previewPeerBootstrap(local, remote, choices)
  const nameConflict = preview.conflicts.find((item) => item.kind === 'tag-name')
  assert.equal(nameConflict.local.id, 'b')
  assert.equal(nameConflict.remote.id, 'a')
  const merged = previewPeerBootstrap(local, remote, { ...choices, [nameConflict.id]: 'local' }).snapshot
  assert.deepEqual(merged.tags.map((item) => item.id), ['b'])
  assert.ok(merged.tombstones.includes('tags:a'))
})

test('malformed operation is rejected without accessing an unknown collection', () => {
  assert.throws(() => applyPeerOperation(empty(), { id: 'bad', changes: [{ collection: 'bad', id: 'x', before: null, after: null, beforeRevision: '0' }] }), /操作格式錯誤/)
  assert.throws(() => applyPeerOperation(empty(), { id: 'bad', changes: [null] }), /操作格式錯誤/)
})

const block = (groupId = null, tags = []) => ({ id: 'w', title: 'Work', notes: null, groupId, tags, startedAt: '2026-01-01T01:00:00.000Z', endedAt: '2026-01-01T03:00:00.000Z', segments: [{ startedAt: '2026-01-01T01:00:00.000Z', endedAt: '2026-01-01T02:00:00.000Z' }, { startedAt: '2026-01-01T02:00:00.000Z', endedAt: '2026-01-01T03:00:00.000Z' }], createdAt: 'x', updatedAt: 'x' })

test('a stale block aborts the entire group creation batch', () => {
  const initial = { ...empty(), workBlocks: [block()] }
  const group = { id: 'g', title: 'Group', notes: null, tags: [], createdAt: 'x', updatedAt: 'x' }
  const proposed = { ...initial, workBlockGroups: [group], workBlocks: [block('g')] }
  const edited = { ...initial, workBlocks: [{ ...block(), notes: 'Edited on the listener' }], versions: { 'workBlocks:w': 'new' } }
  const result = applyPeerOperation(edited, { id: 'group-batch', changes: snapshotChanges(initial, proposed) })
  assert.ok(result.conflict)
  assert.deepEqual(result.snapshot, edited)
  assert.equal(result.snapshot.workBlockGroups.length, 0)
})

test('operation validates segment ordering and bounds', () => {
  const valid = { ...empty(), workBlocks: [block()] }
  assert.equal(applyPeerOperation(empty(), { id: 'valid', changes: snapshotChanges(empty(), valid) }).conflict, undefined)
  const invalid = { ...valid, workBlocks: [{ ...block(), endedAt: '2026-01-01T04:00:00.000Z' }] }
  assert.ok(applyPeerOperation(empty(), { id: 'invalid', changes: snapshotChanges(empty(), invalid) }).conflict)
  const overlap = block()
  overlap.segments[1].startedAt = '2026-01-01T01:30:00.000Z'
  assert.ok(applyPeerOperation(empty(), { id: 'overlap', changes: snapshotChanges(empty(), { ...empty(), workBlocks: [overlap] }) }).conflict)
})

test('explicitly deleted groups detach surviving blocks', () => {
  const group = { id: 'g', title: 'Group', notes: null, tags: [], createdAt: 'x', updatedAt: 'x' }
  const local = { ...empty(), tombstones: ['workBlockGroups:g'] }
  const remote = { ...empty(), workBlockGroups: [group], workBlocks: [block('g')] }
  const merged = previewPeerBootstrap(local, remote, { 'workBlockGroups:g': 'local' }).snapshot
  assert.equal(merged.workBlocks[0].groupId, null)
  assert.ok(merged.tombstones.includes('workBlockGroups:g'))
})

test('same-name merge remaps tag references and retains a tombstone', () => {
  const a = tag('a', 'Task')
  const b = tag('b', 'task')
  const local = { ...empty(), tags: [a] }
  const remote = { ...empty(), tags: [b], workBlocks: [block(null, [b])] }
  const conflict = previewPeerBootstrap(local, remote).conflicts[0]
  const merged = previewPeerBootstrap(local, remote, { [conflict.id]: 'local' }).snapshot
  assert.deepEqual(merged.workBlocks[0].tags.map((item) => item.id), ['a'])
  assert.ok(merged.tombstones.includes('tags:b'))
})
