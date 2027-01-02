/**
 * Tells the sign-up and sign-in pages that the browser is calculating the key from a password.
 * That takes about a minute where JIT is off (Vanadium on GrapheneOS), with nothing else to see.
 */
let running = 0
const listeners = new Set<() => void>()

function change(by: number) {
  running += by
  listeners.forEach((listener) => listener())
}

/** Returns the function that ends it; calling that more than once is fine. */
export function startKeyCalculation(): () => void {
  let active = true
  change(1)
  return () => {
    if (active) change(-1)
    active = false
  }
}

export const isCalculatingKey = () => running > 0

export function onKeyCalculationChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
