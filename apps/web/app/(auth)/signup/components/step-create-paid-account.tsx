'use client'

import { useTranslations } from 'next-intl'
import { useMemo, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Check, Eye, EyeOff } from 'lucide-react'
import { Button, Input } from '@silentsuite/ui'
import { isMfaLoginCancelled } from '@/app/lib/mfa'

type SignupTranslator = ReturnType<typeof useTranslations<'SignupSteps'>>

const accountSchema = (t: SignupTranslator) => z
  .object({
    password: z
      .string()
      .min(8, t('passwordLength'))
      .regex(/[A-Z]/, t('passwordUpper'))
      .regex(/[a-z]/, t('passwordLower'))
      .regex(/[0-9]/, t('passwordNumber')),
    confirmPassword: z.string(),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  })

export type PaidAccountFormData = z.infer<ReturnType<typeof accountSchema>>

function PasswordStrength({ password, t }: { password: string; t: SignupTranslator }) {
  const checks = [
    { label: t('length'), met: password.length >= 8 },
    { label: t('upper'), met: /[A-Z]/.test(password) },
    { label: t('lower'), met: /[a-z]/.test(password) },
    { label: t('number'), met: /[0-9]/.test(password) },
  ]
  const metCount = checks.filter((c) => c.met).length

  if (!password) return null

  return (
    <div className="mt-2 space-y-2">
      <div className="flex gap-1">
        {[1, 2, 3, 4].map((i) => (
          <div
            key={i}
            className={`h-1 flex-1 rounded-full transition-colors ${
              i <= metCount
                ? metCount <= 2
                  ? 'bg-red-500'
                  : metCount === 3
                    ? 'bg-yellow-500'
                    : 'bg-[rgb(var(--success))]'
                : 'bg-[rgb(var(--border))]'
            }`}
          />
        ))}
      </div>
      <ul className="space-y-1">
        {checks.map((check) => (
          <li
            key={check.label}
            className={`flex items-center gap-1.5 text-xs ${check.met ? 'text-[rgb(var(--success-text))]' : 'text-[rgb(var(--muted))]'}`}
          >
            {check.met ? <Check className="h-3 w-3" /> : <div className="h-3 w-3 rounded-full border border-[rgb(var(--border))]" />}
            {check.label}
          </li>
        ))}
      </ul>
    </div>
  )
}

