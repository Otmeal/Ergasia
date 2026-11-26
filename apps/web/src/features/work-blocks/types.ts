import type { TimeSegment } from '../../types'

export type BlockForm = {
  title: string
  notes: string
  startedAt: string
  endedAt: string
  tagIds: string[]
  segments?: TimeSegment[]
  openStartedAt?: string | null
}

export type ViewMode = 'calendar' | 'list' | 'tags' | 'statistics' | 'settings'
