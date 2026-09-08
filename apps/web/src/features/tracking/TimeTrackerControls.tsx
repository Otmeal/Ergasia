import { useMemo } from 'react'
import { TitleSuggestInput } from '../../components/TitleSuggestInput'
import type { Tag, WorkBlock } from '../../types'
import { formatElapsed } from '../../utils/dateTime'
import type { TimeTracking } from './useTimeTracking'

type TimeTrackerControlsProps = {
  tags: Tag[]
  workBlocks: WorkBlock[]
  isSaving: boolean
  tracking: TimeTracking
  onToggle: () => void
}

export function TimeTrackerControls({
  tags,
  workBlocks,
  isSaving,
  tracking,
  onToggle,
}: TimeTrackerControlsProps) {
  const trackingTags = useMemo(
    () => tags.filter((tag) => tracking.trackingDraft.tagIds.includes(tag.id)),
    [tags, tracking.trackingDraft.tagIds],
  )

  return (
    <div className="track-controls">
      <TitleSuggestInput
        wrapperClassName="track-title-suggest"
        inputClassName="track-title-field"
        placeholder={tracking.trackingStartedAt ? '追蹤中的標題' : '準備追蹤的標題'}
        ariaLabel="追蹤標題"
        value={tracking.trackingDraft.title}
        onChange={tracking.updateTrackingTitle}
        onPick={tracking.applyTitleSuggestion}
        workBlocks={workBlocks}
        tags={tags}
        selectedTagIds={tracking.trackingDraft.tagIds}
      />
      <div className="track-tag-select">
        <button
          type="button"
          className={tracking.trackingTagPickerOpen ? 'icon-button active' : 'icon-button'}
          aria-label="選擇追蹤標籤"
          aria-expanded={tracking.trackingTagPickerOpen}
          onClick={() => tracking.setTrackingTagPickerOpen((open) => !open)}
        >
          🏷
          {trackingTags.length > 0 ? (
            <span className="track-tag-count">{trackingTags.length}</span>
          ) : null}
        </button>
        {tracking.trackingTagPickerOpen ? (
          <fieldset className="tag-picker track-tag-picker">
            <legend>追蹤標籤</legend>
            {tags.length === 0 ? (
              <p className="muted">尚無標籤。</p>
            ) : (
              tags.map((tag) => (
                <label key={tag.id}>
                  <input
                    checked={tracking.trackingDraft.tagIds.includes(tag.id)}
                    type="checkbox"
                    onChange={() => tracking.toggleTrackingTag(tag.id)}
                  />
                  <span className="color-dot" style={{ backgroundColor: tag.color }} />
                  <span>{tag.name}</span>
                </label>
              ))
            )}
          </fieldset>
        ) : null}
      </div>
      <input
        className="elapsed-field"
        type="text"
        inputMode="numeric"
        aria-label="已追蹤時間"
        value={
          tracking.elapsedEditing
            ? tracking.elapsedDraft
            : tracking.trackingStartedAt
              ? formatElapsed(tracking.trackingElapsedMs)
              : '00:00:00'
        }
        disabled={!tracking.trackingStartedAt}
        onFocus={tracking.beginEditElapsed}
        onChange={(event) => tracking.setElapsedDraft(event.target.value)}
        onBlur={tracking.commitElapsed}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.currentTarget.blur()
          } else if (event.key === 'Escape') {
            tracking.cancelEditElapsed()
          }
        }}
      />
      {tracking.trackingStartedAt ? (
        <button
          type="button"
          className="icon-button"
          aria-label={tracking.isPaused ? '繼續計時' : '暫停計時'}
          onClick={() => {
            if (tracking.isPaused) {
              void tracking.resumeTracking()
            } else {
              void tracking.pauseTracking()
            }
          }}
        >
          {tracking.isPaused ? '▶' : '⏸'}
        </button>
      ) : null}
      <button
        type="button"
        className={tracking.trackingStartedAt ? 'danger-action' : 'primary-action'}
        disabled={isSaving}
        onClick={onToggle}
      >
        {tracking.trackingStartedAt ? '停止追蹤' : '開始追蹤時間'}
      </button>
    </div>
  )
}
