type Direction = -1 | 1

function atEdge(pane: HTMLElement, direction: Direction) {
  return direction < 0
    ? pane.scrollTop <= 1
    : pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1
}

// Schedule-X renders a single month. Let the browser scroll tall months
// normally and only turn a page if the gesture *started* at that edge.
export function bindMonthScroll(root: HTMLElement, navigate: (direction: Direction) => void) {
  let start: { pane: HTMLElement; x: number; y: number; top: boolean; bottom: boolean; time: number } | undefined
  function clearTouch() {
    start = undefined
  }
  function touchStart(e: TouchEvent) {
    clearTouch()
    const pane = (e.target as Element).closest<HTMLElement>('.sx__view-container')
    if (!pane || e.touches.length !== 1) return
    const finger = e.touches[0]!
    start = { pane, x: finger.clientX, y: finger.clientY, top: atEdge(pane, -1), bottom: atEdge(pane, 1), time: e.timeStamp }
  }
  function touchEnd(e: TouchEvent) {
    const origin = start
    clearTouch()
    const finger = e.changedTouches[0]
    if (!origin || !finger || e.defaultPrevented || e.timeStamp - origin.time > 500) return
    const dy = origin.y - finger.clientY
    if (Math.abs(dy) < 52 || Math.abs(dy) < Math.abs(origin.x - finger.clientX) * 1.5) return
    const direction = dy > 0 ? 1 : -1
    if ((direction > 0 ? origin.bottom : origin.top) && atEdge(origin.pane, direction)) {
      navigate(direction)
    }
  }

  // A trackpad can keep sending inertial events long after the fingers lift.
  let lastWheel = -Infinity
  let distance = 0
  let eligible = false
  let turned = false
  function wheel(e: WheelEvent) {
    const pane = (e.target as Element).closest<HTMLElement>('.sx__view-container')
    if (!pane || e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
    const direction = e.deltaY > 0 ? 1 : -1
    if (e.timeStamp - lastWheel > 180) {
      distance = 0
      eligible = atEdge(pane, direction)
      turned = false
    }
    lastWheel = e.timeStamp
    if (turned) {
      e.preventDefault()
      return
    }
    eligible &&= atEdge(pane, direction)
    if (!eligible) return
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? pane.clientHeight : 1
    distance += e.deltaY * unit
    if (Math.abs(distance) < 48) return
    e.preventDefault()
    turned = true
    navigate(direction)
  }

  root.addEventListener('wheel', wheel, { passive: false })
  root.addEventListener('touchstart', touchStart, { passive: true })
  root.addEventListener('touchend', touchEnd, { passive: true })
  root.addEventListener('touchcancel', clearTouch)
  return () => {
    root.removeEventListener('wheel', wheel)
    root.removeEventListener('touchstart', touchStart)
    root.removeEventListener('touchend', touchEnd)
    root.removeEventListener('touchcancel', clearTouch)
  }
}
