'use client'

import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { useEffect, useState } from 'react'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useTheme } from 'next-themes'
import { Shield, ShieldCheck, Calendar, CheckSquare, Users, Sun, Moon, Lock, EyeOff, Globe } from 'lucide-react'
import { BrandName } from '@/app/components/brand-name'
import { PublicWebVitals } from './public-web-vitals'
import { SlowKeyNote } from './slow-key-note'

export default function AuthLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const t = useTranslations('AuthLayout')
  const pathname = usePathname()
  const { theme, setTheme, resolvedTheme } = useTheme()
  const [mounted, setMounted] = useState(false)

  useEffect(() => setMounted(true), [])

  const isDark = mounted ? resolvedTheme === 'dark' : true
  const androidLogin = isAndroidBundle && pathname.replace(/\/$/, '') === '/login'
  const isSignupFlow = pathname.startsWith('/signup')
  const verticalAlignment = androidLogin ? 'items-center pt-14 pb-4' : isSignupFlow
    ? 'items-start py-4 sm:items-center sm:py-8'
    : 'items-center py-4 sm:py-8'

  // overflow-hidden on both axes: with only x hidden, the glow below the page edge gives <main> a second scrollbar.
  // overflow-clip where the browser has it: hidden content can still be scrolled by focus, which moved the card off centre.
  return (
    <main data-android-first-run={androidLogin || undefined} className={`relative flex min-h-dvh justify-center overflow-hidden overflow-clip transition-colors duration-300 ${verticalAlignment} ${
      androidLogin ? '' : isDark ? 'bg-gradient-to-br from-navy-950 via-navy-900 to-emerald-950/20' : 'bg-gradient-to-br from-gray-50 via-white to-emerald-50/30'
    }`}>
      <PublicWebVitals />
      {/* Subtle grid pattern background */}
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.03]"
        aria-hidden="true"
        style={{
          backgroundImage: isDark
            ? 'linear-gradient(rgba(52,211,153,0.3) 1px, transparent 1px), linear-gradient(90deg, rgba(52,211,153,0.3) 1px, transparent 1px)'
            : 'linear-gradient(rgba(16,185,129,0.15) 1px, transparent 1px), linear-gradient(90deg, rgba(16,185,129,0.15) 1px, transparent 1px)',
          backgroundSize: '40px 40px',
        }}
      />

      {/* Multi-color gradient orbs */}
      <div className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 h-[600px] w-[600px] rounded-full blur-3xl" aria-hidden="true"
        style={{ background: isDark
          ? 'radial-gradient(circle, rgba(52,211,153,0.06) 0%, rgba(59,130,246,0.03) 50%, transparent 70%)'
          : 'radial-gradient(circle, rgba(16,185,129,0.08) 0%, rgba(59,130,246,0.04) 50%, transparent 70%)'
        }}
      />
      <div className="pointer-events-none absolute -top-32 -right-32 h-[400px] w-[400px] rounded-full blur-3xl" aria-hidden="true"
        style={{ background: isDark
          ? 'radial-gradient(circle, rgba(139,92,246,0.05) 0%, transparent 70%)'
          : 'radial-gradient(circle, rgba(139,92,246,0.06) 0%, transparent 70%)'
        }}
      />
      <div className="pointer-events-none absolute -bottom-32 -left-32 h-[400px] w-[400px] rounded-full blur-3xl" aria-hidden="true"
        style={{ background: isDark
          ? 'radial-gradient(circle, rgba(59,130,246,0.04) 0%, transparent 70%)'
          : 'radial-gradient(circle, rgba(59,130,246,0.05) 0%, transparent 70%)'
        }}
      />

      {/* Floating productivity icons */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <Calendar className={`absolute top-[12%] left-[8%] h-8 w-8 ${isDark ? 'text-emerald-500/[0.08]' : 'text-emerald-600/[0.12]'} rotate-[-15deg]`} />
        <CheckSquare className={`absolute top-[18%] right-[12%] h-7 w-7 ${isDark ? 'text-blue-400/[0.08]' : 'text-blue-500/[0.12]'} rotate-[10deg]`} />
        <Users className={`absolute bottom-[20%] left-[10%] h-7 w-7 ${isDark ? 'text-purple-400/[0.08]' : 'text-purple-500/[0.12]'} rotate-[8deg]`} />
        <Calendar className={`absolute bottom-[15%] right-[8%] h-6 w-6 ${isDark ? 'text-emerald-400/[0.08]' : 'text-emerald-500/[0.12]'} rotate-[-8deg]`} />
        <ShieldCheck className={`absolute top-[40%] left-[5%] h-6 w-6 ${isDark ? 'text-emerald-400/[0.08]' : 'text-emerald-500/[0.12]'} rotate-[12deg]`} />
        <CheckSquare className={`absolute top-[55%] right-[6%] h-5 w-5 ${isDark ? 'text-violet-400/[0.08]' : 'text-violet-500/[0.12]'} rotate-[-12deg]`} />
        <Users className={`absolute top-[8%] left-[45%] h-5 w-5 ${isDark ? 'text-blue-400/[0.08]' : 'text-blue-500/[0.12]'} rotate-[20deg]`} />
        <Shield className={`absolute bottom-[8%] right-[40%] h-6 w-6 ${isDark ? 'text-emerald-400/[0.08]' : 'text-emerald-500/[0.12]'} rotate-[-5deg]`} />
      </div>

      {/* The signup plan screen (data-plan-compare) widens the card on desktop so both plans fit side by side. */}
      <div className="relative z-10 w-full max-w-2xl px-3 sm:px-4 lg:has-[[data-plan-compare]]:max-w-4xl">
        {/* Theme toggle */}
        {mounted && (
          <div className={androidLogin ? 'fixed left-2 top-0 z-10' : 'absolute top-4 right-4 sm:top-2 sm:right-0'}>
            <button
              onClick={() => setTheme(isDark ? 'light' : 'dark')}
              className={`rounded-full ${androidLogin ? 'p-4' : 'p-2'} transition-colors ${
                isDark
                  ? 'text-navy-400 hover:text-white hover:bg-navy-800'
                  : 'text-gray-400 hover:text-gray-700 hover:bg-gray-200'
              }`}
              aria-label={isDark ? t('lightMode') : t('darkMode')}
            >
              {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        )}

        <div className="mb-4 sm:mb-8 flex flex-col items-center text-center">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center transition-colors">
              <span className="h-8 w-8 bg-contain bg-center bg-no-repeat" style={{ backgroundImage: "url('/logo-shield.svg')" }} aria-hidden="true" />
            </div>
            <span className="font-semibold text-lg tracking-[-0.04em] transition-colors">
              <BrandName accent="text-[rgb(var(--primary))]" name={isDark ? 'text-white' : 'text-gray-900'} />
            </span>
          </div>
          <div className="mt-2 sm:mt-3 flex items-center gap-1.5">
            <ShieldCheck className="h-4 w-4 text-success-500" aria-hidden="true" />
            <p className="text-sm font-medium text-success-500">
              {t('tagline')}
            </p>
          </div>
        </div>
        {/* Trust signals bar; hidden on phones during signup so the form starts higher. */}
        <div className={`mb-3 sm:mb-6 ${isSignupFlow ? 'hidden sm:flex' : 'flex'} flex-wrap items-center justify-center gap-3 sm:gap-6 text-xs transition-colors ${
          isDark ? 'text-navy-400' : 'text-gray-500'
        }`}>
          <div className="flex items-center gap-1.5">
            <Lock className="h-3.5 w-3.5 text-emerald-500" />
            <span>{t('encrypted')}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <EyeOff className="h-3.5 w-3.5 text-emerald-500" />
            <span>{t('zeroKnowledge')}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Globe className="h-3.5 w-3.5 text-emerald-500" />
            <span>{t('control')}</span>
          </div>
        </div>

        <div className={`rounded-xl border backdrop-blur-sm px-4 py-6 sm:px-8 sm:py-8 shadow-2xl transition-colors ${
          isDark
            ? 'border-navy-800 bg-navy-900/80'
            : 'border-gray-200 bg-white/80'
        }`}>
          {children}
          <SlowKeyNote signIn={!isSignupFlow} />
        </div>

        {/* Terms and conditions of the hosted service */}
        {pathname === '/signup' && !isSelfHosted && (
          <p className="mt-6 text-center text-xs text-[rgb(var(--muted))] transition-colors">
            {t.rich('consent', {
              terms: text => <a href="https://silentsuite.io/terms" target="_blank" rel="noopener noreferrer"
                className={`underline transition-colors ${isDark ? 'hover:text-navy-300' : 'hover:text-gray-600'}`}>{text}</a>,
              privacy: text => <a href="https://silentsuite.io/privacy" target="_blank" rel="noopener noreferrer"
                className={`underline transition-colors ${isDark ? 'hover:text-navy-300' : 'hover:text-gray-600'}`}>{text}</a>,
            })}
          </p>
        )}
      </div>
    </main>
  )
}
