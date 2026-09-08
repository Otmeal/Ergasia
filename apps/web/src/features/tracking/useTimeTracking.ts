import { useCallback, useEffect, useState } from 'react'
import { removeMetadata, setMetadata } from '../../localData'
import type { WorkBlock } from '../../types'
import { addMinutes, formatElapsed, parseElapsed } from '../../utils/dateTime'
import { getErrorMessage } from '../../utils/presentation'
import type { WorkspaceData } from '../workspace/useWorkspaceData'
import {
  defaultTrackingDraft,
  readTrackingState,
  trackingDraftKey,
  trackingPausedElapsedKey,
  trackingStorageKey,
} from './storage'
import type { TrackingDraft } from './types'
import type { BlockForm } from '../work-blocks/types'

export type TimeTracking = {
  trackingStartedAt: Date | null
  trackingDraft: TrackingDraft
  isPaused: boolean
  trackingElapsedMs: number
  elapsedEditing: boolean
  elapsedDraft: string
  trackingTagPickerOpen: boolean
  setElapsedDraft: (value: string) => void
  setTrackingTagPickerOpen: (open: boolean | ((current: boolean) => boolean)) => void
  cancelEditElapsed: () => void
  updateTrackingTitle: (title: string) => void
  applyTitleSuggestion: (title: string, tagIds: string[]) => void
  toggleTrackingTag: (tagId: string) => void
  beginEditElapsed: () => void
  commitElapsed: () => void
  toggleTimeTrack: () => Promise<WorkBlock | null>
  startTracking: (title: string, tagIds: string[]) => Promise<void>
  commitTrackingEdit: (form: BlockForm) => boolean
  pauseTracking: () => Promise<void>
  resumeTracking: () => Promise<void>
}

