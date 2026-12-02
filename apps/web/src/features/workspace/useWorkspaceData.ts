import { useCallback, useEffect, useState } from 'react'
import {
  assignLocalWorkBlockGroup,
  createLocalTag,
  createLocalWorkBlock,
  createLocalWorkBlockGroup,
  deleteLocalTag,
  deleteLocalWorkBlock,
  loadLocalData,
  mergeLocalWorkBlocks,
  splitLocalWorkBlock,
  syncLocalData,
  updateLocalTag,
  updateLocalWorkBlock,
  updateLocalWorkBlockGroup,
  type LocalDataSnapshot,
} from '../../localData'
import type { Tag, TagPayload, WorkBlock, WorkBlockGroup, WorkBlockGroupPayload, WorkBlockPayload } from '../../types'
import { formatPendingStatus, formatSyncOutcome, getErrorMessage } from '../../utils/presentation'
import { peerChangeEvent, runPeerSync } from '../../peerSync'

export type WorkspaceData = {
  workBlocks: WorkBlock[]
  workBlockGroups: WorkBlockGroup[]
  tags: Tag[]
  status: string
  isSaving: boolean
  setStatus: (status: string) => void
  refreshData: () => Promise<LocalDataSnapshot>
  runSync: () => Promise<void>
  createWorkBlock: (payload: WorkBlockPayload) => Promise<WorkBlock>
  updateWorkBlock: (id: string, payload: Partial<WorkBlockPayload>) => Promise<WorkBlock>
  deleteWorkBlock: (id: string) => Promise<void>
  createWorkBlockGroup: (ids: string[], payload: WorkBlockGroupPayload) => Promise<void>
  updateWorkBlockGroup: (id: string, payload: Partial<WorkBlockGroupPayload>) => Promise<void>
  assignWorkBlockGroup: (ids: string[], groupId: string) => Promise<void>
  mergeWorkBlocks: (ids: string[]) => Promise<void>
  splitWorkBlock: (id: string, boundary: number) => Promise<WorkBlock>
  createTag: (payload: TagPayload) => Promise<Tag>
  updateTag: (id: string, payload: Partial<TagPayload>) => Promise<Tag>
  deleteTag: (id: string) => Promise<void>
}

export function useWorkspaceData(): WorkspaceData {
  const [workBlocks, setWorkBlocks] = useState<WorkBlock[]>([])
  const [workBlockGroups, setWorkBlockGroups] = useState<WorkBlockGroup[]>([])
  const [tags, setTags] = useState<Tag[]>([])
  const [status, setStatus] = useState('正在載入。')
  const [isSaving, setIsSaving] = useState(false)

  const applySnapshot = useCallback((snapshot: LocalDataSnapshot) => {
    setWorkBlocks(snapshot.workBlocks)
    setWorkBlockGroups(snapshot.workBlockGroups)
    setTags(snapshot.tags)
  }, [])

  const refreshData = useCallback(async () => {
    const snapshot = await loadLocalData()
    applySnapshot(snapshot)
    return snapshot
  }, [applySnapshot])

  const runSync = useCallback(async () => {
    setStatus('同步中。')

    try {
      const outcome = await runPeerSync() ?? await syncLocalData()
      applySnapshot(outcome.snapshot)
      setStatus(formatSyncOutcome(outcome))
    } catch (error: unknown) {
      setStatus(getErrorMessage(error))
      throw error
    }
  }, [applySnapshot])

  useEffect(() => {
    let cancelled = false

    void loadLocalData()
      .then((snapshot) => {
        if (cancelled) {
          return
        }

        applySnapshot(snapshot)
        setStatus(formatPendingStatus(snapshot.pendingCount))
        void runSync().catch(() => undefined)
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setStatus(getErrorMessage(error))
        }
      })

    return () => {
      cancelled = true
    }
  }, [applySnapshot, runSync])

  useEffect(() => {
    const sync = () => void runSync().catch(() => undefined)
    const refreshFromPeer = () => void refreshData().catch((error: unknown) => setStatus(getErrorMessage(error)))
    const intervalId = window.setInterval(sync, 30_000)

    window.addEventListener('online', sync)
    window.addEventListener(peerChangeEvent, refreshFromPeer)

    return () => {
      window.clearInterval(intervalId)
      window.removeEventListener('online', sync)
      window.removeEventListener(peerChangeEvent, refreshFromPeer)
    }
  }, [refreshData, runSync])

  const performMutation = useCallback(
    async <Result,>(action: () => Promise<Result>): Promise<Result> => {
      setIsSaving(true)

      try {
        const result = await action()
        await refreshData()
        return result
      } finally {
        setIsSaving(false)
      }
    },
    [refreshData],
  )

  const createWorkBlock = useCallback(
    (payload: WorkBlockPayload) => performMutation(() => createLocalWorkBlock(payload)),
    [performMutation],
  )
  const updateWorkBlock = useCallback(
    (id: string, payload: Partial<WorkBlockPayload>) =>
      performMutation(() => updateLocalWorkBlock(id, payload)),
    [performMutation],
  )
  const deleteWorkBlock = useCallback(
    (id: string) => performMutation(() => deleteLocalWorkBlock(id)),
    [performMutation],
  )
  async function saveGroupChange<Result>(action: () => Promise<Result>): Promise<Result> {
    const result = await performMutation(action)
    void runSync()
    return result
  }
  const createTag = useCallback(
    (payload: TagPayload) => performMutation(() => createLocalTag(payload)),
    [performMutation],
  )
  const updateTag = useCallback(
    (id: string, payload: Partial<TagPayload>) => performMutation(() => updateLocalTag(id, payload)),
    [performMutation],
  )
  const deleteTag = useCallback(
    (id: string) => performMutation(() => deleteLocalTag(id)),
    [performMutation],
  )

  return {
    workBlocks,
    workBlockGroups,
    tags,
    status,
    isSaving,
    setStatus,
    refreshData,
    runSync,
    createWorkBlock,
    updateWorkBlock,
    deleteWorkBlock,
    createWorkBlockGroup: async (ids, payload) => { await saveGroupChange(() => createLocalWorkBlockGroup(ids, payload)) },
    updateWorkBlockGroup: (id, payload) => saveGroupChange(() => updateLocalWorkBlockGroup(id, payload)),
    assignWorkBlockGroup: (ids, groupId) => saveGroupChange(() => assignLocalWorkBlockGroup(ids, groupId)),
    mergeWorkBlocks: async (ids) => { await saveGroupChange(() => mergeLocalWorkBlocks(ids)) },
    splitWorkBlock: (id, boundary) => saveGroupChange(() => splitLocalWorkBlock(id, boundary)),
    createTag,
    updateTag,
    deleteTag,
  }
}
