import type { EventInput } from '@fullcalendar/core'
import type { WorkBlock } from '../../types'
import { formatElapsed, segmentsDurationMs, splitSegmentsByDay, workBlockSegments } from '../../utils/dateTime'
import { getReadableTextColor } from '../../utils/presentation'

const defaultColor = '#8b5cf6'
const untaggedColor = '#9aa3a8'

export function createCalendarEvents(
  workBlocks: WorkBlock[],
  activeTracking: (Pick<WorkBlock, 'title' | 'segments' | 'tags'> & { openStartedAt?: string | null }) | null,
): EventInput[] {
  function eventsFor(block: Pick<WorkBlock, 'title' | 'tags'>, segments: { startedAt: string; endedAt: string }[], id: string, isTracking: boolean): EventInput[] {
    const parts = splitSegmentsByDay(segments).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
    const groups: typeof parts[] = []
    for (const part of parts) {
      const current = groups.at(-1)
      const previous = current?.at(-1)
      const sameDay = previous && new Date(previous.startedAt).toDateString() === new Date(part.startedAt).toDateString()
      if (current && previous && sameDay && Date.parse(part.startedAt) - Date.parse(previous.endedAt) <= 180_000) {
        current.push(part)
      } else {
        groups.push([part])
      }
    }
    const color = block.tags[0]?.color ?? (isTracking ? defaultColor : untaggedColor)
    const editable = !isTracking && segments.length === 1 && parts.length === 1
    return groups.map((group, index) => {
      const title = block.title.trim() || (isTracking ? '追蹤中…' : block.title)
      return {
        id: editable ? id : `${isTracking ? '__tracking__' : id}:${index}`,
        title: segments.length > 1 || group.length > 1 ? `${title} (${formatElapsed(segmentsDurationMs(group))})` : title,
        start: group[0].startedAt,
        end: group[group.length - 1].endedAt,
        ...(isTracking ? { borderColor: color, classNames: ['tracking-event'] } : {
          backgroundColor: color, borderColor: color, textColor: getReadableTextColor(color),
        }),
        editable,
        extendedProps: { workBlockId: isTracking ? null : id, isTracking, tagNames: block.tags.map((tag) => tag.name).join(' · ') },
      }
    })
  }

  return [
    ...workBlocks.flatMap((block) => eventsFor(block, workBlockSegments(block), block.id, false)),
    ...(activeTracking ? eventsFor(activeTracking, activeTracking.segments, '__tracking__', true) : []),
  ]
}
