import { useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { AppHeader } from './components/AppHeader'
import { StatusLine } from './components/StatusLine'
import { TagsPage } from './features/tags/TagsPage'
import { useTagEditor } from './features/tags/useTagEditor'
import { TimeTrackerControls } from './features/tracking/TimeTrackerControls'
import { useTimeTracking } from './features/tracking/useTimeTracking'
import { SettingsPage } from './features/settings/SettingsPage'
import { StatisticsPage } from './features/statistics/StatisticsPage'
import { CalendarPage } from './features/work-blocks/CalendarPage'
import { createCalendarEvents } from './features/work-blocks/calendarEvents'
import { ListPage } from './features/work-blocks/ListPage'
import type { ActiveTracking } from './features/work-blocks/ListPage'
import { WorkBlockContextMenu } from './features/work-blocks/WorkBlockContextMenu'
import { WorkBlockEditorModal } from './features/work-blocks/WorkBlockEditorModal'
import { useWorkBlockEditor } from './features/work-blocks/useWorkBlockEditor'
import type { ViewMode } from './features/work-blocks/types'
import { formatTotalDuration } from './utils/dateTime'
import { useWorkspaceData } from './features/workspace/useWorkspaceData'
import './App.css'

function App() {
  const [viewMode, setViewMode] = useState<ViewMode>('calendar')
  const workspace = useWorkspaceData()
  const workBlockEditor = useWorkBlockEditor(workspace, setViewMode)
  const tagEditor = useTagEditor(workspace, workBlockEditor.removeTagReference)
  const tracking = useTimeTracking(workspace)

  const calendarEvents = useMemo(
    () =>
      createCalendarEvents(
        workspace.workBlocks,
        tracking.trackingStartedAt,
        tracking.trackingElapsedMs,
        tracking.trackingDraft.tagIds,
        tracking.trackingDraft.title,
        workspace.tags,
      ),
    [
      tracking.trackingElapsedMs,
      tracking.trackingDraft.tagIds,
      tracking.trackingDraft.title,
      tracking.trackingStartedAt,
      workspace.tags,
      workspace.workBlocks,
    ],
  )

  const activeTracking = useMemo<ActiveTracking | null>(() => {
    if (!tracking.trackingStartedAt) {
      return null
    }

    const title = tracking.trackingDraft.title.trim() || '追蹤中…'

    return {
      title: tracking.isPaused ? `${title}（暫停中）` : title,
      startedAt: tracking.trackingStartedAt.toISOString(),
      endedAt: new Date(
        tracking.trackingStartedAt.getTime() + Math.max(tracking.trackingElapsedMs, 1000),
      ).toISOString(),
      tags: workspace.tags.filter((tag) => tracking.trackingDraft.tagIds.includes(tag.id)),
    }
  }, [
    tracking.isPaused,
    tracking.trackingElapsedMs,
    tracking.trackingDraft.tagIds,
    tracking.trackingDraft.title,
    tracking.trackingStartedAt,
    workspace.tags,
  ])

  function openTrackingEditor() {
    if (!tracking.trackingStartedAt) {
      return
    }

    workBlockEditor.openTrackingEditor(
      tracking.trackingStartedAt,
      new Date(tracking.trackingStartedAt.getTime() + Math.max(tracking.trackingElapsedMs, 1000)),
      tracking.trackingDraft,
    )
  }

  function handleBlockSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    if (workBlockEditor.isTrackingEdit) {
      if (tracking.commitTrackingEdit(workBlockEditor.blockForm)) {
        workBlockEditor.closeEditor()
      }
      return
    }

    void workBlockEditor.saveBlock()
  }

  function handleTimeTrackToggle() {
    void tracking.toggleTimeTrack().then((created) => {
      if (created) {
        workBlockEditor.openEditor(created)
      }
    })
  }

  return (
    <main className={`app-shell${viewMode === 'calendar' ? ' app-shell--fill' : ''}`}>
      <AppHeader viewMode={viewMode} onViewModeChange={setViewMode} />
      <StatusLine status={workspace.status} />

      {viewMode === 'settings' ? (
        <SettingsPage isSaving={workspace.isSaving} onRunSync={workspace.runSync} />
      ) : viewMode === 'tags' ? (
        <TagsPage
          editingTagId={tagEditor.editingTagId}
          isSaving={workspace.isSaving}
          tags={workspace.tags}
          tagForm={tagEditor.tagForm}
          setTagForm={tagEditor.setTagForm}
          onEdit={tagEditor.editTag}
          onRemove={tagEditor.removeTag}
          onReset={tagEditor.resetTagForm}
          onSubmit={tagEditor.saveTag}
        />
      ) : viewMode === 'statistics' ? (
        <section className="workspace single">
          <div className="surface main-surface">
            <div className="surface-header">
              <div>
                <h2>統計</h2>
                <p>依標籤統計時數</p>
              </div>
            </div>
            <StatisticsPage workBlocks={workspace.workBlocks} />
          </div>
        </section>
      ) : (
        <section className="workspace single">
          <div className="surface main-surface">
            <div className="surface-header">
              <div>
                <h2>{viewMode === 'calendar' ? '日曆' : '清單'}</h2>
                <p>{formatTotalDuration(workspace.workBlocks)}</p>
              </div>
              <TimeTrackerControls
                tags={workspace.tags}
                workBlocks={workspace.workBlocks}
                isSaving={workspace.isSaving}
                tracking={tracking}
                onToggle={handleTimeTrackToggle}
              />
            </div>

            {viewMode === 'calendar' ? (
              <CalendarPage
                events={calendarEvents}
                onSelect={(selection) => void workBlockEditor.handleCalendarSelect(selection)}
                onEventDrop={(eventDrop) => void workBlockEditor.handleEventDrop(eventDrop)}
                onEventResize={(eventResize) => void workBlockEditor.handleEventResize(eventResize)}
                onEventClick={(eventClick) => workBlockEditor.handleEventClick(eventClick, openTrackingEditor)}
                onEventDidMount={workBlockEditor.handleEventDidMount}
              />
            ) : (
              <ListPage
                activeTracking={activeTracking}
                onSelectTracking={openTrackingEditor}
                onSelect={workBlockEditor.openEditor}
                onStartTracking={(title, tagIds) => void tracking.startTracking(title, tagIds)}
                selectedBlockId={workBlockEditor.selectedBlockId}
                workBlocks={workspace.workBlocks}
              />
            )}
          </div>
        </section>
      )}

      {workBlockEditor.isEditorOpen ? (
        <WorkBlockEditorModal
          blockForm={workBlockEditor.blockForm}
          isSaving={workspace.isSaving}
          isTracking={workBlockEditor.isTrackingEdit}
          selectedBlock={workBlockEditor.selectedBlock}
          tags={workspace.tags}
          workBlocks={workspace.workBlocks}
          onClose={workBlockEditor.closeEditor}
          onDelete={() => void workBlockEditor.removeSelectedBlock()}
          onSubmit={handleBlockSubmit}
          onTagToggle={workBlockEditor.toggleBlockTag}
          onUpdate={workBlockEditor.updateBlockForm}
        />
      ) : null}

      {workBlockEditor.contextMenu ? (
        <WorkBlockContextMenu
          contextMenu={workBlockEditor.contextMenu}
          onEdit={workBlockEditor.handleContextEdit}
          onDelete={workBlockEditor.handleContextDelete}
          onStartTracking={(blockId) =>
            workBlockEditor.handleContextStartTracking(blockId, (title, tagIds) => {
              void tracking.startTracking(title, tagIds)
            })
          }
        />
      ) : null}
    </main>
  )
}

export default App
