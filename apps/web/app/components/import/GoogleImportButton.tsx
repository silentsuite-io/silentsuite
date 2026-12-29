'use client'

import { useGuidePicker } from './GuidePicker'
import { useGoogleImportExperiment } from '@/app/lib/google-import/experiment'
import { GOOGLE_IMPORT_CLIENT_ID } from '@/app/lib/config'
import ProviderImportButton, { type ProviderDescriptor, type ProviderImportButtonProps } from './ProviderImportButton'

/** Where a user removes the permission at Google; ending the import does not revoke it. */
export const GOOGLE_CONNECTIONS_URL = 'https://myaccount.google.com/connections'

const LINK = 'text-emerald-500 hover:text-emerald-400'

/** "Import from Google": hidden unless the build has a Google client ID (see ProviderImportButton). */
export default function GoogleImportButton(props: ProviderImportButtonProps) {
  const picker = useGuidePicker()
  if (!useGoogleImportExperiment(props.kind === 'tasks' ? 'tasks' : undefined)) return null

  const provider: ProviderDescriptor = {
    label: 'Google',
    clientId: GOOGLE_IMPORT_CLIENT_ID,
    // One popup name per kind: a contacts run started during a calendar sign-in gets its own
    // window rather than the one the superseded run closes. oauth.ts navigates the popup given.
    popupName: `silentsuite-google-import-${props.kind}`,
    popupFeatures: 'popup,width=520,height=680',
    load: async () => {
      const importer = await import('@/app/lib/google-import/importer')
      return {
        loadCalendars: importer.loadGoogleCalendars,
        loadContacts: importer.loadGoogleContacts,
        ...(props.kind === 'tasks' && { loadTasks: importer.loadGoogleTasks }),
        cancel: importer.cancelGoogleImport,
      }
    },
    knownErrors: ['GoogleAuthError', 'GoogleApiError', 'GoogleImportError'],
    failedMessage: 'The Google import failed. Please try again.',
    notice: picker ? picker.rich('access', {
      settings: text => <a href={GOOGLE_CONNECTIONS_URL} target="_blank" rel="noopener noreferrer" className={LINK}>{text}</a>,
    }) : (
      <>
        After the import, SilentSuite keeps no access to your Google account. Google still lists the permission until you remove it under{' '}
        <a href={GOOGLE_CONNECTIONS_URL} target="_blank" rel="noopener noreferrer" className={LINK}>third-party connections</a>
        .
      </>
    ),
  }
  return <ProviderImportButton {...props} provider={provider} />
}
