import { redirect } from 'next/navigation'

// The page's address while it was an experiment.
export default function OldInvitePage() {
  redirect('/settings/invite')
}
