'use client'

import { forwardRef, type ButtonHTMLAttributes } from 'react'
import { Plus } from 'lucide-react'

export const CREATE_BUTTON_STYLE = 'relative flex min-h-10 shrink-0 items-center justify-center gap-1.5 bg-emerald-700 py-1.5 text-sm font-medium text-white transition-colors max-md:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px] focus:outline-none focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 enabled:hover:bg-emerald-800'

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { label: string; split?: boolean; compact?: boolean }

export const CreateButton = forwardRef<HTMLButtonElement, Props>(function CreateButton(
  { label, split, compact, ...props }, ref,
) {
  return (
    <button {...props} type="button" ref={ref} aria-label={label}
      className={`${CREATE_BUTTON_STYLE} px-3 max-md:min-w-11 max-md:px-2 ${split ? 'rounded-l-lg' : 'rounded-lg'}`}
    >
      <Plus aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span className={`whitespace-nowrap md:max-lg:sr-only ${compact ? 'max-md:sr-only' : 'max-[359px]:sr-only'}`}>{label}</span>
    </button>
  )
})
