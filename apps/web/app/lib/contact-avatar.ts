import type { Contact } from '@silentsuite/core'

type AvatarContact = Pick<Contact, 'displayName' | 'name'>

/** Up to two initials from the structured name, else from the display name. */
export function getInitials(contact: AvatarContact): string {
  const { given, family } = contact.name
  if (given && family) return `${given[0]}${family[0]}`.toUpperCase()
  if (given) return given[0]!.toUpperCase()
  if (family) return family[0]!.toUpperCase()
  const parts = contact.displayName.trim().split(/\s+/)
  if (parts.length >= 2) return `${parts[0]![0]}${parts[parts.length - 1]![0]}`.toUpperCase()
  if (parts[0]) return parts[0][0]!.toUpperCase()
  return '?'
}

/** A stable background class for an initials avatar. */
export function nameColor(name: string): string {
  let hash = 0
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash)
  }
  const colors = [
    'bg-[#047857]', 'bg-blue-700', 'bg-purple-700', 'bg-pink-700',
    'bg-amber-700', 'bg-cyan-700', 'bg-rose-700', 'bg-indigo-700',
  ]
  return colors[Math.abs(hash) % colors.length]!
}

/** Only photos embedded in the card are shown; a photo given as a link would be a request to that host. */
export function isEmbeddedPhoto(photoUrl: Contact['photoUrl']): photoUrl is string {
  return !!photoUrl && /^(data:image\/|blob:)/i.test(photoUrl)
}
