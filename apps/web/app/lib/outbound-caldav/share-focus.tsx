import { useEffect, useRef, type ReactNode } from 'react'

export function ShareNotice({ children, className, password = false }: {
  children: ReactNode; className: string; password?: boolean
}) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    panel.current?.focus()
    panel.current?.scrollIntoView?.({ block: 'nearest' })
    if (!password) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    const leaving = (event: MouseEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return
      const link = event.target instanceof Element && event.target.closest('a[href]')
      if (!(link instanceof HTMLAnchorElement) || link.getAttribute('href')?.startsWith('#')) return
      if (link.target !== '_blank' && !link.hasAttribute('download')
        && !window.confirm('Leave without saving the password? You won’t be able to see it again.')) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    window.addEventListener('beforeunload', warn)
    document.addEventListener('click', leaving, true)
    return () => {
      window.removeEventListener('beforeunload', warn)
      document.removeEventListener('click', leaving, true)
    }
  }, [password])
  return <div ref={panel} tabIndex={-1} className={className}>{children}</div>
}
