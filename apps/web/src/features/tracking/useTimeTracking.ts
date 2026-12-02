import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { commitLocalTracking, normalizeTimeSegments, setMetadata } from '../../localData'
import type { TimeSegment, WorkBlock, WorkBlockPayload } from '../../types'
import { formatElapsed, parseElapsed, segmentsDurationMs } from '../../utils/dateTime'
import { getErrorMessage } from '../../utils/presentation'
import type { BlockForm } from '../work-blocks/types'
import type { WorkspaceData } from '../workspace/useWorkspaceData'
import { defaultTrackingDraft, readTrackingState, trackingDraftKey, trackingSessionKey } from './storage'
import { shouldOpenNextBlock, trackingSegmentsAt } from './timing'
import type { TrackingDraft, TrackingSession } from './types'

const unnamed = '未命名時間區塊'
type CommitOptions = Parameters<typeof commitLocalTracking>[3]

export function useTimeTracking(workspace: WorkspaceData) {
  const [session, setSession] = useState<TrackingSession | null>(null)
  const [ready, setReady] = useState(false)
  const [transitioning, setTransitioning] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [elapsedDraft, setElapsedDraft] = useState<string | null>(null)
  const [trackingDraft, setTrackingDraft] = useState<TrackingDraft>(defaultTrackingDraft)
  const [trackingTagPickerOpen, setTrackingTagPickerOpen] = useState(false)
  const sessionRef = useRef<TrackingSession | null>(null)
  const draftRef = useRef(defaultTrackingDraft)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const transitionRef = useRef(false)
  const { refreshData, runSync, setStatus } = workspace

  const applyDraft = useCallback((draft: TrackingDraft) => {
    draftRef.current = draft
    setTrackingDraft(draft)
  }, [])

  const applySession = useCallback((current: TrackingSession | null) => {
    sessionRef.current = current
    setSession(current)
    setNowTick(Date.now())
  }, [])

  useEffect(() => {
    let cancelled = false
    void readTrackingState().then(({ session: current, draft }) => {
      if (cancelled) return
      applySession(current)
      applyDraft(draft)
      setReady(true)
    }).catch((error: unknown) => {
      if (!cancelled) setStatus(getErrorMessage(error))
    })
    return () => { cancelled = true }
  }, [applyDraft, applySession, setStatus])

  const openStartedAt = session?.openStartedAt ?? null
  useEffect(() => {
    if (!openStartedAt) return
    const updateNow = () => setNowTick(Date.now())
    const handleVisibilityChange = () => {
      if (!document.hidden) updateNow()
    }
    const id = window.setInterval(updateNow, 1000)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [openStartedAt])

  const enqueue = useCallback(<Result,>(operation: () => Promise<Result>): Promise<Result | undefined> => {
    const result = queue.current.then(operation).catch((error: unknown) => {
      setStatus(getErrorMessage(error))
      return undefined
    })
    queue.current = result
    return result
  }, [setStatus])

  function transition<Result>(operation: () => Promise<Result>): Promise<Result | undefined> {
    if (!ready || transitionRef.current) return Promise.resolve(undefined)
    transitionRef.current = true
    setTransitioning(true)
    return enqueue(operation).finally(() => {
      transitionRef.current = false
      setTransitioning(false)
    })
  }

  async function commit(next: TrackingSession | null, options: CommitOptions = {}) {
    const current = sessionRef.current
    if (next) next = { ...next, revision: crypto.randomUUID() }
    let saved: Awaited<ReturnType<typeof commitLocalTracking>>
    try {
      saved = await commitLocalTracking(trackingSessionKey, current?.revision ?? null, next, options)
    } catch (error) {
      const restored = await readTrackingState()
      applySession(restored.session)
      applyDraft(restored.draft)
      throw error
    }
    applySession(saved.session)
    return saved
  }

  function updateDraft(draft: TrackingDraft) {
    if (!ready || transitionRef.current) return
    applyDraft(draft)
    void enqueue(async () => {
      const current = sessionRef.current
      if (current) await commit({ ...current, draft })
      else await setMetadata(trackingDraftKey, draft)
    })
  }

  async function startTracking(title: string, tagIds: string[]) {
    await transition(async () => {
      if (sessionRef.current) {
        setStatus('已在追蹤中，請先停止目前的追蹤。')
        return
      }
      await beginTracking({ title: title.trim() || unnamed, tagIds, notes: '' })
    })
  }

  async function beginTracking(draft: TrackingDraft) {
    await commit(newSession(draft, new Date().toISOString(), null))
    applyDraft(draft)
    setStatus('已開始追蹤時間。')
  }

  async function toggleTimeTrack(): Promise<WorkBlock | null> {
    const stoppedAt = Date.now()
    return await transition(async () => {
      const current = sessionRef.current
      if (!current) {
        await beginTracking(draftRef.current)
        return null
      }
      const block = trackingBlockPayload(current, trackingSegmentsAt(current, stoppedAt))
      const { block: saved } = await commit(null, { block, clearKeys: [trackingDraftKey] })
      applyDraft(defaultTrackingDraft)
      if (saved) {
        await refreshData()
        setStatus('已停止追蹤，時間區塊已建立。')
        void runSync()
      } else {
        setStatus('已停止追蹤。')
      }
      return saved
    }) ?? null
  }

  async function pauseTracking() {
    const now = Date.now()
    await transition(async () => {
      const current = sessionRef.current
      if (!current?.openStartedAt) return
      await commit({
        ...current,
        segments: trackingSegmentsAt(current, now),
        openStartedAt: null,
        pausedAt: new Date(now).toISOString(),
      })
      setStatus('已暫停計時。')
    })
  }

  async function resumeTracking(forceNewBlock = false) {
    const now = new Date()
    await transition(async () => {
      const current = sessionRef.current
      if (!current?.pausedAt) return
      const lastEnd = current.segments.at(-1)?.endedAt
      const startedAt = lastEnd && lastEnd > now.toISOString() ? lastEnd : now.toISOString()
      if (current.segments.length && (forceNewBlock || shouldOpenNextBlock(current.pausedAt, now))) {
        const title = current.draft.title.trim() || unnamed
        const tagIds = current.draft.tagIds
        const groupId = current.groupId ?? crypto.randomUUID()
        const group = current.groupId ? undefined : { id: groupId, title, tagIds }
        const block = trackingBlockPayload({ ...current, groupId }, current.segments)
        const draft = { title, tagIds, notes: '' }
        const { session: next } = await commit(newSession(draft, startedAt, groupId), { block, group, prefillFromGroup: true })
        applyDraft(next!.draft)
        await refreshData()
        setStatus(next?.groupId ? '已在同組開始新時間區塊。' : '已開始未歸組的新時間區塊。')
        void runSync()
        return
      }
      await commit({ ...current, openStartedAt: startedAt, pausedAt: null })
      setStatus('已繼續計時。')
    })
  }

  async function commitTrackingEdit(form: BlockForm): Promise<boolean> {
    return Boolean(await transition(async () => {
      const current = sessionRef.current
      if (!current) return false
      const title = form.title.trim()
      if (!title) throw new Error('標題不可為空。')
      const segments = form.segments?.length ? normalizeTimeSegments(form.segments) : []
      const open = current.openStartedAt ? new Date(form.openStartedAt ?? '') : null
      if (open && (!Number.isFinite(open.getTime()) || open.getTime() > Date.now())) {
        throw new Error('目前片段的開始時間須早於現在。')
      }
      const start = open?.toISOString() ?? null
      const lastEnd = segments.at(-1)?.endedAt
      if (lastEnd && start && lastEnd > start) throw new Error('計時片段不可重疊。')
      if (lastEnd && Date.parse(lastEnd) > Date.now()) throw new Error('片段結束時間須早於現在。')
      const draft = { title, notes: form.notes, tagIds: form.tagIds }
      await commit({ ...current, draft, segments, openStartedAt: start })
      applyDraft(draft)
      setStatus('追蹤資料已更新。')
      return true
    }))
  }

  const segments = useMemo(() => session ? trackingSegmentsAt(session, nowTick) : [], [session, nowTick])
  const trackingElapsedMs = segmentsDurationMs(segments)
  const elapsedEditable = Boolean(session && session.segments.length + Number(Boolean(openStartedAt)) <= 1)

  function commitElapsed() {
    const ms = elapsedDraft === null ? null : parseElapsed(elapsedDraft)
    setElapsedDraft(null)
    if (ms === null || !elapsedEditable || !Number.isFinite(ms)) return
    const now = Date.now()
    void enqueue(async () => {
      const current = sessionRef.current
      if (!current || current.segments.length + Number(Boolean(current.openStartedAt)) > 1) return
      if (current.openStartedAt) {
        const startedAt = new Date(now - ms).toISOString()
        await commit({ ...current, openStartedAt: startedAt })
      } else if (current.pausedAt) {
        const endedAt = current.segments[0]?.endedAt ?? current.pausedAt
        const startedAt = new Date(Date.parse(endedAt) - ms).toISOString()
        await commit({ ...current, segments: ms > 0 ? [{ startedAt, endedAt }] : [] })
      }
    })
  }

  return {
    session,
    segments,
    trackingDraft,
    isPaused: Boolean(session?.pausedAt),
    isBusy: !ready || transitioning,
    trackingElapsedMs,
    nowTick,
    elapsedDraft,
    elapsedEditable,
    trackingTagPickerOpen,
    setElapsedDraft,
    setTrackingTagPickerOpen,
    cancelEditElapsed: () => setElapsedDraft(null),
    updateTrackingTitle: (title: string) => updateDraft({ ...draftRef.current, title }),
    applyTitleSuggestion: (title: string, tagIds: string[]) => updateDraft({ ...draftRef.current, title, tagIds }),
    toggleTrackingTag: (tagId: string) => {
      const draft = draftRef.current
      updateDraft({
        ...draft,
        tagIds: draft.tagIds.includes(tagId)
          ? draft.tagIds.filter((id) => id !== tagId)
          : [...draft.tagIds, tagId],
      })
    },
    beginEditElapsed: () => {
      if (elapsedEditable) setElapsedDraft(formatElapsed(trackingElapsedMs))
    },
    commitElapsed,
    toggleTimeTrack,
    startTracking,
    commitTrackingEdit,
    pauseTracking,
    resumeTracking,
  }
}

export type TimeTracking = ReturnType<typeof useTimeTracking>

function newSession(draft: TrackingDraft, startedAt: string, groupId: string | null): TrackingSession {
  return {
    revision: crypto.randomUUID(),
    blockId: crypto.randomUUID(),
    groupId,
    draft,
    segments: [],
    openStartedAt: startedAt,
    pausedAt: null,
  }
}

function trackingBlockPayload(current: TrackingSession, segments: TimeSegment[]): WorkBlockPayload | undefined {
  if (!segments.length) return undefined
  return {
    ...current.draft,
    title: current.draft.title.trim() || unnamed,
    id: current.blockId,
    groupId: current.groupId,
    segments,
    startedAt: segments[0].startedAt,
    endedAt: segments[segments.length - 1].endedAt,
  }
}
