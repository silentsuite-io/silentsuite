import { connectAndroidSettings } from '@/app/lib/android-settings-channel'

/**
 * Whether the phone still holds an edit of this collection, or of one entry, that its next sync sends.
 * The page's own queue never lists those. A count Android cannot give refuses nothing: the phone keeps such an edit.
 */
export async function phoneEditsWaiting(type: string, uid: string, item?: string): Promise<boolean> {
  if (type !== 'calendar' && type !== 'contacts' && type !== 'tasks') return false
  const client = connectAndroidSettings()
  if (!client) return false
  try {
    const { count } = await client.request({ operation: 'readSignOutCount', args: item ? { type, uid, item } : { type, uid } })
    return count !== null && count > 0
  } catch {
    return false
  } finally {
    client.close()
  }
}
