const text = (value: unknown) => (
  value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0) ? '' : JSON.stringify(value)
)

/**
 * Whether saving `patch` would replace a value the person has not seen: a field it sets differs now
 * from what the editor showed (a sync arrived while it was open), and not to the value typed here.
 */
export function changedSinceOpened<T extends object>(opened: T, current: T, patch: Partial<T>): boolean {
  return (Object.keys(patch) as (keyof T)[]).some((key) => (
    text(current[key]) !== text(opened[key]) && text(current[key]) !== text(patch[key])
  ))
}