export function useTimeTracking(workspace: WorkspaceData): TimeTracking {
  const [trackingStartedAt, setTrackingStartedAt] = useState<Date | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [pausedElapsedMs, setPausedElapsedMs] = useState<number | null>(null)
  const [elapsedEditing, setElapsedEditing] = useState(false)
  const [elapsedDraft, setElapsedDraft] = useState('')
  const [trackingDraft, setTrackingDraft] = useState<TrackingDraft>(() => ({ ...defaultTrackingDraft }))
  const [trackingTagPickerOpen, setTrackingTagPickerOpen] = useState(false)

  const { createWorkBlock, runSync, setStatus } = workspace

  useEffect(() => {
    let cancelled = false

    void readTrackingState()
      .then((tracking) => {
        if (cancelled) {
          return
        }

        setTrackingStartedAt(tracking.startedAt)
        setTrackingDraft(tracking.draft)
        setPausedElapsedMs(tracking.pausedElapsedMs)
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setStatus(getErrorMessage(error))
        }
      })

    return () => {
      cancelled = true
    }
  }, [setStatus])

  const isPaused = pausedElapsedMs !== null
  const trackingElapsedMs = trackingStartedAt
    ? pausedElapsedMs ?? nowTick - trackingStartedAt.getTime()
    : 0

  const currentElapsedMs = useCallback(
    () => (trackingStartedAt ? pausedElapsedMs ?? Math.max(0, Date.now() - trackingStartedAt.getTime()) : 0),
    [pausedElapsedMs, trackingStartedAt],
  )

  useEffect(() => {
    if (!trackingStartedAt || isPaused) {
      return
    }

    setNowTick(Date.now())
    const id = window.setInterval(() => setNowTick(Date.now()), 1000)

    return () => window.clearInterval(id)
  }, [trackingStartedAt, isPaused])

  const persistTrackingDraft = useCallback((draft: TrackingDraft) => {
    setTrackingDraft(draft)
    void setMetadata(trackingDraftKey, draft)
  }, [])

  const updateTrackingTitle = useCallback(
    (title: string) => persistTrackingDraft({ ...trackingDraft, title }),
    [persistTrackingDraft, trackingDraft],
  )

  const applyTitleSuggestion = useCallback(
    (title: string, tagIds: string[]) => persistTrackingDraft({ ...trackingDraft, title, tagIds }),
    [persistTrackingDraft, trackingDraft],
  )

  const toggleTrackingTag = useCallback(
    (tagId: string) => {
      persistTrackingDraft({
        ...trackingDraft,
        tagIds: trackingDraft.tagIds.includes(tagId)
          ? trackingDraft.tagIds.filter((id) => id !== tagId)
          : [...trackingDraft.tagIds, tagId],
      })
    },
    [persistTrackingDraft, trackingDraft],
  )

  const toggleTimeTrack = useCallback(async (): Promise<WorkBlock | null> => {
    if (!trackingStartedAt) {
      await removeMetadata(trackingPausedElapsedKey)
      setPausedElapsedMs(null)
      const start = new Date()
      await setMetadata(trackingStorageKey, start.toISOString())
      await setMetadata(trackingDraftKey, trackingDraft)
      setTrackingStartedAt(start)
      setStatus('已開始追蹤時間。')
      return null
    }

    try {
      const endedAt = new Date(trackingStartedAt.getTime() + currentElapsedMs())
      const safeEnd = endedAt > trackingStartedAt ? endedAt : addMinutes(trackingStartedAt, 1)
      const created = await createWorkBlock({
        title: trackingDraft.title.trim() || '未命名時間區塊',
        notes: trackingDraft.notes,
        startedAt: trackingStartedAt.toISOString(),
        endedAt: safeEnd.toISOString(),
        tagIds: trackingDraft.tagIds,
      })

      await removeMetadata(trackingStorageKey)
      await removeMetadata(trackingDraftKey)
      await removeMetadata(trackingPausedElapsedKey)
      setTrackingStartedAt(null)
      setTrackingDraft({ ...defaultTrackingDraft })
      setPausedElapsedMs(null)
      setStatus('已停止追蹤，時間區塊已建立。')
      void runSync()
      return created
    } catch (error: unknown) {
      setStatus(getErrorMessage(error))
      return null
    }
  }, [createWorkBlock, currentElapsedMs, runSync, setStatus, trackingDraft, trackingStartedAt])

  const startTracking = useCallback(
    async (title: string, tagIds: string[]): Promise<void> => {
      if (trackingStartedAt) {
        setStatus('已在追蹤中，請先停止目前的追蹤。')
        return
      }

      await removeMetadata(trackingPausedElapsedKey)
      setPausedElapsedMs(null)
      const start = new Date()
      const draft: TrackingDraft = { title: title.trim() || '未命名時間區塊', notes: '', tagIds }
      await setMetadata(trackingStorageKey, start.toISOString())
      await setMetadata(trackingDraftKey, draft)
      setTrackingStartedAt(start)
      setTrackingDraft(draft)
      setStatus('已開始追蹤時間。')
    },
    [setStatus, trackingStartedAt],
  )

  const commitTrackingEdit = useCallback(
    (form: BlockForm): boolean => {
      const title = form.title.trim()
      const start = new Date(form.startedAt)

      if (!title) {
        setStatus('標題不可為空。')
        return false
      }

      if (Number.isNaN(start.getTime())) {
        setStatus('時間格式不正確。')
        return false
      }

      const draft: TrackingDraft = { title, notes: form.notes, tagIds: form.tagIds }
      void setMetadata(trackingStorageKey, start.toISOString())
      void setMetadata(trackingDraftKey, draft)
      setTrackingStartedAt(start)
      setTrackingDraft(draft)
      setNowTick(Date.now())

      if (pausedElapsedMs !== null) {
        const end = new Date(form.endedAt)
        const nextElapsed = Number.isNaN(end.getTime())
          ? pausedElapsedMs
          : Math.max(0, end.getTime() - start.getTime())
        void setMetadata(trackingPausedElapsedKey, nextElapsed)
        setPausedElapsedMs(nextElapsed)
      }

      setStatus('追蹤資料已更新。')
      return true
    },
    [pausedElapsedMs, setStatus],
  )

  const beginEditElapsed = useCallback(() => {
    if (!trackingStartedAt) {
      return
    }

    setElapsedDraft(formatElapsed(currentElapsedMs()))
    setElapsedEditing(true)
  }, [currentElapsedMs, trackingStartedAt])

  const commitElapsed = useCallback(() => {
    setElapsedEditing(false)
    const ms = parseElapsed(elapsedDraft)

    if (ms === null || !trackingStartedAt) {
      return
    }

    if (pausedElapsedMs !== null) {
      const pausedAt = trackingStartedAt.getTime() + pausedElapsedMs
      const start = new Date(pausedAt - ms)
      void setMetadata(trackingStorageKey, start.toISOString())
      void setMetadata(trackingPausedElapsedKey, ms)
      setTrackingStartedAt(start)
      setPausedElapsedMs(ms)
      return
    }

    const start = new Date(Date.now() - ms)
    void setMetadata(trackingStorageKey, start.toISOString())
    setTrackingStartedAt(start)
    setNowTick(Date.now())
  }, [elapsedDraft, pausedElapsedMs, trackingStartedAt])

  const cancelEditElapsed = useCallback(() => setElapsedEditing(false), [])

  const pauseTracking = useCallback(async (): Promise<void> => {
    if (!trackingStartedAt || isPaused) {
      return
    }

    const elapsed = Math.max(0, Date.now() - trackingStartedAt.getTime())
    await setMetadata(trackingPausedElapsedKey, elapsed)
    setPausedElapsedMs(elapsed)
    setStatus('已暫停計時。')
  }, [isPaused, setStatus, trackingStartedAt])

  const resumeTracking = useCallback(async (): Promise<void> => {
    if (pausedElapsedMs === null) {
      return
    }

    const start = new Date(Date.now() - pausedElapsedMs)
    await setMetadata(trackingStorageKey, start.toISOString())
    await removeMetadata(trackingPausedElapsedKey)
    setTrackingStartedAt(start)
    setPausedElapsedMs(null)
    setNowTick(Date.now())
    setStatus('已繼續計時。')
  }, [pausedElapsedMs, setStatus])

  return {
    trackingStartedAt,
    trackingDraft,
    isPaused,
    trackingElapsedMs,
    elapsedEditing,
    elapsedDraft,
    trackingTagPickerOpen,
    setElapsedDraft,
    setTrackingTagPickerOpen,
    cancelEditElapsed,
    updateTrackingTitle,
    applyTitleSuggestion,
    toggleTrackingTag,
    beginEditElapsed,
    commitElapsed,
    toggleTimeTrack,
    startTracking,
    commitTrackingEdit,
    pauseTracking,
    resumeTracking,
  }
}
