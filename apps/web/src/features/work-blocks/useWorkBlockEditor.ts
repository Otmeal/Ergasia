import type { DateSelectArg, EventClickArg, EventDropArg, EventMountArg } from '@fullcalendar/core'
import type { EventResizeDoneArg } from '@fullcalendar/interaction'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { WorkBlock, WorkBlockPayload } from '../../types'
import { addMinutes } from '../../utils/dateTime'
import { getErrorMessage } from '../../utils/presentation'
import type { WorkspaceData } from '../workspace/useWorkspaceData'
import type { TrackingSession } from '../tracking/types'
import { blockToForm, createEmptyBlockForm, formToPayload } from './form'
import type { BlockForm, ViewMode } from './types'

export type ContextMenuState = { blockId: string; x: number; y: number } | null

export type WorkBlockEditor = {
  selectedBlockId: string | null
  selectedBlock: WorkBlock | null
  blockForm: BlockForm
  isEditorOpen: boolean
  isTrackingEdit: boolean
  contextMenu: ContextMenuState
  selectBlock: (block: WorkBlock) => void
  openEditor: (block: WorkBlock) => void
  openTrackingEditor: (session: TrackingSession) => void
  splitSelectedBlock: (boundary: number) => Promise<void>
  closeEditor: () => void
  saveBlock: () => Promise<void>
  deleteBlock: (blockId: string) => Promise<void>
  removeSelectedBlock: () => Promise<void>
  updateBlockForm: <Key extends keyof BlockForm>(key: Key, value: BlockForm[Key]) => void
  toggleBlockTag: (tagId: string) => void
  removeTagReference: (tagId: string) => void
  handleCalendarSelect: (selection: DateSelectArg) => Promise<void>
  handleEventDrop: (eventDrop: EventDropArg) => Promise<void>
  handleEventResize: (eventResize: EventResizeDoneArg) => Promise<void>
  handleEventClick: (eventClick: EventClickArg, onTrackingClick: () => void) => void
  handleEventDidMount: (info: EventMountArg) => void
  handleContextEdit: (blockId: string) => void
  handleContextDelete: (blockId: string) => void
  handleContextStartTracking: (
    blockId: string,
    onStart: (title: string, tagIds: string[]) => void,
  ) => void
}

