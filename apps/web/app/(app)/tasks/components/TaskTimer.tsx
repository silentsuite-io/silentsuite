'use client'

import { useEffect, useState } from 'react'
import { Play, Square, Timer } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { LONG_STRETCH_SECONDS, taskTimeRecord, taskTimerStretch, taskTimeTotal, type Task } from '@silentsuite/core'
import { useTaskStore } from '@/app/stores/use-task-store'

/** "1 hr 25 min" in the app's language; a started minute is not shown yet. */
export function formatTimeSpent(seconds: number, locale: string): string {
  const unit = (value: number, name: 'hour' | 'minute') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'short' }).format(value)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  return [hours > 0 && unit(hours, 'hour'), (minutes > 0 || hours === 0) && unit(minutes, 'minute')].filter(Boolean).join(' ')
}

/**
 * Whether to add the running stretch when the timer ends. Only a stretch over a day is asked about:
 * the timer was probably forgotten.
 */
export function useAskLongStretch(): (task: Task) => boolean {
  const t = useTranslations('TasksPage')
  const locale = useLocale()
  return (task) => {
    const stretch = taskTimerStretch(task, new Date())
    return stretch > LONG_STRETCH_SECONDS && window.confirm(t('addLongTime', { time: formatTimeSpent(stretch, locale) }))
  }
}

/** The recorded time, counting on while the timer runs. */
function useTaskTime(task: Task): { running: boolean; total: number; time: string } {
  const locale = useLocale()
  const running = !task.completed && taskTimeRecord(task).since !== undefined
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    if (!running) return
    setNow(new Date())
    const timer = setInterval(() => setNow(new Date()), 10_000)
    return () => clearInterval(timer)
  }, [running])
  const total = taskTimeTotal(task, now)
  return { running, total, time: formatTimeSpent(total, locale) }
}

/** The time as text; nothing for a task without one. */
export function TaskTimeSpent({ task, className = '' }: { task: Task; className?: string }) {
  const t = useTranslations('TasksPage')
  const { running, total, time } = useTaskTime(task)
  if (!running && total < 60) return null
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 text-xs ${running ? 'text-[rgb(var(--primary-text))]' : 'text-[rgb(var(--muted))]'} ${className}`}>
      <Timer className="h-3.5 w-3.5" role="img" aria-label={t('timeSpent')} />
      {time}
    </span>
  )
}

/**
 * Start and Stop. A closed row only has Stop, while the timer runs; on phones its time stands under
 * the title instead, which leaves the width to the title.
 */
export function TaskTimer({ task, opened, disabled }: { task: Task; opened: boolean; disabled: boolean }) {
  const t = useTranslations('TasksPage')
  const changeTimer = useTaskStore((s) => s.changeTimer)
  const addLongStretch = useAskLongStretch()
  const { running, time } = useTaskTime(task)
  if (!running && (!opened || task.completed || disabled)) return <TaskTimeSpent task={task} className={opened ? '' : 'max-md:hidden'} />
  const Icon = running ? Square : Play
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation()
        void changeTimer(task.id, running ? 'stop' : 'start', running && addLongStretch(task))
      }}
      aria-label={`${t(running ? 'stopTimer' : 'startTimer')}, ${time}`}
      data-hover-text={t(running ? 'stopTimer' : 'startTimer')}
      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium max-md:min-h-[44px] max-md:min-w-[44px] max-md:justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-50 ${
        running ? 'text-[rgb(var(--primary-text))]' : 'text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]'
      }`}
    >
      <Icon className={running ? 'h-3 w-3 fill-current' : 'h-3.5 w-3.5'} aria-hidden="true" />
      <span className={opened ? '' : 'max-md:hidden'}>{time}</span>
    </button>
  )
}
