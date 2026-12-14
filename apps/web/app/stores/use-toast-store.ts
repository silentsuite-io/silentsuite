'use client'

import { create } from 'zustand'

export type ToastVariant = 'success' | 'error' | 'warning'

export interface ToastMessage {
  id: string
  message: string
  variant: ToastVariant
}

/** The stack holds this many: more would cover too much of a phone screen. */
const MAX_TOASTS = 3

interface ToastState {
  toasts: ToastMessage[]
}

interface ToastActions {
  addToast: (message: string, variant: ToastVariant) => void
  removeToast: (id: string) => void
}

export const useToastStore = create<ToastState & ToastActions>((set) => ({
  toasts: [],

  addToast: (message, variant) => {
    set((state) => {
      // A repeat replaces the toast on screen instead of stacking a second one. Its new id makes
      // it a new element: a fresh timer, no leftover fade, and announced again.
      const others = state.toasts.filter((t) => t.message !== message || t.variant !== variant)
      return { toasts: [...others, { id: crypto.randomUUID(), message, variant }].slice(-MAX_TOASTS) }
    })
  },

  removeToast: (id) => {
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    }))
  },
}))

/** Show an error toast from anywhere (including non-React code like stores). */
export function showErrorToast(message: string) {
  useToastStore.getState().addToast(message, 'error')
}

/** Show a warning toast from anywhere. */
export function showWarningToast(message: string) {
  useToastStore.getState().addToast(message, 'warning')
}

/** Show a success toast from anywhere. */
export function showSuccessToast(message: string) {
  useToastStore.getState().addToast(message, 'success')
}
