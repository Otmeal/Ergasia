import { useRef } from 'react'
import type { CSSProperties } from 'react'
import FullCalendar from '@fullcalendar/react'
import interactionPlugin, { type EventResizeDoneArg } from '@fullcalendar/interaction'
import timeGridPlugin from '@fullcalendar/timegrid'
import zhTwLocale from '@fullcalendar/core/locales/zh-tw'
import type { DateSelectArg, EventClickArg, EventDropArg, EventInput, EventMountArg } from '@fullcalendar/core'
import { useCalendarNowIndicator } from './useCalendarNowIndicator'
import { useCalendarZoom } from './useCalendarZoom'

const slotMinutes = 5

type CalendarPageProps = {
  events: EventInput[]
  trackingNow: number | null
  onSelect: (selection: DateSelectArg) => void
  onEventDrop: (eventDrop: EventDropArg) => void
  onEventResize: (eventResize: EventResizeDoneArg) => void
  onEventClick: (eventClick: EventClickArg) => void
  onEventDidMount: (info: EventMountArg) => void
}

export function CalendarPage({
  events,
  trackingNow,
  onSelect,
  onEventDrop,
  onEventResize,
  onEventClick,
  onEventDidMount,
}: CalendarPageProps) {
  const calendarRef = useRef<FullCalendar>(null)
  const { wrapRef, isReady, slotHeightPx, slotLabelInterval } = useCalendarZoom(calendarRef, slotMinutes)
  const updateNowIndicator = useCalendarNowIndicator(wrapRef, isReady, slotMinutes, trackingNow)

  return (
    <div
      className="calendar-wrap"
      ref={wrapRef}
      style={{ '--calendar-slot-height': `${slotHeightPx}px` } as CSSProperties}
    >
      {isReady ? (
        <FullCalendar
          ref={calendarRef}
          allDaySlot={false}
          buttonText={{ today: '今天', week: '週', day: '日' }}
          datesSet={updateNowIndicator}
          editable
          eventClick={onEventClick}
          eventDidMount={onEventDidMount}
          eventDrop={onEventDrop}
          eventMinHeight={0}
          eventResize={onEventResize}
          events={events}
          headerToolbar={{
            left: 'prev,next today',
            center: 'title',
            right: 'timeGridWeek,timeGridDay',
          }}
          height="100%"
          initialView="timeGridWeek"
          locale={zhTwLocale}
          plugins={[timeGridPlugin, interactionPlugin]}
          scrollTimeReset={false}
          select={onSelect}
          selectable
          selectMirror
          slotDuration={{ minutes: slotMinutes }}
          snapDuration="00:01:00"
          slotLabelFormat={{ hour: '2-digit', minute: '2-digit', hour12: false }}
          slotLabelInterval={slotLabelInterval}
          slotMaxTime="24:00:00"
          slotMinTime="00:00:00"
        />
      ) : null}
    </div>
  )
}
