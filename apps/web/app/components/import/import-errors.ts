import { useCallback } from 'react'
import { useTranslations } from 'next-intl'

// The importers throw fixed English messages. '@' stands for the provider's name.
const PROVIDER_ERRORS = {
  'Your @ sign-in expired. Please start the import again.': 'Expired',
  '@ refused access to this data.': 'Refused',
  '@ is limiting requests right now. Please try again in a few minutes.': 'Limited',
  '@ could not be reached. Please try again.': 'Unreachable',
  '@ import was cancelled.': 'Cancelled',
  'The @ sign-in window was blocked. Allow pop-ups for this site and try again.': 'Blocked',
  'The @ sign-in window was closed before it finished.': 'Closed',
  '@ access was not granted, so nothing was imported.': 'Denied',
  '@ sign-in took too long. Please try again.': 'Slow',
  'The @ sign-in response could not be verified. Please try again.': 'Unverified',
  '@ did not grant read access to this data, so nothing was imported.': 'NoRead',
  'You signed out or switched accounts, so the @ import stopped.': 'Switched',
} as const

const OTHER_ERRORS = {
  'Could not identify the Google account. Please try again.': 'googleAccount',
  'Google Tasks import is unavailable.': 'googleTasksOff',
  'Your organization needs an administrator to approve SilentSuite before you can import from this account.': 'microsoftAdmin',
  'Your Outlook contact folders are nested too deeply to import.': 'microsoftNested',
} as const

/** Translates a message an importer threw; one without a translation stays as it is. */
export function useImportError() {
  const t = useTranslations('ImportErrors')
  return useCallback((message: string) => {
    const other = OTHER_ERRORS[message as keyof typeof OTHER_ERRORS]
    if (other) return t(other)
    for (const [label, prefix] of [['Google', 'google'], ['Microsoft', 'microsoft']] as const) {
      const key = PROVIDER_ERRORS[message.replace(label, '@') as keyof typeof PROVIDER_ERRORS]
      if (key && message.includes(label)) return t(`${prefix}${key}`)
    }
    return message
  }, [t])
}
