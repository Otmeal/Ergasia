import { commitLocalTracking, getMetadata, setMetadata } from '../../localData'
import type { TrackingDraft, TrackingSession } from './types'

export const trackingSessionKey = 'ergasia.tracking.session'
export const trackingDraftKey = 'ergasia.tracking.draft'
const legacyStartedAtKey = 'ergasia.tracking.startedAt'
const legacyPausedElapsedKey = 'ergasia.tracking.pausedElapsedMs'
export const defaultTrackingDraft: TrackingDraft = { title: '', notes: '', tagIds: [] }

export async function readTrackingState(): Promise<{ session: TrackingSession | null; draft: TrackingDraft }> {
  const [active, storedDraft, storedStartedAt, storedPausedElapsed] = await Promise.all([
    getMetadata<TrackingSession>(trackingSessionKey),
    getMetadata<TrackingDraft>(trackingDraftKey),
    getMetadata<string>(legacyStartedAtKey),
    getMetadata<number>(legacyPausedElapsedKey),
  ])
  if (active) return { session: active, draft: active.draft }

  const legacyDraft = storedDraft ? undefined : readLegacyDraft()
  const draft = normalizeTrackingDraft(storedDraft ?? legacyDraft)
  const originalStart = new Date(storedStartedAt ?? localStorage.getItem(legacyStartedAtKey) ?? '')
  if (!Number.isFinite(originalStart.getTime())) {
    if (legacyDraft) {
      await setMetadata(trackingDraftKey, draft)
      localStorage.removeItem(trackingDraftKey)
    }
    return { session: null, draft }
  }

  const pausedElapsed = typeof storedPausedElapsed === 'number' && Number.isFinite(storedPausedElapsed) && storedPausedElapsed >= 0
    ? storedPausedElapsed
    : null
  const pausedAt = pausedElapsed === null ? null : new Date(originalStart.getTime() + pausedElapsed).toISOString()
  const startedAt = originalStart.toISOString()
  const session: TrackingSession = {
    revision: crypto.randomUUID(),
    blockId: crypto.randomUUID(),
    groupId: null,
    draft,
    segments: pausedAt && pausedAt > startedAt ? [{ startedAt, endedAt: pausedAt }] : [],
    openStartedAt: pausedAt ? null : startedAt,
    pausedAt,
  }

  try {
    await commitLocalTracking(trackingSessionKey, null, session, {
      clearKeys: [legacyStartedAtKey, legacyPausedElapsedKey],
    })
  } catch (error) {
    const migrated = await getMetadata<TrackingSession>(trackingSessionKey)
    if (migrated) return { session: migrated, draft: migrated.draft }
    throw error
  }
  localStorage.removeItem(legacyStartedAtKey)
  localStorage.removeItem(trackingDraftKey)
  return { session, draft }
}

function normalizeTrackingDraft(value: unknown): TrackingDraft {
  const draft = value && typeof value === 'object' ? value as Partial<TrackingDraft> : {}
  return {
    title: typeof draft.title === 'string' ? draft.title : '',
    notes: typeof draft.notes === 'string' ? draft.notes : '',
    tagIds: Array.isArray(draft.tagIds) ? draft.tagIds.filter((id) => typeof id === 'string') : [],
  }
}

function readLegacyDraft(): unknown {
  const value = localStorage.getItem(trackingDraftKey)
  if (!value) return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}
