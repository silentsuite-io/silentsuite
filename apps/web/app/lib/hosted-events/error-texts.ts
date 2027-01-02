// The connected-calendar code raises English errors; the event dialog shows them in the app
// language, keyed by the exact text. An error it does not know has no key.
const CONNECTED_EVENT_ERRORS = {
  'Choose a single event without reminders or labels.': 'single',
  'This event is read-only.': 'readOnly',
  'Nothing was saved. To change the dates or times of this series, edit it in the original calendar.': 'seriesTime',
  'Only the whole series can be deleted here.': 'series',
  'No supported fields changed.': 'noFields',
  'Unlock encrypted storage to save this change.': 'storage',
  'Unlock your calendar before editing.': 'unlock',
  'Reopen the calendar before editing.': 'reopenCalendar',
  'Reopen the event before editing.': 'reopenEvent',
  'An earlier calendar change could not be restored. Check this calendar and dismiss the warning before creating another event.': 'earlier',
  'The event changed. Your input is still here. Reopen it to review the provider version.': 'changed',
  'Reopen the event to review the current calendar.': 'reopenReview',
  'Could not save this change. Check the calendar and encrypted storage.': 'notSaved',
  'Reopen the connected calendar.': 'reopenConnected',
  'Calendar is read-only.': 'calendarReadOnly',
  'Refresh the connected calendar.': 'refresh',
} as const

export function connectedEventErrorKey(error: unknown) {
  return error instanceof Error && Object.hasOwn(CONNECTED_EVENT_ERRORS, error.message)
    ? CONNECTED_EVENT_ERRORS[error.message as keyof typeof CONNECTED_EVENT_ERRORS] : null
}
