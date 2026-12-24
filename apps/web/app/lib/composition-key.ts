import type { KeyboardEvent } from 'react'

/**
 * Whether a key belongs to an input method that is composing a word: the Enter that commits it or the Escape that
 * cancels it. On Safari the committing Enter has keyCode 229 while isComposing is already false.
 */
export function isCompositionKey(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}
