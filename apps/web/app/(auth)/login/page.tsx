'use client'

import { ErasureStatus } from '@/app/components/erasure-status'
import { isIOSStore } from '@/app/lib/ios-store'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import { KeptChangesNotice } from '@/app/components/KeptChangesNotice'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { useRouter, useSearchParams } from 'next/navigation'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { ChevronRight, Eye, EyeOff } from 'lucide-react'
import { Button } from '@silentsuite/ui'
import { Input } from '@silentsuite/ui'
import { useAccountErrorText } from '@/app/lib/account-error-texts'
import { AUTH_REFRESH_RETRY_MESSAGE, useAuthStore } from '@/app/stores/use-auth-store'
import { normalizeServerUrl } from '@/app/lib/server-url'
import { safeReturnTo } from '@/app/lib/login-return'
import { androidBoundAccount, androidLoginEmail, isAndroidBundle, isLoginAllowedForAndroidAccount } from '@/app/lib/android-bundle'
import { isMfaLoginCancelled } from '@/app/lib/mfa'
import { isAndroidOwnServer } from '@/app/lib/android-server-transport'
import {
  adoptAndroidSession, androidSetupBridge, changeOwnServerCertificate, chooseOwnServer, handOffSession, leaveSetup,
  signInAtOwnServer, type OwnServer,
} from '@/app/lib/android-setup'

type LoginFormData = { email: string; password: string }

const OFFLINE_RETRY_MS = 15_000

function DesktopLoginNotice() {
  const t = useTranslations('DesktopLogin')
  const { desktopAuthIssue, isLoading, checkDesktopAccount, logout } = useAuthStore()
  const offline = desktopAuthIssue === 'offline'
  useEffect(() => {
    if (!offline) return
    const retry = () => { void checkDesktopAccount() }
    window.addEventListener('online', retry)
    // 'online' can fire before the server is reachable, and not at all when only the server was down.
    const timer = setInterval(retry, OFFLINE_RETRY_MS)
    return () => {
      clearInterval(timer)
      window.removeEventListener('online', retry)
    }
  }, [offline, checkDesktopAccount])

  if (!desktopAuthIssue) return null
  if (offline) {
    return (
      <div className="max-w-md mx-auto space-y-4 text-center">
        <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">{t('serverUnreachable')}</h2>
        <p role="status" className="text-sm text-[rgb(var(--muted))]">{t('offline')}</p>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Button type="button" disabled={isLoading} onClick={() => { void checkDesktopAccount() }}>
            {t('checkAgain')}
          </Button>
          {/* The only way out if the server is gone for good. Log out drops unsent changes. It stays
              enabled during a check, which can wait 15 s for an answer: logging out cancels it. */}
          <Button type="button" variant="outline" onClick={() => { if (window.confirm(t('logOutOffline'))) void logout() }}>
            {t('logOut')}
          </Button>
        </div>
      </div>
    )
  }
  if (desktopAuthIssue === 'notesKept') {
    return <p role="status" className="text-sm text-[rgb(var(--foreground))]">{t('notesKept')}</p>
  }

  return (
    <div className="space-y-2 rounded-md border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-400">
      <p role="alert">{t(desktopAuthIssue)}</p>
      {desktopAuthIssue === 'serverUnreachable' && !isIOSStore && <p>{t('connectionHelp')}</p>}
      <div className="flex flex-wrap items-center gap-3">
        {desktopAuthIssue === 'unfinished' && !isIOSStore && (
          <DesktopBrowserLink href="/signup/" className="font-medium text-emerald-500 hover:underline">
            {t('finishInBrowser')}
          </DesktopBrowserLink>
        )}
        {desktopAuthIssue === 'accountMismatch' || desktopAuthIssue === 'unlockRequired' ? (
          <Button type="button" variant="outline" disabled={isLoading} onClick={() => { void logout() }}>
            {t('logOut')}
          </Button>
        ) : (
          <Button type="button" variant="outline" disabled={isLoading} onClick={() => { void checkDesktopAccount() }}>
            {t('checkAgain')}
          </Button>
        )}
      </div>
    </div>
  )
}

