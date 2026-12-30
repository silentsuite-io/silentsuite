'use client'

import { type ComponentProps } from 'react'
import { createPortal } from 'react-dom'
import { ConfirmDialog } from '@/app/components/confirm-dialog'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'

/** The shared confirmation, above the bottom bar and closed by Android's Back. */
export function Confirm(props: ComponentProps<typeof ConfirmDialog>) {
  useAndroidOverlayBack(true, props.onCancel)
  return createPortal(<ConfirmDialog messageTranslate="no" {...props} />, document.body)
}
