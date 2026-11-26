import { useState } from 'react'
import type { FormEvent, MouseEvent } from 'react'
import { TitleSuggestInput } from '../../components/TitleSuggestInput'
import { MarkdownPreview } from '../../markdown'
import type { Tag, TimeSegment, WorkBlock } from '../../types'
import { formatElapsed, parseElapsed, segmentsDurationMs } from '../../utils/dateTime'
import type { BlockForm } from './types'

type WorkBlockEditorModalProps = {
  blockForm: BlockForm
  isSaving: boolean
  isTracking: boolean
  trackingNow: number
  selectedBlock: WorkBlock | null
  tags: Tag[]
  workBlocks: WorkBlock[]
  onClose: () => void
  onDelete: () => void
  onSplit: (boundary: number) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  onTagToggle: (tagId: string) => void
  onUpdate: <Key extends keyof BlockForm>(key: Key, value: BlockForm[Key]) => void
}

export function WorkBlockEditorModal({
  blockForm,
  isSaving,
  isTracking,
  trackingNow,
  selectedBlock,
  tags,
  workBlocks,
  onClose,
  onDelete,
  onSplit,
  onSubmit,
  onTagToggle,
  onUpdate,
}: WorkBlockEditorModalProps) {
  const heading = isTracking ? '編輯追蹤中區塊' : selectedBlock ? '編輯' : '新增'
  const selectedTags = tags.filter((tag) => blockForm.tagIds.includes(tag.id))
  const [tagPickerOpen, setTagPickerOpen] = useState(false)
  const [notesPreview, setNotesPreview] = useState(false)
  const [durationDraft, setDurationDraft] = useState<string | null>(null)
  const closedSegments = blockForm.segments ?? [{ startedAt: blockForm.startedAt, endedAt: blockForm.endedAt }]
  const runningMs = blockForm.openStartedAt ? Math.max(0, trackingNow - Date.parse(blockForm.openStartedAt)) : 0
  const durationMs = segmentsDurationMs(closedSegments) + (Number.isFinite(runningMs) ? runningMs : 0)
  const durationEditable = !isTracking && closedSegments.length === 1
  const canSplit = Boolean(selectedBlock
    && selectedBlock.title === blockForm.title
    && (selectedBlock.notes ?? '') === blockForm.notes
    && JSON.stringify(selectedBlock.segments) === JSON.stringify(blockForm.segments)
    && JSON.stringify(selectedBlock.tags.map((tag) => tag.id)) === JSON.stringify(blockForm.tagIds))

  function updateSegment(index: number, key: keyof TimeSegment, value: string) {
    if (!blockForm.segments) {
      onUpdate(key, value)
      return
    }
    onUpdate('segments', closedSegments.map((segment, itemIndex) =>
      itemIndex === index ? { ...segment, [key]: value } : segment,
    ))
  }

  function commitDuration() {
    if (durationDraft === null) return
    const ms = parseElapsed(durationDraft)
    setDurationDraft(null)
    if (ms === null || !durationEditable) return
    const end = new Date(Date.parse(closedSegments[0].startedAt) + ms)
    if (Number.isFinite(end.getTime())) updateSegment(0, 'endedAt', end.toISOString())
  }

  function handleOverlayMouseDown(event: MouseEvent<HTMLDivElement>) {
    if (event.target === event.currentTarget) {
      onClose()
    }
  }

  return (
    <div className="modal-overlay" role="presentation" onMouseDown={handleOverlayMouseDown}>
      <div className="modal-card work-block-editor-modal surface" role="dialog" aria-modal="true">
        <div className="surface-header editor-header">
          <h2>{heading}</h2>
          <button type="button" className="icon-button" aria-label="關閉" onClick={onClose}>
            ✕
          </button>
        </div>

        <form className="editor-form block-editor-form" onSubmit={onSubmit}>
          <TitleSuggestInput
            required
            inputClassName="title-input"
            placeholder="標題"
            ariaLabel="標題"
            value={blockForm.title}
            onChange={(value) => onUpdate('title', value)}
            onPick={(title, tagIds) => {
              onUpdate('title', title)
              onUpdate('tagIds', tagIds)
            }}
            workBlocks={workBlocks}
            tags={tags}
            selectedTagIds={blockForm.tagIds}
          />

          <div className="tag-row-inline">
            {selectedTags.length === 0 ? (
              <span className="muted">未加標籤</span>
            ) : (
              selectedTags.map((tag) => (
                <span key={tag.id} className="tag-pill" style={{ borderColor: tag.color }}>
                  <span className="color-dot" style={{ backgroundColor: tag.color }} />
                  {tag.name}
                </span>
              ))
            )}
            <button
              type="button"
              className={tagPickerOpen ? 'icon-button active' : 'icon-button'}
              aria-label="選擇標籤"
              aria-expanded={tagPickerOpen}
              onClick={() => setTagPickerOpen((open) => !open)}
            >
              🏷
            </button>
          </div>

          {tagPickerOpen ? (
            <fieldset className="tag-picker">
              <legend>標籤</legend>
              {tags.length === 0 ? (
                <p className="muted">尚無標籤。</p>
              ) : (
                tags.map((tag) => (
                  <label key={tag.id}>
                    <input
                      checked={blockForm.tagIds.includes(tag.id)}
                      type="checkbox"
                      onChange={() => onTagToggle(tag.id)}
                    />
                    <span className="color-dot" style={{ backgroundColor: tag.color }} />
                    <span>{tag.name}</span>
                  </label>
                ))
              )}
            </fieldset>
          ) : null}

          <fieldset className="work-block-segments">
            <legend>計時片段</legend>
            {closedSegments.map((segment, index) => (
              <div className="work-block-segment" key={index}>
                <label>開始
                  <input
                    required
                    type="datetime-local"
                    step="1"
                    aria-label={`片段 ${index + 1} 開始`}
                    value={dateTimeInput(segment.startedAt)}
                    onChange={(event) => updateSegment(index, 'startedAt', event.target.value)}
                  />
                </label>
                <label>結束
                  <input
                    required
                    type="datetime-local"
                    step="1"
                    aria-label={`片段 ${index + 1} 結束`}
                    value={dateTimeInput(segment.endedAt)}
                    onChange={(event) => updateSegment(index, 'endedAt', event.target.value)}
                  />
                </label>
                {selectedBlock && index < closedSegments.length - 1 ? (
                  <button
                    type="button"
                    className="link-button"
                    disabled={isSaving || !canSplit}
                    title={canSplit ? undefined : '請先儲存變更'}
                    onClick={() => onSplit(index + 1)}
                  >
                    從此拆分
                  </button>
                ) : null}
              </div>
            ))}
            {blockForm.openStartedAt !== null && blockForm.openStartedAt !== undefined ? (
              <div className="work-block-segment">
                <label>目前片段開始
                  <input
                    required
                    type="datetime-local"
                    step="1"
                    value={dateTimeInput(blockForm.openStartedAt)}
                    onChange={(event) => onUpdate('openStartedAt', event.target.value)}
                  />
                </label>
                <span className="time-tracking">追蹤中…</span>
              </div>
            ) : null}
            <label className="work-block-duration">工時
              <input
                className="time-duration-field"
                type="text"
                inputMode="numeric"
                aria-label="總時間"
                readOnly={!durationEditable}
                value={durationDraft ?? formatElapsed(durationMs)}
                onFocus={() => { if (durationEditable) setDurationDraft(formatElapsed(durationMs)) }}
                onChange={(event) => setDurationDraft(event.target.value)}
                onBlur={commitDuration}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    event.currentTarget.blur()
                  } else if (event.key === 'Escape') {
                    setDurationDraft(null)
                  }
                }}
              />
            </label>
          </fieldset>

          <div className="notes-section">
            <div className="notes-header">
              <span>Notes</span>
              <button
                type="button"
                className="notes-toggle"
                onClick={() => setNotesPreview((preview) => !preview)}
              >
                {notesPreview ? '編輯' : '預覽'}
              </button>
            </div>
            {notesPreview ? (
              <div className="markdown-panel">
                <MarkdownPreview source={blockForm.notes} />
              </div>
            ) : (
              <textarea
                rows={12}
                aria-label="Notes"
                placeholder="支援 Markdown"
                value={blockForm.notes}
                onChange={(event) => onUpdate('notes', event.target.value)}
              />
            )}
          </div>

          <div className="form-actions editor-footer">
            {selectedBlock ? (
              <button type="button" className="delete-link" disabled={isSaving} onClick={onDelete}>
                刪除
              </button>
            ) : (
              <span />
            )}
            <button type="submit" className="primary-action" disabled={isSaving}>
              儲存
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

function dateTimeInput(value: string): string {
  if (!value.endsWith('Z')) return value
  const date = new Date(value)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19)
}
