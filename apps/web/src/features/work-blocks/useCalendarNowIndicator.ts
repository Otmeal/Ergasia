import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { toDateTimeLocal } from '../../utils/dateTime'

export function useCalendarNowIndicator(
  wrapRef: RefObject<HTMLDivElement | null>,
  isReady: boolean,
  slotMinutes: number,
  trackingNow: number | null,
) {
  const nowRef = useRef(trackingNow)
  const scheduleRef = useRef<(() => void) | null>(null)
  const isTracking = trackingNow !== null
  const scheduleUpdate = useCallback(() => scheduleRef.current?.(), [])

  useLayoutEffect(() => {
    nowRef.current = trackingNow
    scheduleUpdate()
  }, [trackingNow, scheduleUpdate])

  useLayoutEffect(() => {
    const wrap = wrapRef.current
    if (!isReady || !wrap) return

    const indicator = document.createElement('div')
    indicator.className = 'calendar-now-indicator'
    indicator.setAttribute('aria-hidden', 'true')
    const line = document.createElement('div')
    line.className = 'calendar-now-line'
    const arrow = document.createElement('div')
    arrow.className = 'calendar-now-arrow'
    indicator.append(line, arrow)

    let body: HTMLElement | null = null
    let frameId: number | null = null

    const schedule = () => {
      if (frameId !== null) return
      frameId = requestAnimationFrame(() => {
        frameId = null
        const currentBody = wrap.querySelector<HTMLElement>('.fc-timegrid-body')
        if (body !== currentBody) {
          if (body) observer.unobserve(body)
          body = currentBody
          if (body) {
            body.append(indicator)
            observer.observe(body)
          } else {
            indicator.remove()
          }
        }
        if (body) positionIndicator(body, indicator, line, arrow, new Date(nowRef.current ?? Date.now()), slotMinutes)
      })
    }

    const observer = new ResizeObserver(schedule)
    observer.observe(wrap)
    scheduleRef.current = schedule
    schedule()

    return () => {
      scheduleRef.current = null
      observer.disconnect()
      if (frameId !== null) cancelAnimationFrame(frameId)
      indicator.remove()
    }
  }, [isReady, slotMinutes, wrapRef])

  useEffect(() => {
    if (!isReady || isTracking) return
    const intervalId = window.setInterval(scheduleUpdate, 1000)
    const handleVisibilityChange = () => {
      if (!document.hidden) scheduleUpdate()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      window.clearInterval(intervalId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [isReady, isTracking, scheduleUpdate])

  return scheduleUpdate
}

function positionIndicator(
  body: HTMLElement,
  indicator: HTMLElement,
  line: HTMLElement,
  arrow: HTMLElement,
  now: Date,
  slotMinutes: number,
) {
  const [date, time] = toDateTimeLocal(now).split('T')
  const minuteWithinSlot = now.getMinutes() % slotMinutes
  const slotMinute = String(now.getMinutes() - minuteWithinSlot).padStart(2, '0')
  const slotTime = `${time.slice(0, 2)}:${slotMinute}:00`
  const row = body.querySelector(`.fc-timegrid-slot-lane[data-time="${slotTime}"]`)?.closest('tr')
  const slots = row?.closest('.fc-timegrid-slots')
  const day = body.querySelector(`.fc-timegrid-col[data-date="${date}"] .fc-timegrid-col-frame`)
  if (!row || !slots || !day) {
    indicator.hidden = true
    return
  }

  const progress = (minuteWithinSlot * 60_000 + now.getSeconds() * 1000 + now.getMilliseconds()) / (slotMinutes * 60_000)
  const bodyRect = body.getBoundingClientRect()
  const rowRect = row.getBoundingClientRect()
  const dayRect = day.getBoundingClientRect()
  const axisRect = body.querySelector('.fc-timegrid-axis .fc-timegrid-col-frame')?.getBoundingClientRect()
  // FullCalendar rounds event coordinates relative to the measured slats.
  const top = dayRect.top - bodyRect.top + Math.round(rowRect.top - slots.getBoundingClientRect().top + rowRect.height * progress)

  indicator.style.setProperty('--calendar-now-top', `${top}px`)
  line.style.left = `${dayRect.left - bodyRect.left}px`
  line.style.width = `${dayRect.width}px`
  arrow.hidden = !axisRect
  if (axisRect) arrow.style.left = `${axisRect.left - bodyRect.left}px`
  indicator.hidden = false
}