export function useWorkBlockEditor(
  workspace: WorkspaceData,
  setViewMode: (updater: (current: ViewMode) => ViewMode) => void,
): WorkBlockEditor {
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null)
  const [blockForm, setBlockForm] = useState<BlockForm>(() => createEmptyBlockForm())
  const [isEditorOpen, setIsEditorOpen] = useState(false)
  const [isTrackingEdit, setIsTrackingEdit] = useState(false)
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null)

  const selectedBlock = useMemo(
    () => workspace.workBlocks.find((block) => block.id === selectedBlockId) ?? null,
    [selectedBlockId, workspace.workBlocks],
  )

  const selectBlock = useCallback(
    (block: WorkBlock) => {
      setSelectedBlockId(block.id)
      setBlockForm(blockToForm(block))
      setViewMode((current) => (current === 'tags' ? 'list' : current))
    },
    [setViewMode],
  )

  const openEditor = useCallback(
    (block: WorkBlock) => {
      setIsTrackingEdit(false)
      selectBlock(block)
      setIsEditorOpen(true)
    },
    [selectBlock],
  )

  const openTrackingEditor = useCallback(
    (session: TrackingSession) => {
      setSelectedBlockId(null)
      setBlockForm({
        ...session.draft,
        startedAt: '',
        endedAt: '',
        segments: session.segments,
        openStartedAt: session.openStartedAt,
      })
      setIsTrackingEdit(true)
      setIsEditorOpen(true)
    },
    [],
  )

  const closeEditor = useCallback(() => {
    setIsEditorOpen(false)
    setIsTrackingEdit(false)
  }, [])

  useEffect(() => {
    if (!contextMenu) {
      return
    }

    const close = () => setContextMenu(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setContextMenu(null)
      }
    }

    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKeyDown)

    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [contextMenu])

  const saveBlock = useCallback(async () => {
    try {
      if (selectedBlockId && !selectedBlock) throw new Error('時間區塊不存在。')
      const payload = formToPayload(blockForm)
      let saved: WorkBlock
      if (selectedBlock) {
        const patch: Partial<WorkBlockPayload> = {}
        if (selectedBlock.title !== payload.title) patch.title = payload.title
        if ((selectedBlock.notes ?? '') !== payload.notes) patch.notes = payload.notes
        if (JSON.stringify(selectedBlock.tags.map((tag) => tag.id)) !== JSON.stringify(payload.tagIds)) {
          patch.tagIds = payload.tagIds
        }
        if (JSON.stringify(selectedBlock.segments) !== JSON.stringify(payload.segments)) patch.segments = payload.segments
        saved = Object.keys(patch).length ? await workspace.updateWorkBlock(selectedBlock.id, patch) : selectedBlock
      } else {
        saved = await workspace.createWorkBlock(payload)
      }

      selectBlock(saved)
      setIsEditorOpen(false)
      workspace.setStatus(selectedBlock ? '時間區塊已更新。' : '時間區塊已建立。')
      void workspace.runSync()
    } catch (error: unknown) {
      workspace.setStatus(getErrorMessage(error))
    }
  }, [blockForm, selectedBlock, selectedBlockId, selectBlock, workspace])

  const splitSelectedBlock = useCallback(async (boundary: number) => {
    if (!selectedBlock) return
    try {
      const second = await workspace.splitWorkBlock(selectedBlock.id, boundary)
      openEditor(second)
      workspace.setStatus('已拆分時間區塊。')
    } catch (error: unknown) {
      workspace.setStatus(getErrorMessage(error))
    }
  }, [openEditor, selectedBlock, workspace])

  const deleteBlock = useCallback(
    async (blockId: string) => {
      try {
        await workspace.deleteWorkBlock(blockId)

        if (selectedBlockId === blockId) {
          setSelectedBlockId(null)
          setBlockForm(createEmptyBlockForm())
          setIsEditorOpen(false)
        }

        workspace.setStatus('時間區塊已刪除。')
        void workspace.runSync()
      } catch (error: unknown) {
        workspace.setStatus(getErrorMessage(error))
      }
    },
    [selectedBlockId, workspace],
  )

  const removeSelectedBlock = useCallback(async () => {
    if (selectedBlockId) {
      await deleteBlock(selectedBlockId)
    }
  }, [deleteBlock, selectedBlockId])

  const updateBlockForm = useCallback(<Key extends keyof BlockForm>(key: Key, value: BlockForm[Key]) => {
    setBlockForm((current) => ({ ...current, [key]: value }))
  }, [])

  const toggleBlockTag = useCallback((tagId: string) => {
    setBlockForm((current) => ({
      ...current,
      tagIds: current.tagIds.includes(tagId)
        ? current.tagIds.filter((id) => id !== tagId)
        : [...current.tagIds, tagId],
    }))
  }, [])

  const removeTagReference = useCallback((tagId: string) => {
    setBlockForm((current) => ({
      ...current,
      tagIds: current.tagIds.filter((currentTagId) => currentTagId !== tagId),
    }))
  }, [])

  const handleCalendarSelect = useCallback(
    async (selection: DateSelectArg) => {
      selection.view.calendar.unselect()

      try {
        const payload = formToPayload({
          ...createEmptyBlockForm(selection.start, selection.end),
          title: '未命名時間區塊',
        })
        const created = await workspace.createWorkBlock(payload)

        openEditor(created)
        workspace.setStatus('時間區塊已建立。')
        void workspace.runSync()
      } catch (error: unknown) {
        workspace.setStatus(getErrorMessage(error))
      }
    },
    [openEditor, workspace],
  )

  const persistCalendarMove = useCallback(
    async (id: string, start: Date | null, end: Date | null, revert: () => void) => {
      if (!start) {
        revert()
        return
      }

      const endedAt = end ?? addMinutes(start, 30)

      try {
        const updated = await workspace.updateWorkBlock(id, {
          startedAt: start.toISOString(),
          endedAt: endedAt.toISOString(),
        })

        if (selectedBlockId === id) {
          selectBlock(updated)
        }

        workspace.setStatus('時間區塊時間已更新。')
        void workspace.runSync()
      } catch (error: unknown) {
        revert()
        workspace.setStatus(getErrorMessage(error))
      }
    },
    [selectedBlockId, selectBlock, workspace],
  )

  const handleEventDrop = useCallback(
    async (eventDrop: EventDropArg) =>
      persistCalendarMove(
        eventDrop.event.id,
        eventDrop.event.start,
        eventDrop.event.end,
        eventDrop.revert,
      ),
    [persistCalendarMove],
  )

  const handleEventResize = useCallback(
    async (eventResize: EventResizeDoneArg) =>
      persistCalendarMove(
        eventResize.event.id,
        eventResize.event.start,
        eventResize.event.end,
        eventResize.revert,
      ),
    [persistCalendarMove],
  )

  const handleEventClick = useCallback(
    (eventClick: EventClickArg, onTrackingClick: () => void) => {
      if (eventClick.event.extendedProps.isTracking) {
        onTrackingClick()
        return
      }

      const block = workspace.workBlocks.find((item) => item.id === eventClick.event.extendedProps.workBlockId)

      if (block) {
        openEditor(block)
      }
    },
    [openEditor, workspace.workBlocks],
  )

  const handleEventDidMount = useCallback((info: EventMountArg) => {
    const blockId = info.event.extendedProps.workBlockId
    if (typeof blockId !== 'string') return

    info.el.addEventListener('contextmenu', (event) => {
      event.preventDefault()
      setContextMenu({ blockId, x: event.clientX, y: event.clientY })
    })
  }, [])

  const handleContextEdit = useCallback(
    (blockId: string) => {
      const block = workspace.workBlocks.find((item) => item.id === blockId)
      setContextMenu(null)

      if (block) {
        openEditor(block)
      }
    },
    [openEditor, workspace.workBlocks],
  )

  const handleContextDelete = useCallback(
    (blockId: string) => {
      setContextMenu(null)
      void deleteBlock(blockId)
    },
    [deleteBlock],
  )

  const handleContextStartTracking = useCallback(
    (blockId: string, onStart: (title: string, tagIds: string[]) => void) => {
      const block = workspace.workBlocks.find((item) => item.id === blockId)
      setContextMenu(null)

      if (block) {
        onStart(block.title, block.tags.map((tag) => tag.id))
      }
    },
    [workspace.workBlocks],
  )

  return {
    selectedBlockId,
    selectedBlock,
    blockForm,
    isEditorOpen,
    isTrackingEdit,
    contextMenu,
    selectBlock,
    openEditor,
    openTrackingEditor,
    splitSelectedBlock,
    closeEditor,
    saveBlock,
    deleteBlock,
    removeSelectedBlock,
    updateBlockForm,
    toggleBlockTag,
    removeTagReference,
    handleCalendarSelect,
    handleEventDrop,
    handleEventResize,
    handleEventClick,
    handleEventDidMount,
    handleContextEdit,
    handleContextDelete,
    handleContextStartTracking,
  }
}
