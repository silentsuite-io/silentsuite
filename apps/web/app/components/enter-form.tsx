import type { ReactNode } from 'react'

/**
 * A form around one text field, for what Enter does there. A phone keyboard's check mark reaches the page while the
 * keyboard still composes the last word, just like the Enter that only confirms a word in an input method. The browser
 * can tell them apart and submits the form for the first one only.
 */
export function EnterForm({ onEnter, children }: { onEnter: () => void; children: ReactNode }) {
  return (
    <form
      className="contents"
      // What is typed here is stored encrypted, so the browser must not remember it.
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onEnter()
      }}
      // A held Enter, perhaps from the button that opened the field, does nothing.
      onKeyDown={(event) => { if (event.key === 'Enter' && event.repeat) event.preventDefault() }}
    >
      {children}
    </form>
  )
}
