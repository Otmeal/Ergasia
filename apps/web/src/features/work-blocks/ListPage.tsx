import { Fragment, useMemo, useState } from 'react'
import { TagPills } from '../../components/TagPills'
import type { Tag, TimeSegment, WorkBlock, WorkBlockGroup, WorkBlockGroupPayload } from '../../types'
import { formatMinutes, formatPeriodLabel, formatRange, periodKey, periodStart, segmentsDurationMs, splitSegmentsByDay } from '../../utils/dateTime'
import type { ListPeriod } from '../../utils/dateTime'
import { getErrorMessage } from '../../utils/presentation'
import { WorkBlockGroupForm, WorkBlockGroups } from './WorkBlockGroups'
import './workBlockGroups.css'

type ListPageProps = {
  activeTracking: ActiveTracking | null
  onSelectTracking: () => void
  onSelect: (block: WorkBlock) => void
  onStartTracking: (title: string, tagIds: string[]) => void
  selectedBlockId: string | null
  workBlocks: WorkBlock[]
  workBlockGroups: WorkBlockGroup[]
  tags: Tag[]
  isSaving: boolean
  onCreateGroup: (blockIds: string[], payload: WorkBlockGroupPayload) => Promise<void>
  onUpdateGroup: (id: string, payload: Partial<WorkBlockGroupPayload>) => Promise<void>
  onAssignGroup: (blockIds: string[], groupId: string) => Promise<void>
  onMergeBlocks: (blockIds: string[]) => Promise<void>
}

export type ActiveTracking = {
  title: string
  startedAt: string
  endedAt: string
  segments: TimeSegment[]
  tags: Tag[]
}

type Entry = { block: WorkBlock; segments: TimeSegment[] }
type Section = { key: string; label: string; start: number; entries: Map<string, Entry> }

function displayDuration(ms: number) {
  return formatMinutes(Math.round(ms / 60_000))
}

function buildSections(blocks: WorkBlock[], period: ListPeriod): Section[] {
  const sections = new Map<string, Section>()
  for (const block of blocks) {
    for (const segment of splitSegmentsByDay(block.segments)) {
      const key = periodKey(segment.startedAt, period)
      let section = sections.get(key)
      if (!section) {
        section = {
          key,
          label: formatPeriodLabel(segment.startedAt, period),
          start: periodStart(segment.startedAt, period).getTime(),
          entries: new Map(),
        }
        sections.set(key, section)
      }
      const entry = section.entries.get(block.id)
      if (entry) entry.segments.push(segment)
      else section.entries.set(block.id, { block, segments: [segment] })
    }
  }
  return [...sections.values()].sort((left, right) => right.start - left.start)
}

function groupEntries(section: Section): Entry[][] {
  const groups = new Map<string, Entry[]>()
  const entries = [...section.entries.values()].sort(
    (left, right) => right.segments[0].startedAt.localeCompare(left.segments[0].startedAt),
  )
  for (const entry of entries) {
    const { block } = entry
    const key = JSON.stringify([block.groupId, block.title, block.tags.map((tag) => tag.id).sort()])
    const group = groups.get(key)
    if (group) group.push(entry)
    else groups.set(key, [entry])
  }
  return [...groups.values()]
}

