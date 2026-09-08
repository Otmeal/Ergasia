import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type FullCalendar from '@fullcalendar/react'
import { getMetadata, setMetadata } from '../../localData'

const defaultPxPerHour = 252
const minPxPerHour = 48
const maxPxPerHour = 1200
const zoomSensitivity = 0.0015
const persistDelayMs = 300
const zoomStorageKey = 'ergasia.calendar.pxPerHour'

type ScrollAnchor = {
  contentY: number
  cursorOffset: number
  baseScrollHeight: number
}

export function useCalendarZoom(calendarRef: RefObject<FullCalendar | null>, slotMinutes: number) {
  const [pxPerHour, setPxPerHour] = useState(defaultPxPerHour)
  const [isReady, setIsReady] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const pxPerHourRef = useRef(pxPerHour)
  const isReadyRef = useRef(false)
  const isDirtyRef = useRef(false)
  const anchorRef = useRef<ScrollAnchor | null>(null)
  const frameRef = useRef<number | null>(null)

  const slotHeightPx = (pxPerHour * slotMinutes) / 60
  const slotLabelInterval =
    pxPerHour >= 480 ? '00:05:00' : pxPerHour >= 240 ? '00:15:00' : pxPerHour >= 120 ? '00:30:00' : '01:00:00'

  // 先讀回儲存的倍率再掛載日曆，否則 FullCalendar 會以預設格高決定初始捲動位置，
  // 之後格高被放大，畫面就落在錯誤的時間上。
  useEffect(() => {
    let isCancelled = false

    function markReady() {
      if (isCancelled) {
        return
      }

      isReadyRef.current = true
      setIsReady(true)
    }

    void getMetadata<number>(zoomStorageKey)
      .then((stored) => {
        if (!isCancelled && typeof stored === 'number' && Number.isFinite(stored)) {
          const initial = clamp(stored, minPxPerHour, maxPxPerHour)
          pxPerHourRef.current = initial
          setPxPerHour(initial)
        }

        markReady()
      })
      .catch(markReady)

    return () => {
      isCancelled = true
    }
  }, [])

  useEffect(() => {
    if (!isReady || !isDirtyRef.current) {
      return
    }

    const timeoutId = setTimeout(() => {
      isDirtyRef.current = false
      void setMetadata(zoomStorageKey, pxPerHour).catch(() => {})
    }, persistDelayMs)

    return () => clearTimeout(timeoutId)
  }, [isReady, pxPerHour])

  // 離開日曆視圖時 debounce 尚未觸發的倍率不該遺失。
  useEffect(
    () => () => {
      if (isDirtyRef.current) {
        isDirtyRef.current = false
        void setMetadata(zoomStorageKey, pxPerHourRef.current).catch(() => {})
      }
    },
    [],
  )

  useEffect(() => {
    const element = wrapRef.current

    if (!element) {
      return
    }

    function handleWheel(event: WheelEvent) {
      if (!event.ctrlKey && !event.metaKey) {
        return
      }

      event.preventDefault()

      if (!isReadyRef.current) {
        return
      }

      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1)
      const current = pxPerHourRef.current
      const next = clamp(current * Math.exp(-delta * zoomSensitivity), minPxPerHour, maxPxPerHour)

      if (next === current) {
        return
      }

      // 一幀內連發的滾輪事件尚未提交，scrollTop/scrollHeight 仍是縮放前的值：
      // 只在沒有待套用的 anchor 時量測，其餘事件沿用同一組基準。
      if (!anchorRef.current) {
        const scroller = findScroller(element)

        if (scroller) {
          const cursorOffset = event.clientY - scroller.getBoundingClientRect().top
          anchorRef.current = {
            contentY: scroller.scrollTop + cursorOffset,
            cursorOffset,
            baseScrollHeight: scroller.scrollHeight,
          }
        }
      }

      pxPerHourRef.current = next
      isDirtyRef.current = true

      // trackpad 捏合每秒可送出上百個事件，每次 setState 都會讓 FullCalendar 重量測全部 slat。
      if (frameRef.current === null) {
        frameRef.current = requestAnimationFrame(() => {
          frameRef.current = null
          setPxPerHour(pxPerHourRef.current)
        })
      }
    }

    element.addEventListener('wheel', handleWheel, { passive: false })

    return () => {
      element.removeEventListener('wheel', handleWheel)

      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
    }
  }, [])

  // 以實測的 scrollHeight 而非 pxPerHour 比例還原，避免標籤列高度不等比時錨點漂移。
  useLayoutEffect(() => {
    const anchor = anchorRef.current

    if (!anchor) {
      return
    }

    anchorRef.current = null

    const scroller = findScroller(wrapRef.current)

    if (!scroller || anchor.baseScrollHeight <= 0) {
      return
    }

    const ratio = scroller.scrollHeight / anchor.baseScrollHeight
    scroller.scrollTop = anchor.contentY * ratio - anchor.cursorOffset
  }, [pxPerHour])

  useEffect(() => {
    const element = wrapRef.current

    if (!element) {
      return
    }

    let frameId: number | null = null
    const observer = new ResizeObserver(() => {
      if (frameId !== null) {
        return
      }

      frameId = requestAnimationFrame(() => {
        frameId = null
        calendarRef.current?.getApi().updateSize()
      })
    })

    observer.observe(element)

    return () => {
      observer.disconnect()

      if (frameId !== null) {
        cancelAnimationFrame(frameId)
      }
    }
  }, [calendarRef])

  return { wrapRef, isReady, slotHeightPx, slotLabelInterval }
}

function findScroller(element: HTMLElement | null): HTMLElement | null {
  return (element?.querySelector('.fc-timegrid-body')?.closest('.fc-scroller') as HTMLElement | null) ?? null
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}
