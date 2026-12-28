'use client'

import { useLayoutEffect, useRef } from 'react'
import { create } from 'zustand'
import type { MobileCollectionType } from './MobileCollectionSheet'

type Menu = { type: MobileCollectionType; open: () => void }
const useMenu = create<{ menu: Menu | null }>(() => ({ menu: null }))

// Keep the panel with its page (including Notes' draft and Back handling). A
// system-only route never mounts the web editor, so it registers no action.
export function useCollectionMenu(type: MobileCollectionType, open: () => void) {
  const latest = useRef(open)
  useLayoutEffect(() => { latest.current = open }, [open])
  useLayoutEffect(() => {
    const menu = { type, open: () => latest.current() }
    useMenu.setState({ menu })
    return () => {
      if (useMenu.getState().menu === menu) useMenu.setState({ menu: null })
    }
  }, [type])
}

export function useCollectionType() {
  return useMenu(state => state.menu?.type)
}

export function openCollectionMenu(type: MobileCollectionType) {
  const menu = useMenu.getState().menu
  if (menu?.type === type) menu.open()
}

export const collectionLabels = {
  calendar: 'manageCalendars', tasks: 'manageTaskLists', contacts: 'manageAddressBooks', notes: 'manageNotebooks',
} as const