export function ListPage({
  activeTracking, onSelectTracking, onSelect, onStartTracking, selectedBlockId,
  workBlocks, workBlockGroups, tags, isSaving, onCreateGroup, onUpdateGroup, onAssignGroup, onMergeBlocks,
}: ListPageProps) {
  const [view, setView] = useState<ListPeriod | 'groups'>('day')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [expanded, setExpanded] = useState<string[]>([])
  const [groupId, setGroupId] = useState('')
  const [focusedGroupId, setFocusedGroupId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const sections = useMemo(() => buildSections(workBlocks, view === 'groups' ? 'day' : view), [workBlocks, view])
  const selected = workBlocks.filter((block) => selectedIds.includes(block.id))
  const first = selected[0]
  const canAssign = selected.length > 0 && selected.every((block) => !block.groupId)

  function clearSelection() {
    setSelectedIds([])
    setCreating(false)
    setError('')
  }

  async function run(action: () => Promise<void>) {
    setError('')
    try {
      await action()
      clearSelection()
    } catch (cause: unknown) {
      setError(getErrorMessage(cause))
    }
  }

  function toggleSelection(id: string) {
    setSelectedIds((ids) => ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id])
  }

  function toggleExpanded(key: string) {
    setExpanded((keys) => keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key])
  }

  function openGroup(id: string) {
    setFocusedGroupId(id)
    setView('groups')
  }

  function reuseButton(block: WorkBlock) {
    return (
      <button
        type="button"
        className="icon-button list-track-button"
        title="以此標題與標籤開始追蹤時間"
        aria-label="以此標題與標籤開始追蹤時間"
        onClick={() => onStartTracking(block.title, block.tags.map((tag) => tag.id))}
      >▶</button>
    )
  }

  function renderEntry({ block, segments }: Entry) {
    const group = workBlockGroups.find((item) => item.id === block.groupId)
    return (
      <tr key={block.id} className={selectedBlockId === block.id ? 'selected' : ''}>
        <td>
          <input
            type="checkbox"
            aria-label={`選取 ${block.title}`}
            checked={selectedIds.includes(block.id)}
            onChange={() => toggleSelection(block.id)}
          />
        </td>
        <td>
          <button type="button" className="link-button" onClick={() => onSelect(block)}>{block.title}</button>
          {group && <button type="button" className="group-link" onClick={() => openGroup(group.id)}>{group.title}</button>}
        </td>
        <td>{segments.map((segment) => formatRange(segment.startedAt, segment.endedAt)).join('、')}</td>
        <td>{displayDuration(segmentsDurationMs(segments))}</td>
        <td><TagPills tags={block.tags} /></td>
        <td className="list-action-cell">{reuseButton(block)}</td>
      </tr>
    )
  }

  function renderGroup(entries: Entry[], sectionKey: string) {
    if (entries.length === 1) return renderEntry(entries[0])
    const { block } = entries[0]
    const key = `${sectionKey}:${block.id}`
    const open = expanded.includes(key) || entries.some((entry) => selectedIds.includes(entry.block.id))
    return (
      <Fragment key={key}>
        <tr className="list-group-row">
          <td />
          <td>
            <button type="button" className="link-button list-group-toggle" aria-expanded={open} onClick={() => toggleExpanded(key)}>
              <span className="list-group-caret" aria-hidden="true">{open ? '▾' : '▸'}</span>
              {block.title}
              <span className="list-group-count">{entries.length}</span>
            </button>
          </td>
          <td />
          <td>{displayDuration(segmentsDurationMs(entries.flatMap((entry) => entry.segments)))}</td>
          <td><TagPills tags={block.tags} /></td>
          <td className="list-action-cell">{reuseButton(block)}</td>
        </tr>
        {open && entries.map(renderEntry)}
      </Fragment>
    )
  }

  return (
    <div className="list-wrap">
      <div className="list-period-toggle" role="group" aria-label="歸類範圍">
        {([['day', '日'], ['week', '週'], ['groups', '區塊組']] as const).map(([value, label]) => (
          <button key={value} type="button" className={`icon-button ${view === value ? 'active' : ''}`} onClick={() => {
            setFocusedGroupId(null)
            setView(value)
          }}>{label}</button>
        ))}
      </div>
      {view === 'groups' ? (
        <WorkBlockGroups
          groups={workBlockGroups} blocks={workBlocks} tags={tags} focusId={focusedGroupId}
          isSaving={isSaving} onSelect={onSelect} onUpdateGroup={onUpdateGroup}
        />
      ) : (
        <>
          {selected.length > 0 && (
            <div className="block-selection-actions">
              <span>已選 {selected.length} 筆</span>
              <button type="button" disabled={!canAssign || isSaving} onClick={() => setCreating(true)}>建立區塊組</button>
              {workBlockGroups.length > 0 && (
                <>
                  <select aria-label="指定區塊組" value={groupId} onChange={(event) => setGroupId(event.target.value)}>
                    <option value="">選擇區塊組</option>
                    {workBlockGroups.map((group) => <option key={group.id} value={group.id}>{group.title}</option>)}
                  </select>
                  <button type="button" disabled={!canAssign || !groupId || isSaving} onClick={() => void run(() => onAssignGroup(selectedIds, groupId))}>
                    加入區塊組
                  </button>
                </>
              )}
              <button type="button" disabled={selected.length < 2 || isSaving} onClick={() => void run(() => onMergeBlocks(selectedIds))}>合併區塊</button>
              <button type="button" onClick={clearSelection}>取消選取</button>
            </div>
          )}
          {creating && canAssign && first && (
            <WorkBlockGroupForm
              key={first.id}
              defaults={{ title: first.title, tagIds: first.tags.map((tag) => tag.id) }}
              tags={tags}
              isSaving={isSaving}
              submitLabel="建立"
              onCancel={() => setCreating(false)}
              onSave={async (payload) => {
                await onCreateGroup(selectedIds, payload)
                clearSelection()
                setView('groups')
              }}
            />
          )}
          {error && <p role="alert" className="group-error">{error}</p>}
          {!workBlocks.length && !activeTracking ? <p className="empty-state">尚無時間區塊。</p> : (
            <table>
              <thead><tr><th>選取</th><th>標題</th><th>時間</th><th>長度</th><th>標籤</th><th aria-label="操作" /></tr></thead>
              <tbody>
                {activeTracking && (
                  <>
                    <tr className="list-section-row tracking-list-section"><th colSpan={6} scope="colgroup">計時中</th></tr>
                    <tr className="tracking-list-row">
                      <td />
                      <td><button type="button" className="link-button" onClick={onSelectTracking}>{activeTracking.title}</button></td>
                      <td>{formatRange(activeTracking.startedAt, activeTracking.endedAt)}</td>
                      <td>{displayDuration(segmentsDurationMs(activeTracking.segments))}</td>
                      <td><TagPills tags={activeTracking.tags} /></td><td />
                    </tr>
                  </>
                )}
                {sections.map((section) => (
                  <Fragment key={section.key}>
                    <tr className="list-section-row">
                      <th colSpan={5} scope="colgroup">{section.label}</th>
                      <th className="list-section-total">
                        合計 {displayDuration(segmentsDurationMs([...section.entries.values()].flatMap((entry) => entry.segments)))}
                      </th>
                    </tr>
                    {groupEntries(section).map((entries) => renderGroup(entries, section.key))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  )
}
