import { useCallback, useId, useState } from 'react'
import { TagPills } from '../../components/TagPills'
import { MarkdownPreview } from '../../markdown'
import type { Tag, WorkBlock, WorkBlockGroup, WorkBlockGroupPayload } from '../../types'
import { formatMinutes, formatRange, workBlockDurationMs } from '../../utils/dateTime'
import { getErrorMessage } from '../../utils/presentation'

type GroupsProps = {
  groups: WorkBlockGroup[]
  blocks: WorkBlock[]
  tags: Tag[]
  focusId: string | null
  isSaving: boolean
  onSelect: (block: WorkBlock) => void
  onUpdateGroup: (id: string, payload: Partial<WorkBlockGroupPayload>) => Promise<void>
}

export function WorkBlockGroups({
  groups, blocks, tags, focusId, isSaving, onSelect, onUpdateGroup,
}: GroupsProps) {
  if (!groups.length) {
    return <p className="empty-state">尚無區塊組。選取工作區塊即可建立。</p>
  }

  return (
    <div className="work-block-groups">
      {groups.map((group) => (
        <GroupCard
          key={group.id}
          group={group}
          blocks={blocks.filter((block) => block.groupId === group.id)}
          tags={tags}
          focused={group.id === focusId}
          isSaving={isSaving}
          onSelect={onSelect}
          onSave={(payload) => onUpdateGroup(group.id, payload)}
        />
      ))}
    </div>
  )
}

type GroupCardProps = Pick<GroupsProps, 'blocks' | 'tags' | 'isSaving' | 'onSelect'> & {
  group: WorkBlockGroup
  focused: boolean
  onSave: (payload: WorkBlockGroupPayload) => Promise<void>
}

function GroupCard({ group, blocks, tags, focused, isSaving, onSelect, onSave }: GroupCardProps) {
  const [editing, setEditing] = useState(false)
  const totalMs = blocks.reduce((sum, block) => sum + workBlockDurationMs(block), 0)
  const reveal = useCallback((element: HTMLElement | null) => {
    element?.scrollIntoView({ block: 'nearest' })
  }, [])

  return (
    <section
      className="work-block-group surface"
      ref={focused ? reveal : undefined}
    >
      {editing ? (
        <WorkBlockGroupForm
          defaults={{ title: group.title, notes: group.notes ?? '', tagIds: group.tags.map((tag) => tag.id) }}
          tags={tags}
          isSaving={isSaving}
          submitLabel="儲存"
          onCancel={() => setEditing(false)}
          onSave={async (payload) => {
            await onSave(payload)
            setEditing(false)
          }}
        />
      ) : (
        <>
          <div className="group-card-heading">
            <h2>{group.title}</h2>
            <button type="button" onClick={() => setEditing(true)}>編輯區塊組</button>
          </div>
          <TagPills tags={group.tags} />
          {group.notes && <div className="markdown-panel"><MarkdownPreview source={group.notes} /></div>}
        </>
      )}
      <p>共 {blocks.length} 筆・{formatMinutes(Math.round(totalMs / 60_000))}</p>
      {blocks.length ? (
        <ul className="group-members">
          {blocks.map((block) => (
            <li key={block.id}>
              <button type="button" className="link-button" onClick={() => onSelect(block)}>{block.title}</button>
              <span> {formatRange(block.startedAt, block.endedAt)} </span>
              <span>{formatMinutes(Math.round(workBlockDurationMs(block) / 60_000))}</span>
              {block.notes && (
                <details>
                  <summary>區塊筆記</summary>
                  <div className="markdown-panel"><MarkdownPreview source={block.notes} /></div>
                </details>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="muted">此組尚無工作區塊。</p>}
    </section>
  )
}

type GroupFormProps = {
  defaults: WorkBlockGroupPayload
  tags: Tag[]
  isSaving: boolean
  submitLabel: string
  onCancel: () => void
  onSave: (payload: WorkBlockGroupPayload) => Promise<void>
}

export function WorkBlockGroupForm({ defaults, tags, isSaving, submitLabel, onCancel, onSave }: GroupFormProps) {
  const notesId = useId()
  const [title, setTitle] = useState(defaults.title)
  const [notes, setNotes] = useState(defaults.notes ?? '')
  const [tagIds, setTagIds] = useState(defaults.tagIds ?? [])
  const [preview, setPreview] = useState(false)
  const [error, setError] = useState('')

  async function save() {
    setError('')
    try {
      await onSave({ title, notes, tagIds })
    } catch (cause: unknown) {
      setError(getErrorMessage(cause))
    }
  }

  function toggleTag(id: string) {
    setTagIds((ids) => ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id])
  }

  return (
    <form className="group-edit-form" onSubmit={(event) => {
      event.preventDefault()
      void save()
    }}>
      <label>區塊組標題 <input required value={title} onChange={(event) => setTitle(event.target.value)} /></label>
      {tags.length > 0 && (
        <fieldset className="tag-picker">
          <legend>標籤</legend>
          {tags.map((tag) => (
            <label key={tag.id}>
              <input type="checkbox" checked={tagIds.includes(tag.id)} onChange={() => toggleTag(tag.id)} />
              <span className="color-dot" style={{ backgroundColor: tag.color }} />
              {tag.name}
            </label>
          ))}
        </fieldset>
      )}
      <div className="notes-header">
        <label htmlFor={notesId}>整組筆記</label>
        <button type="button" className="notes-toggle" onClick={() => setPreview((current) => !current)}>
          {preview ? '編輯' : '預覽'}
        </button>
      </div>
      {preview ? (
        <div className="markdown-panel"><MarkdownPreview source={notes} /></div>
      ) : (
        <textarea id={notesId} placeholder="支援 Markdown" rows={5} value={notes} onChange={(event) => setNotes(event.target.value)} />
      )}
      {error && <p role="alert" className="group-error">{error}</p>}
      <div>
        <button type="submit" disabled={isSaving}>{submitLabel}</button>{' '}
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </form>
  )
}