/** Android sign-in to another server: first the server, which Android checks and keeps, then the person. */
function OwnServerForm() {
  const t = useTranslations('Login')
  const [server, setServer] = useState('')
  const [selected, setSelected] = useState<OwnServer | null>(null)
  const [error, setError] = useState('')
  const [leaving, setLeaving] = useState(false)
  // The second step is a history entry too, so Android's Back returns to the server.
  useEffect(() => {
    const onPopState = (event: PopStateEvent) => { if (!event.state?.ownServerSignIn) setSelected(null) }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const bridge = androidSetupBridge()
    if (!bridge || leaving) return
    const url = normalizeServerUrl(server)
    try {
      new URL(url)
    } catch {
      return setError(t('invalidServer'))
    }
    setError('')
    setLeaving(true)
    const chosen = await chooseOwnServer(bridge, url)
    if (chosen === 'left') return
    setLeaving(false)
    if (typeof chosen === 'string') return setError(t(chosen === 'invalid' ? 'invalidServer' : 'setupFailed'))
    window.history.pushState({ ...window.history.state, ownServer: true, ownServerSignIn: true }, '')
    setSelected(chosen)
  }
  if (selected) return <OwnServerSignIn server={selected} onChange={setSelected} />
  return (
    <div className="max-w-md mx-auto space-y-6">
      <h2 className="text-center text-xl font-semibold text-[rgb(var(--foreground))]">{t('ownServer')}</h2>
      <form className="space-y-4" onSubmit={submit} noValidate>
        <div className="space-y-2">
          <label htmlFor="server" className="block text-sm font-medium text-[rgb(var(--foreground))]/80">{t('server')}</label>
          <Input
            id="server"
            type="url"
            autoFocus
            autoCapitalize="none"
            placeholder="https://sync.example.com"
            value={server}
            onChange={(e) => setServer(e.target.value)}
            aria-invalid={!!error}
            aria-describedby={error ? 'server-error' : undefined}
            className={OWN_SERVER_INPUT}
          />
          {error && <p id="server-error" role="alert" className="text-xs text-red-400">{error}</p>}
        </div>
        <Button type="submit" disabled={leaving} className="w-full">{t('next')}</Button>
        <Button type="button" variant="ghost" className="min-h-11 w-full" onClick={() => window.history.back()}>{t('back')}</Button>
      </form>
    </div>
  )
}

const OWN_SERVER_INPUT = 'bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))]'

/** Android signs in there and asks for a second factor itself. This page only passes on what was typed. */
function OwnServerSignIn({ server, onChange }: { server: OwnServer; onChange: (server: OwnServer) => void }) {
  const t = useTranslations('Login')
  const mfa = useTranslations('TwoFactor')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const message = (reason: string) => {
    switch (reason) {
      case 'credentials': return t('setupWrongCredentials')
      case 'connection': return mfa('errUnreachable')
      case 'certificateRequired': return t('certificateRequired')
      case 'certificateRejected': return t('certificateRejected')
      case 'expired': return mfa('errExpired')
      case 'locked': return mfa('errRateLimited')
      case 'mfaUnavailable': return mfa('errUnavailable')
      case 'exists': return t('setupExists')
      // Going back from the 2FA step is a choice, not an error.
      case 'cancelled': return ''
      default: return t('setupFailed')
    }
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const bridge = androidSetupBridge()
    if (!bridge || busy || !username.trim() || !password) return
    setError('')
    setBusy(true)
    const outcome = await signInAtOwnServer(bridge, server, username.trim(), password)
    // Android closes this page then.
    if (outcome === 'committed' || outcome === 'unknown') return
    setBusy(false)
    setError(message(outcome))
  }
  const changeCertificate = async () => {
    const bridge = androidSetupBridge()
    if (!bridge || busy) return
    setBusy(true)
    const changed = await changeOwnServerCertificate(bridge, server, server.certificate)
    setBusy(false)
    if (!changed) return
    setError('')
    onChange(changed)
  }
  return (
    <div className="max-w-md mx-auto space-y-6">
      <div className="space-y-2 text-center">
        <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">{t('login')}</h2>
        <p className="break-all text-sm text-[rgb(var(--muted))]">{server.server}</p>
      </div>
      <form className="space-y-4" onSubmit={submit} noValidate>
        <div className="space-y-2">
          <label htmlFor="username" className="block text-sm font-medium text-[rgb(var(--foreground))]/80">{t('username')}</label>
          <Input
            id="username"
            autoFocus
            autoCapitalize="none"
            autoComplete="username"
            spellCheck={false}
            maxLength={254}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className={OWN_SERVER_INPUT}
          />
        </div>
        <div className="space-y-2">
          <label htmlFor="password" className="block text-sm font-medium text-[rgb(var(--foreground))]/80">{t('password')}</label>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-describedby={error ? 'sign-in-error' : undefined}
            className={OWN_SERVER_INPUT}
          />
        </div>
        {error && <p id="sign-in-error" role="alert" className="text-sm text-red-400">{error}</p>}
        <Button type="submit" disabled={busy || !username.trim() || !password} className="w-full">
          {busy ? t('loggingIn') : t('login')}
        </Button>
        <Button type="button" variant="outline" disabled={busy} className="min-h-11 w-full" onClick={() => { void changeCertificate() }}>
          {t(server.certificate ? 'removeCertificate' : 'chooseCertificate')}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} className="min-h-11 w-full" onClick={() => window.history.back()}>{t('back')}</Button>
      </form>
    </div>
  )
}

