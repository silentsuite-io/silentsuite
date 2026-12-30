'use client'

import { forwardRef, useImperativeHandle, useRef, useSyncExternalStore, type ButtonHTMLAttributes } from 'react'
import { useEarlyAdd } from './android-add-intent'
import { Plus } from 'lucide-react'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { haptic } from '@/app/lib/haptics'

function watchViewport(update: () => void) {
  const viewport = window.visualViewport
  viewport?.addEventListener('resize', update)
  return () => viewport?.removeEventListener('resize', update)
}

// WebViews that resize the layout already lift fixed controls. When the
// keyboard covers the layout, hide the action until the viewport returns.
function keyboardCoversButton() {
  const viewport = window.visualViewport
  return !!viewport && viewport.scale === 1 && window.innerHeight - viewport.height > 120
}

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { label: string }

export const MobileAddButton = forwardRef<HTMLButtonElement, Props>(function MobileAddButton(
  { label, className = '', onClick, ...props }, ref,
) {
  const button = useRef<HTMLButtonElement>(null)
  useImperativeHandle(ref, () => button.current!, [])
  const clearQueuedAdd = useEarlyAdd(button, props.disabled)
  const covered = useSyncExternalStore(watchViewport, keyboardCoversButton, () => false)
  const bottom = isAndroidBundle
    ? 'bottom-[calc(1rem+var(--android-bottom,env(safe-area-inset-bottom)))]'
    : 'bottom-[max(5rem,calc(var(--bottom-nav-height,0px)+1rem))]'
  return (
    <button
      {...props}
      ref={button}
      type="button"
      data-floating-add
      style={covered ? { visibility: 'hidden' } : undefined}
      aria-label={label}
      onClick={(e) => { clearQueuedAdd(); haptic('tap'); onClick?.(e) }}
      className={`fixed ${bottom} right-4 z-30 flex h-14 w-14 items-center justify-center rounded-full bg-emerald-700 text-white shadow-lg transition-colors hover:bg-emerald-800 active:bg-emerald-900 disabled:opacity-50 md:hidden ${className}`}
    >
      <Plus aria-hidden="true" className="h-6 w-6" />
    </button>
  )
})
