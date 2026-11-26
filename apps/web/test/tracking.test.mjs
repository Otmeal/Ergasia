import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shouldOpenNextBlock, trackingSegmentsAt } from '../src/features/tracking/timing.ts'
import { segmentsDurationMs, segmentsInRange, splitSegmentsByDay } from '../src/utils/dateTime.ts'

function local(day, hour, minute, second = 0) {
  return new Date(2026, 10, day, hour, minute, second)
}

test('a short pause keeps work in one block, including after reopening the timer', () => {
  const first = { startedAt: local(25, 9, 0).toISOString(), endedAt: local(25, 9, 25).toISOString() }
  const resumed = local(25, 9, 27)
  assert.equal(shouldOpenNextBlock(first.endedAt, resumed), false)
  const segments = trackingSegmentsAt({ segments: [first], openStartedAt: resumed.toISOString() }, +local(25, 10, 0))
  assert.deepEqual(segments[0], first)
  assert.equal(segmentsDurationMs(segments) / 60_000, 58)
})

test('a pause of exactly 30 minutes or any cross-date resume opens a new block', () => {
  const pausedAt = local(25, 9, 0).toISOString()
  assert.equal(shouldOpenNextBlock(pausedAt, local(25, 9, 29, 59)), false)
  assert.equal(shouldOpenNextBlock(pausedAt, local(25, 9, 30)), true)
  assert.equal(shouldOpenNextBlock(local(25, 23, 59).toISOString(), local(26, 0, 1)), true)
})

test('continuous work crossing midnight is clipped to the actual time of each day', () => {
  const segment = { startedAt: local(25, 23, 50).toISOString(), endedAt: local(26, 0, 20).toISOString() }
  const split = splitSegmentsByDay([segment])
  assert.deepEqual(split.map((part) => segmentsDurationMs([part]) / 60_000), [10, 20])
  assert.deepEqual(segmentsInRange([segment], +local(26, 0, 0), +local(27, 0, 0)), [split[1]])
})

test('stopping without a positive interval yields no phantom time', () => {
  const start = local(25, 11, 0)
  assert.deepEqual(trackingSegmentsAt({ segments: [], openStartedAt: start.toISOString() }, +start), [])
})