export function StepCreatePaidAccount({
  email,
  onNext,
  initialError,
  continuation = 'payment-confirmed',
  initialData,
  accountReady = false,
  free = false,
  premiumUpfront,
  retryFree,
  planNext = false,
}: {
  email: string
  onNext: (data: PaidAccountFormData) => Promise<void>
  initialError?: string | null
  initialData?: PaidAccountFormData
  /** Verified signup chooses a password once; the parent retains it only in memory. */
  continuation?: 'payment-confirmed' | 'payment-return' | 'verified-no-card'
  /** This browser already created the account: ask for its existing password and sign in. */
  accountReady?: boolean
  free?: boolean | null
  premiumUpfront?: boolean
  retryFree?: () => Promise<void>
  /** The plan is chosen on its own screen after this one; nothing is created here. */
  planNext?: boolean
}) {
  const t = useTranslations('SignupSteps')
  const paidAccountSchema = useMemo(() => accountSchema(t), [t])
  const passwordOnly = continuation === 'verified-no-card' || accountReady
  const [acknowledged, setAcknowledged] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(initialError ?? null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const [showPassword, setShowPassword] = useState(false)
  const {
    register,
    handleSubmit,
    watch,
    formState: { errors, isValid },
  } = useForm<PaidAccountFormData>({
    resolver: zodResolver(passwordOnly
      ? z.object({ password: paidAccountSchema.shape.password })
      : paidAccountSchema) as any,
    defaultValues: initialData,
    mode: 'onChange',
  })
  const password = watch('password', '')

  function submitLabel() {
    if (continuation === 'verified-no-card') {
      if (isSubmitting) return t('loading')
      if (planNext) return t('continue')
      if (free) return t('create')
      return premiumUpfront ? 'Continue to payment methods' : 'Continue to trial options'
    }
    if (accountReady) return isSubmitting ? 'Signing in...' : 'Sign in and continue'
    return isSubmitting ? 'Creating account...' : 'Create account and continue'
  }

  return (
    <div className="space-y-5 animate-in fade-in slide-in-from-right-4 duration-300 motion-reduce:animate-none">
      <div className="space-y-2 text-center">
        <h2 className="text-lg sm:text-xl font-semibold text-[rgb(var(--foreground))]">
          {continuation === 'verified-no-card' ? t('choosePassword') : accountReady ? 'Enter your password' : 'Create your account'}
        </h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          {continuation === 'verified-no-card'
            ? free !== false || premiumUpfront ? t('verified', { email })
              : <>Your email is verified. Choose a password, then select a trial or payment option for <span className="font-medium text-[rgb(var(--foreground))]">{email}</span>.</>
            : accountReady
            ? <>Your account is already created. Enter the password you chose for <span className="font-medium text-[rgb(var(--foreground))]">{email}</span> to continue.</>
            : continuation === 'payment-return'
            ? <>Choose the password for <span className="font-medium text-[rgb(var(--foreground))]">{email}</span>. Billing must confirm the original payment before access is activated.</>
            : <>Payment is confirmed. Choose the password for <span className="font-medium text-[rgb(var(--foreground))]">{email}</span>.</>}
        </p>
      </div>

      <form onSubmit={handleSubmit(async (data) => {
        if (submittingRef.current || free === null || (free && !acknowledged)) return
        submittingRef.current = true
        setSubmitError(null)
        setIsSubmitting(true)
        try {
          const values = passwordOnly ? { ...data, confirmPassword: data.password } : data
          await onNext(values)
        } catch (err) {
          if (!isMfaLoginCancelled(err)) setSubmitError(err instanceof Error ? err.message : t('failed'))
        } finally {
          submittingRef.current = false
          setIsSubmitting(false)
        }
      })} className="space-y-4">
        {!free && <div className="space-y-2 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 text-sm">
          <p className="text-[rgb(var(--muted))]">Account email</p>
          <p className="font-medium text-[rgb(var(--foreground))]">{email}</p>
        </div>}

        <div className="space-y-2">
          <label htmlFor="paid-signup-password" className="block text-sm font-medium text-[rgb(var(--foreground))]/80">
            {t('password')}
          </label>
          <div className="relative">
            <Input
              id="paid-signup-password"
              type={showPassword ? "text" : "password"}
              autoComplete={accountReady ? 'current-password' : 'new-password'}
              aria-invalid={!!errors.password}
              aria-describedby={errors.password ? 'paid-signup-password-hint paid-signup-password-error' : 'paid-signup-password-hint'}
              {...register('password')}
              className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))] pr-12"
            />
            <button
              type="button"
              aria-label={showPassword ? t('hide') : t('show')}
              aria-pressed={showPassword}
              aria-controls="paid-signup-password"
              onClick={() => setShowPassword(!showPassword)}
              className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-md text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]"
            >
              {showPassword ? <Eye aria-hidden="true" className="h-4 w-4" /> : <EyeOff aria-hidden="true" className="h-4 w-4" />}
            </button>
          </div>
          <p id="paid-signup-password-hint" className="text-xs text-[rgb(var(--muted))]">
            {free ? t('store') : <>We can&apos;t reset this password. If you lose it, your data can&apos;t be recovered. Store it in a password manager.</>}
          </p>
          {errors.password && <p id="paid-signup-password-error" role="alert" className="text-xs text-red-400">{errors.password.message}</p>}
          <PasswordStrength password={password} t={t} />
        </div>

        {!passwordOnly && <div className="space-y-2">
          <label htmlFor="paid-signup-confirm-password" className="block text-sm font-medium text-[rgb(var(--foreground))]/80">
            Confirm password
          </label>
          <Input
            id="paid-signup-confirm-password"
            type="password"
            aria-invalid={!!errors.confirmPassword}
            aria-describedby={errors.confirmPassword ? 'paid-signup-confirm-password-error' : undefined}
            {...register('confirmPassword')}
            className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))]"
          />
          {errors.confirmPassword && <p id="paid-signup-confirm-password-error" role="alert" className="text-xs text-red-400">{errors.confirmPassword.message}</p>}
        </div>}

        {submitError && (
          <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 p-3">
            <p className="text-sm text-red-400">{submitError}</p>
          </div>
        )}

        {free && <label className="flex items-start gap-3 text-sm">
          <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-600" checked={acknowledged}
            onChange={event => setAcknowledged(event.target.checked)} />
          {t('acknowledge')}
        </label>}
        {free === null && <div role="alert" className="space-y-2 text-sm">
          <p>We couldn’t check whether Free signup is available. Try again.</p>
          <Button type="button" className="w-full" disabled={isSubmitting} onClick={async () => {
            if (submittingRef.current) return
            submittingRef.current = true
            setIsSubmitting(true)
            try { await retryFree?.() } finally { submittingRef.current = false; setIsSubmitting(false) }
          }}>Retry Free availability</Button>
        </div>}
        {free !== null && <Button type="submit" disabled={!isValid || isSubmitting || (free && !acknowledged)} className="w-full">
          {submitLabel()}
        </Button>}
      </form>
    </div>
  )
}
