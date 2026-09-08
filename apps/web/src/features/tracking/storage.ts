import { getMetadata, removeMetadata, setMetadata } from '../../localData'
import type { TrackingDraft } from './types'

export const trackingStorageKey = 'ergasia.tracking.startedAt'
export const trackingDraftKey = 'ergasia.tracking.draft'
export const trackingPausedElapsedKey = 'ergasia.tracking.pausedElapsedMs'
export const defaultTrackingDraft: TrackingDraft = { title: '', notes: '', tagIds: [] }

export async function readTrackingState(): Promise<{
  draft: TrackingDraft
  startedAt: Date | null
  pausedElapsedMs: number | null
}> {
  const [storedDraft, storedStartedAt, storedPausedElapsedMs] = await Promise.all([
    getMetadata<Partial<TrackingDraft>>(trackingDraftKey),
    getMetadata<string>(trackingStorageKey),
    getMetadata<number>(trackingPausedElapsedKey),
  ])
  let draft = normalizeTrackingDraft(storedDraft)
  let startedAt = parseTrackingStart(storedStartedAt)
  let pausedElapsedMs = parsePausedElapsedMs(storedPausedElapsedMs)

  if (!storedDraft) {
    const legacyDraft = readLegacyJson(trackingDraftKey)

    if (legacyDraft) {
      draft = normalizeTrackingDraft(legacyDraft)
      await setMetadata(trackingDraftKey, draft)
      localStorage.removeItem(trackingDraftKey)
    }
  }

  if (!storedStartedAt) {
    const legacyStartedAt = localStorage.getItem(trackingStorageKey)

    if (legacyStartedAt) {
      const parsedStartedAt = parseTrackingStart(legacyStartedAt)

      if (parsedStartedAt) {
        startedAt = parsedStartedAt
        await setMetadata(trackingStorageKey, legacyStartedAt)
      }

      localStorage.removeItem(trackingStorageKey)
    }
  }

  if (!startedAt) {
    pausedElapsedMs = null
    void removeMetadata(trackingPausedElapsedKey)
  }

  return { draft, startedAt, pausedElapsedMs }
}

export function normalizeTrackingDraft(value: unknown): TrackingDraft {
  const parsed = typeof value === 'object' && value ? (value as Partial<TrackingDraft>) : {}

  return {
    title: typeof parsed.title === 'string' ? parsed.title : defaultTrackingDraft.title,
    notes: typeof parsed.notes === 'string' ? parsed.notes : '',
    tagIds: Array.isArray(parsed.tagIds)
      ? parsed.tagIds.filter((id): id is string => typeof id === 'string')
      : [],
  }
}

function parseTrackingStart(value: unknown): Date | null {
  if (typeof value !== 'string') {
    return null
  }

  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function parsePausedElapsedMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function readLegacyJson(key: string): unknown {
  const stored = localStorage.getItem(key)

  if (!stored) {
    return null
  }

  try {
    return JSON.parse(stored) as unknown
  } catch {
    return null
  }
}
