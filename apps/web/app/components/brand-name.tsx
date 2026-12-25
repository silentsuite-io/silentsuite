import { isSelfHosted } from '@/app/lib/self-hosted'

/** The name beside the logo. A self-hosted app runs on its operator's own domain, so it does not show ours. */
export function BrandName({ accent, name }: { accent: string; name: string }) {
  if (isSelfHosted) return <span className={name}>SilentSuite</span>
  return (
    <>
      <span className={accent}>app.</span><span className={name}>silentsuite</span><span className={accent}>.io</span>
    </>
  )
}
