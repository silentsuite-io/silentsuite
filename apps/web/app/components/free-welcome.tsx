'use client'

import { useRouter } from 'next/navigation'
import { X } from 'lucide-react'
import { Button } from '@silentsuite/ui'
import { isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { ModalDialog } from './modal-dialog'

export function FreeWelcome() {
  const router = useRouter()
  const welcome = useAuthStore(s => s.freeWelcome)

  function finish(upgrade = false) {
    const current = useAuthStore.getState()
    if (!welcome || current.freeWelcome !== welcome || current.user?.id !== welcome.userId
      || current.hostedPlan !== 'free' || !isCurrentAccountEpoch(welcome.epoch)) return
    useAuthStore.setState({ freeWelcome: { ...welcome, step: upgrade ? 'upgrade' : 'done' } })
    if (upgrade) router.push('/settings/subscription')
  }

  return (
    <ModalDialog title="Your workspace is ready" description="Keep Free or review Premium options."
      onClose={() => finish()} closeOnEscape closeOnBackdrop className="max-h-[90dvh] overflow-y-auto max-sm:mx-0 max-sm:p-4 [&_h2]:pr-7">
      <button type="button" aria-label="Close" onClick={() => finish()}
        className="absolute right-1 top-1 flex size-11 items-center justify-center">
        <X aria-hidden size={18} />
      </button>
      <div className="mt-3 space-y-3 text-sm">
        <section>
          <h3 className="font-semibold">Free</h3>
          <p>One calendar, one task list, one address book and one notebook with up to 10 notes. No time limit.</p>
        </section>
        <section className="rounded-lg border border-[rgb(var(--border))] p-3">
          <h3 className="font-semibold">Premium</h3>
          <p>Add more collections, write unlimited notes, share calendars and use the birthday calendar and contact map.</p>
        </section>
        <p>You can upgrade later in Settings.</p>
        <div className="grid gap-2">
          <Button className="min-h-11" onClick={() => finish()}>Continue for free</Button>
          <Button className="min-h-11" variant="outline" onClick={() => finish(true)}>Continue with Premium</Button>
        </div>
      </div>
    </ModalDialog>
  )
}
