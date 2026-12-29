import { describe, expect, it, vi } from 'vitest'
import { addMonths } from '@/app/lib/date'
import { getMonthWeekCount } from '../calendar-day-boundaries'
import { bindMonthScroll } from '../month-scroll'

function grid(height = 400) {
  const pane = document.createElement('div')
  pane.className = 'sx__view-container'
  Object.defineProperties(pane, { clientHeight: { value: 400 }, scrollHeight: { value: height } })
  const navigate = vi.fn()
  const dispose = bindMonthScroll(pane, navigate)
  function wheel(deltaY: number, time: number, props: WheelEventInit = {}) {
    const event = new WheelEvent('wheel', { deltaY, cancelable: true, ...props })
    Object.defineProperty(event, 'timeStamp', { value: time })
    pane.dispatchEvent(event)
  }
  function touch(type: string, y: number, time: number, x = 0) {
    const event = new Event(type)
    const fingers = [{ clientX: x, clientY: y }]
    Object.assign(event, { touches: fingers, changedTouches: fingers })
    Object.defineProperty(event, 'timeStamp', { value: time })
    pane.dispatchEvent(event)
  }
  return { pane, navigate, dispose, wheel, touch }
}

describe('month scrolling', () => {
  it('crosses December and January and clamps month ends in either direction', () => {
    const december = new Date(2026, 11, 31)
    const january = addMonths(december, 1)
    expect(january).toEqual(new Date(2027, 0, 31))
    expect(addMonths(january, -1)).toEqual(december)
    expect(addMonths(january, 1)).toEqual(new Date(2027, 1, 28))
    expect(addMonths(new Date(2028, 2, 31), -1)).toEqual(new Date(2028, 1, 29))
  })

  it('keeps the configured first weekday through six, four and five week layouts', () => {
    const january = new Date(2027, 0, 31)
    const months = [january, addMonths(january, 1), addMonths(january, 2)]
    expect(months.map(date => getMonthWeekCount(date, 1))).toEqual([5, 4, 5])
    expect(months.map(date => getMonthWeekCount(date, 7))).toEqual([6, 5, 5])
  })

  it('accumulates small deltas, ignores zoom, sideways motion and momentum, and detaches', () => {
    const { wheel, navigate, dispose } = grid()
    wheel(100, 1, { ctrlKey: true })
    wheel(80, 2, { deltaX: 100 })
    wheel(25, 3)
    expect(navigate).not.toHaveBeenCalled()
    wheel(25, 16)
    wheel(120, 45)
    wheel(-3, 400, { deltaMode: 1 })
    dispose()
    wheel(100, 900)
    expect(navigate.mock.calls).toEqual([[1], [-1]])
  })

  it('requires a new gesture after scrolling to the edge', () => {
    const { pane, wheel, touch, navigate, dispose } = grid(600)
    wheel(150, 0)
    touch('touchstart', 300, 0)
    pane.scrollTop = 200
    wheel(100, 90)
    touch('touchend', 100, 100)
    expect(navigate).not.toHaveBeenCalled()
    touch('touchstart', 300, 200)
    touch('touchend', 100, 300)
    pane.scrollTop = 0
    touch('touchstart', 100, 400)
    touch('touchend', 300, 500)
    expect(navigate.mock.calls).toEqual([[1], [-1]])
    dispose()
  })

  it('leaves taps, long presses, diagonal drags and cancelled touches alone', () => {
    const { touch, navigate, dispose } = grid()
    for (const [y, time, x] of [[4, 30, 0], [100, 650, 0], [100, 100, 120]] as const) {
      touch('touchstart', 0, 0)
      touch('touchend', y, time, x)
    }
    touch('touchstart', 0, 0)
    touch('touchcancel', 30, 90)
    touch('touchend', 100, 120)
    expect(navigate).not.toHaveBeenCalled()
    dispose()
  })
})
