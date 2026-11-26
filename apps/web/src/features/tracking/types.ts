import type { TimeSegment } from '../../types'

export type TrackingDraft = {
  title: string
  notes: string
  tagIds: string[]
}

export type TrackingSession = {
  revision: string
  blockId: string
  groupId: string | null
  draft: TrackingDraft
  segments: TimeSegment[]
  openStartedAt: string | null
  pausedAt: string | null
}