const ADOPT_TRIES = 5
const ADOPT_RETRY_MS = 1_000

/** The user's own server in the Android app: Android holds the sign-in, so there is none to enter here. */
function OwnServerLogin({ failed }: { failed: boolean }) {
  const t = useTranslations('SharedAccess')
  return (
    <div className="p-6 text-center text-sm text-[rgb(var(--muted))]">
      <p role="status">{t(failed ? 'accountUnconfirmed' : 'checkingAccount')}</p>
      {failed && (
        // A fresh page: Android hands the keys over at most once per load.
        <Button type="button" variant="outline" className="mt-3 min-h-11" onClick={() => window.location.reload()}>
          {t('retry')}
        </Button>
      )}
    </div>
  )
}

export default function LoginPage() {
  const t = useTranslations('Login')
const loginSchema = z.object({
    email: z.string().email(t('invalidEmail')),
    password: z.string().min(1, t('requiredPassword')),
  })
  const router = useRouter()
  const searchParams = useSearchParams()
  const errorText = useAccountErrorText()
  const { login, unlockEtebaseSession, restoreSession, fetchSubscription, isLoading, error, clearError, isAuthenticated, signupUnfinished, desktopAuthIssue } = useAuthStore()
  const [serverUrl, setServerUrl] = useState('')
  const [isRetryingRestore, setIsRetryingRestore] = useState(false)
  const [rememberDevice, setRememberDevice] = useState(isAndroidBundle)
  const [showPassword, setShowPassword] = useState(false)
  const isUnlock = searchParams.get('reason') === 'unlock'
  const isBillingReauth = searchParams.get('reason') === 'billing'

  const {
    register,
    handleSubmit,
    setError,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<LoginFormData>({
    resolver: zodResolver(loginSchema) as any,
    mode: 'onSubmit',
  })

  useEffect(() => {
    if (!isAuthenticated) return
    // On the unlock route, stay put until the user re-enters credentials --
    // an already-authenticated-but-restore-blocked user must not be bounced
    // straight back into the broken empty state (redirect loop).
    if (isUnlock || isBillingReauth) return
    const returnTo = safeReturnTo(searchParams.get('returnTo'))
    router.replace(returnTo)
  }, [isAuthenticated, isUnlock, isBillingReauth, router, searchParams])

  useEffect(() => {
    return () => clearError()
  }, [clearError])

  // Inside the Android app this view belongs to one Android account.
  const [androidAccount, setAndroidAccount] = useState<string | null>(null)
  // The Android sign-in screen: the new Android account always keeps its session, so the
  // remember choice would have no effect there. It is replaced by a plain statement.
  const [androidSetup, setAndroidSetup] = useState(false)
  const [afterSignup, setAfterSignup] = useState(false)
  const [checkedBinding, setCheckedBinding] = useState(false)
  const [boundOwnServer, setBoundOwnServer] = useState(false)
  const [adoptFailed, setAdoptFailed] = useState(false)
  useEffect(() => {
    const row = androidBoundAccount()
    const bound = row && androidLoginEmail(row)
    setAndroidAccount(bound)
    if (bound) setValue('email', bound)
    setAndroidSetup(androidSetupBridge() !== null)
    setBoundOwnServer(isAndroidOwnServer())
    setCheckedBinding(true)
    if (!androidSetupBridge()) return
    const completed = () => setAfterSignup(document.documentElement.dataset.afterSignup === '1')
    completed()
    window.addEventListener('androidsignupcomplete', completed)
    return () => window.removeEventListener('androidsignupcomplete', completed)
  }, [setValue])

  // An account made by the Android web sign-in already holds the session: its empty web home
  // takes a copy once instead of asking for the password again. The same when only the saved
  // session is gone and the page is still signed in (unlock).
  useEffect(() => {
    // Wait for the startup restore: a remembered session always wins.
    if (!isAndroidBundle || isAuthenticated !== isUnlock || isLoading) return
    const row = androidBoundAccount()
    if (!row) return
    const bound = androidLoginEmail(row)
    // Android answers only once its page check has passed and the app is in front (a permission
    // prompt pauses it). It sends focus when that changes; a few timed tries cover the rest.
    // Android hands the session over at most once per page load, so retries never mint a second one.
    let cancelled = false
    let running = false
    let tries = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const attempt = () => {
      if (cancelled || running) return
      running = true
      clearTimeout(timer)
      void adoptAndroidSession().then((adopted) => {
        running = false
        const state = useAuthStore.getState()
        if (cancelled || state.isAuthenticated !== isUnlock || state.isLoading) return
        if (adopted && isUnlock) return unlockEtebaseSession(bound, '', adopted.serverUrl, adopted).then(() => {
          if (!useAuthStore.getState().error) router.replace(safeReturnTo(searchParams.get('returnTo')))
        })
        if (adopted) return login(bound, '', adopted.serverUrl, true, adopted)
        if (++tries < ADOPT_TRIES) timer = setTimeout(attempt, ADOPT_RETRY_MS)
        else setAdoptFailed(true)
      })
    }
    attempt()
    window.addEventListener('focus', attempt)
    return () => {
      cancelled = true
      clearTimeout(timer)
      window.removeEventListener('focus', attempt)
    }
  }, [isAuthenticated, isUnlock, isLoading, login, unlockEtebaseSession, router, searchParams])

  // The automatic restore gave up on a transient refresh problem: offer the
  // same restore again, as the app runs it at startup. The form stays usable.
  const showRestoreRetry = !isAuthenticated && (isRetryingRestore || error === AUTH_REFRESH_RETRY_MESSAGE)
  const retryRestore = async () => {
    if (isRetryingRestore) return
    setIsRetryingRestore(true)
    try {
      await restoreSession()
      await fetchSubscription()
    } finally {
      setIsRetryingRestore(false)
    }
  }

  // One Android handoff at a time: a second submission's begin would be refused while the
  // first is admitted, and the first attempt would read that refusal and end its own session.
  const setupInFlight = useRef(false)

  // The form for another server is a history entry, so Android's Back returns from it to this one.
  const [ownServer, setOwnServer] = useState(false)
  useEffect(() => {
    const onPopState = (event: PopStateEvent) => setOwnServer(event.state?.ownServer === true)
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])
  const openOwnServer = () => {
    window.history.pushState({ ...window.history.state, ownServer: true }, '')
    setOwnServer(true)
  }
  const [signingUp, setSigningUp] = useState(false)
  const [signupFailed, setSignupFailed] = useState(false)
  const openSignup = async () => {
    const setup = androidSetupBridge()
    if (!setup || setupInFlight.current) return
    setSignupFailed(false)
    setSigningUp(true)
    if (await leaveSetup(setup, { op: 'signup' })) return
    setSigningUp(false)
    setSignupFailed(true)
  }

  const onSubmit = async (data: LoginFormData) => {
    if (isAndroidOwnServer()) return
    // The Android sign-in screen: sign in once here and hand the session to the new account.
    const setup = androidSetupBridge()
    if (setup) {
      if (setupInFlight.current) return
      setupInFlight.current = true
      try {
        const { etebaseLogIn } = await import('@/app/lib/etebase-auth')
        const result = await etebaseLogIn(data.email.trim(), data.password)
        if (!result.accountFingerprint) throw new Error('fingerprint')
        const outcome = await handOffSession(setup, {
          username: data.email.trim(),
          fingerprint: result.accountFingerprint,
          savedSession: result.savedSession,
        })
        if (outcome === 'rejected') setError('email', { message: t('setupFailed') })
        if (outcome === 'exists') setError('email', { message: t('setupExists') })
      } catch (err) {
        // Nothing was handed over. Going back from the 2FA step is a choice, not an error.
        if (!isMfaLoginCancelled(err)) setError('password', { message: t('setupSignInFailed') })
      } finally {
        setupInFlight.current = false
      }
      return
    }
    if (!isLoginAllowedForAndroidAccount(data.email, androidBoundAccount())) {
      setError('email', {
        message: androidAccount
          ? t('account', { account: androidAccount })
          : t('open'),
      })
      return
    }
    const useHostedBilling = !serverUrl.trim()
    const normalizedUrl = useHostedBilling ? undefined : normalizeServerUrl(serverUrl)
    // The store saves this server selection only after the credentials are
    // verified, so a failed attempt keeps the previous setting.
    if (isUnlock && isAuthenticated) {
      await unlockEtebaseSession(data.email, data.password, normalizedUrl)
    } else {
      await login(data.email, data.password, normalizedUrl, useHostedBilling && rememberDevice)
    }
    // Read the store directly to avoid a stale closure over `error`.
    const state = useAuthStore.getState()
    // Back at the 2FA code step signs nothing in: only a completed sign-in leaves this page.
    if ((isUnlock || (isBillingReauth && state.isAuthenticated)) && !state.error && !state.signInCancelled
      && (!isDesktopBundle || (state.isAuthenticated && !state.desktopAuthIssue))) {
      const returnTo = safeReturnTo(searchParams.get('returnTo'))
      router.replace(returnTo)
    }
  }

  if (isDesktopBundle && desktopAuthIssue === 'offline') return <DesktopLoginNotice />
  if (androidSetup && ownServer) return <OwnServerForm />

  if (boundOwnServer) return <OwnServerLogin failed={adoptFailed || !!error} />
  // Static Android HTML paints before hydration. Never paint a password form while
  // the existing Android account is handing its session to this page.
  if (isAndroidBundle && (!checkedBinding || (androidAccount && !isUnlock && !adoptFailed && !error))) {
    return <p role="status" className="text-center text-sm">{t('setupOpening')}</p>
  }

  return (
    <div className="max-w-md mx-auto space-y-6">
      {!isAuthenticated && !isLoading && <ErasureStatus />}
      <div className="space-y-2 text-center">
        <h2 className="text-xl font-semibold text-[rgb(var(--foreground))]">
          {isUnlock ? t('unlock') : androidSetup ? t('login') : t('welcome')}
        </h2>
        {androidSetup && afterSignup && <p role="status" className="text-sm text-[rgb(var(--foreground))]">
          {t('setupAccountReady')}
        </p>}
        {!androidSetup && <p className="text-sm text-[rgb(var(--muted))]">
          {isUnlock
            ? t('unlockHint')
            : t('hint')}
        </p>}
      </div>

      <form className="space-y-4" onSubmit={handleSubmit(onSubmit)}>
        {isDesktopBundle && <DesktopLoginNotice />}
        {/* Changes kept when a session ended without Log out (#1267). */}
        {!isDesktopBundle && !isAuthenticated && <KeptChangesNotice />}
        {error && (
          <div role="alert" className="rounded-md border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-400">
            {errorText(error, error)}
            {/* Plain link: the typed email waits in memory, never in the URL. */}
            {signupUnfinished && !isAndroidBundle && !isDesktopBundle && (
              <Link href="/signup" className="mt-2 block font-medium text-emerald-500 hover:underline">
                {t('continue')}
              </Link>
            )}
          </div>
        )}

        {showRestoreRetry && (
          <Button
            type="button"
            variant="outline"
            onClick={() => { void retryRestore() }}
            disabled={isRetryingRestore || isLoading}
            className="w-full"
          >
            {isRetryingRestore ? t('retrying') : t('retry')}
          </Button>
        )}

        <div className="space-y-2">
          <label
            htmlFor="email"
            className="block text-sm font-medium text-[rgb(var(--foreground))]/80"
          >
            {t('email')}
          </label>
          <Input
            id="email"
            type="email"
            autoFocus
            readOnly={isAndroidBundle && androidAccount !== null}
            aria-invalid={!!errors.email}
            aria-describedby={errors.email ? 'email-error' : undefined}
            {...register('email')}
            className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))]"
          />
          <div className="min-h-4">
            {errors.email && (
              <p id="email-error" role="alert" className="text-xs text-red-400">{errors.email.message}</p>
            )}
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <label htmlFor="password" className="text-sm font-medium text-[rgb(var(--foreground))]/80">
              {t('password')}
            </label>
            <a
              href="https://docs.silentsuite.io/user-guide/faq#can-i-reset-my-password"
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-[rgb(var(--primary-text))] underline"
            >
              {t('forgotPassword')}
            </a>
          </div>
          <div className="relative">
            <Input
              id="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              aria-invalid={!!errors.password}
              aria-describedby={errors.password ? 'password-error' : undefined}
              {...register('password')}
              className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))] pr-12"
            />
            <button
              type="button"
              aria-label={showPassword ? t('hidePassword') : t('showPassword')}
              aria-pressed={showPassword}
              aria-controls="password"
              onClick={() => setShowPassword((current) => !current)}
              className="absolute inset-y-0 right-0 flex w-12 items-center justify-center rounded-r-md text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]"
            >
              {showPassword ? <Eye aria-hidden="true" className="h-4 w-4" /> : <EyeOff aria-hidden="true" className="h-4 w-4" />}
            </button>
          </div>
          <div className="min-h-4">
            {errors.password && (
              <p id="password-error" role="alert" className="text-xs text-red-400">{errors.password.message}</p>
            )}
          </div>
        </div>

        {androidSetup && (
          <p className="text-xs text-[rgb(var(--muted))]">{t('setupStaysSignedIn')}</p>
        )}

        {!serverUrl.trim() && !androidSetup && (
          <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))]/40 p-3 text-sm text-[rgb(var(--foreground))]/80">
            <input
              type="checkbox"
              checked={rememberDevice}
              onChange={(e) => setRememberDevice(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-[rgb(var(--primary-text))] focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-0"
            />
            <span className="text-sm font-medium text-[rgb(var(--foreground))]/80">{t('remember')}</span>
          </label>
        )}

        <Button type="submit" disabled={isLoading || (androidSetup && (isSubmitting || signingUp))} className="w-full">
          {isLoading ? t('loggingIn') : t('login')}
        </Button>

        {/* Advanced Settings */}
        {!isAndroidBundle && <details className="group">
          <summary className="flex cursor-pointer items-center gap-2 text-xs text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors">
            <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
            {t('advanced')}
          </summary>
          <div className="mt-3 space-y-2">
            <label className="block text-xs text-[rgb(var(--muted))]">
              {t('server')}
            </label>
            <Input
              type="url"
              placeholder="https://sync.example.com"
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
              className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))] text-xs"
            />
            <p className="text-[10px] text-[rgb(var(--muted))]">
              {t('serverHint')}
            </p>
          </div>
        </details>}
      </form>

      {androidSetup && (
        <div className="space-y-2 text-center">
          <p className="text-sm text-[rgb(var(--muted))]">{t('signupHint')}</p>
          <Button type="button" variant="outline" className="min-h-11 w-full" disabled={isSubmitting || signingUp} onClick={() => { void openSignup() }}>
            {t('signup')}
          </Button>
          {signupFailed && <p role="alert" className="text-xs text-red-400">{t('signupFailed')}</p>}
          <Button type="button" variant="ghost" className="min-h-11 w-full" disabled={isSubmitting || signingUp} onClick={openOwnServer}>
            {t('ownServer')}
          </Button>
        </div>
      )}

      {!isAndroidBundle && !isIOSStore && <p className="text-center text-sm text-[rgb(var(--muted))]">
        {t('signupHint')}{' '}
        <DesktopBrowserLink href="/signup" className="text-emerald-500 hover:underline">
          {t('signup')}
        </DesktopBrowserLink>
      </p>}
    </div>
  )
}
