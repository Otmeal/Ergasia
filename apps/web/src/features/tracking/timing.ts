import type { TimeSegment } from '../../types.ts'
import type { TrackingSession } from './types.ts'

const longPauseMs = 30 * 60_000

export function shouldOpenNextBlock(pausedAt: string, resumedAt: Date): boolean {
  const paused = new Date(pausedAt)
  return resumedAt.getTime() - paused.getTime() >= longPauseMs
    || paused.getFullYear() !== resumedAt.getFullYear()
    || paused.getMonth() !== resumedAt.getMonth()
    || paused.getDate() !== resumedAt.getDate()
}

export function trackingSegmentsAt(
  session: Pick<TrackingSession, 'openStartedAt' | 'segments'>,
  time: number,
): TimeSegment[] {
  if (!session.openStartedAt || time <= Date.parse(session.openStartedAt)) return session.segments
  return [...session.segments, { startedAt: session.openStartedAt, endedAt: new Date(time).toISOString() }]
}
