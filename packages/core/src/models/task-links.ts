import { escapeText, parseProperty, unescapeText } from '../utils/ical-parser.js';
import { parseICalDurationSeconds } from '../utils/ical-duration.js';
import type { Task } from './task.js';

// Parent and time live in the task's retained lines, not in model fields: versions without these
// features, and other apps that keep unknown lines, carry them through an edit unchanged.
type Lines = Pick<Task, 'unknownProperties'>;

const TIME_SPENT = 'X-SILENTSUITE-TIME-SPENT';
const TIMER_START = 'X-SILENTSUITE-TIMER-START';

/** A longer stretch is more likely a forgotten timer. It is only added when the person says so. */
export const LONG_STRETCH_SECONDS = 24 * 3600;

const named = (name: string) => (line: string) => parseProperty(line).name === name;

function isParentLine(line: string): boolean {
  if (!/^RELATED-TO[;:]/i.test(line)) return false;
  return (parseProperty(line).params['RELTYPE'] ?? 'PARENT').replace(/"/g, '').toUpperCase() === 'PARENT';
}

/** The lines with every `match` replaced by one `line` where the first stood, or removed. */
function withLine(lines: readonly string[], match: (line: string) => boolean, line: string | null): string[] {
  const at = lines.findIndex(match);
  const next = lines.filter((entry, index) => index === at || !match(entry));
  if (at === -1) return line === null ? next : [...next, line];
  if (line === null) next.splice(at, 1);
  else next[at] = line;
  return next;
}

/** The UID of the parent task. Like Tasks.org and Nextcloud, the first RELATED-TO that names a parent. */
export function taskParentUid(task: Lines): string | undefined {
  const line = task.unknownProperties?.find(isParentLine);
  return line === undefined ? undefined : unescapeText(parseProperty(line).value).trim() || undefined;
}

/** `unknownProperties` with this parent, or none. Links to siblings and children stay. */
export function withTaskParent(task: Lines, uid: string | null): string[] {
  const lines = task.unknownProperties ?? [];
  const kept = lines.find(isParentLine);
  // The line keeps the parameters another app gave it.
  const head = kept === undefined ? 'RELATED-TO:' : kept.slice(0, kept.length - parseProperty(kept).value.length);
  return withLine(lines, isParentLine, uid === null ? null : head + escapeText(uid));
}

/** Whether the task has a link that is not its parent, such as a dependency set in another app. */
export function hasOtherTaskLinks(task: Lines): boolean {
  return !!task.unknownProperties?.some((line) => /^RELATED-TO[;:]/i.test(line) && !isParentLine(line));
}

export interface TaskTime {
  /** Whole seconds recorded so far, without a running timer. */
  spent: number;
  /** When the running timer was started. */
  since?: Date;
}

export function taskTimeRecord(task: Lines): TaskTime {
  const value = (name: string) => {
    const line = task.unknownProperties?.find(named(name));
    return line === undefined ? '' : parseProperty(line).value.trim();
  };
  const start = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(value(TIMER_START));
  const since = start && new Date(`${start[1]}-${start[2]}-${start[3]}T${start[4]}:${start[5]}:${start[6]}Z`);
  return {
    spent: Math.max(0, parseICalDurationSeconds(value(TIME_SPENT)) ?? 0),
    ...(since && !Number.isNaN(since.getTime()) ? { since } : {}),
  };
}

export function withTaskTime(task: Lines, { spent, since }: TaskTime): string[] {
  const seconds = Math.max(0, Math.round(spent));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  // RFC 5545 needs the minutes between hours and seconds, even when they are 0.
  const duration = `PT${h ? `${h}H` : ''}${m || (h && s) ? `${m}M` : ''}${s ? `${s}S` : ''}`;
  const lines = withLine(task.unknownProperties ?? [], named(TIME_SPENT), seconds ? `${TIME_SPENT}:${duration}` : null);
  return withLine(lines, named(TIMER_START),
    since ? `${TIMER_START}:${since.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z` : null);
}

type Timed = Pick<Task, 'unknownProperties' | 'completed' | 'completed_at'>;

/**
 * Seconds since the timer was started, 0 without one. Another app can finish a task and leave the
 * start line; that timer ended when the task was finished, or added nothing if that is not known.
 * A start in the future, from a wrong clock, adds nothing.
 */
export function taskTimerStretch(task: Timed, now: Date): number {
  const { since } = taskTimeRecord(task);
  const end = task.completed ? task.completed_at : now;
  return since && end ? Math.max(0, Math.floor((end.getTime() - since.getTime()) / 1000)) : 0;
}

/** What to show: the recorded time plus the running stretch. */
export function taskTimeTotal(task: Timed, now: Date): number {
  const stretch = taskTimerStretch(task, now);
  return taskTimeRecord(task).spent + (task.completed && stretch > LONG_STRETCH_SECONDS ? 0 : stretch);
}

/** Undefined when the timer already runs, so a second device's start keeps the earlier one. */
export function startTaskTimer(task: Timed, now: Date): string[] | undefined {
  const { spent, since } = taskTimeRecord(task);
  return since || task.completed ? undefined : withTaskTime(task, { spent, since: now });
}

/** Undefined when no timer runs, so a second device's stop counts nothing twice. */
export function stopTaskTimer(task: Timed, now: Date, addLongStretch = false): string[] | undefined {
  const { spent, since } = taskTimeRecord(task);
  if (!since) return undefined;
  const stretch = taskTimerStretch(task, now);
  return withTaskTime(task, { spent: spent + (stretch > LONG_STRETCH_SECONDS && !addLongStretch ? 0 : stretch) });
}

export interface TaskTree {
  /** Direct subtasks by parent task id, in the order of the given tasks. */
  children: ReadonlyMap<string, Task[]>;
  /** The parent by subtask id. A task without an entry is shown as a normal task. */
  parents: ReadonlyMap<string, Task>;
}

/**
 * Parents are looked up in the same list only, as other apps do. A missing parent and every task
 * of a circle count as no parent, so no task can disappear.
 */
export function taskTree(tasks: readonly Task[]): TaskTree {
  const linked = tasks.flatMap((task) => {
    const uid = taskParentUid(task);
    return uid === undefined ? [] : [{ task, uid }];
  });
  const parents = new Map<string, Task>();
  const children = new Map<string, Task[]>();
  if (linked.length === 0) return { children, parents };

  const key = (task: Task, uid: string) => `${task.listId ?? ''}\n${uid}`;
  const byUid = new Map<string, Task>();
  for (const task of tasks) {
    const other = byUid.get(key(task, task.uid));
    // Two tasks can share a UID after an unconfirmed move. The choice must not depend on their order.
    if (!other || task.id < other.id) byUid.set(key(task, task.uid), task);
  }
  for (const { task, uid } of linked) {
    const parent = byUid.get(key(task, uid));
    if (parent) parents.set(task.id, parent);
  }

  const checked = new Set<string>();
  for (const { task } of linked) {
    const path = new Set<string>();
    let id: string | undefined = task.id;
    while (id !== undefined && !checked.has(id) && !path.has(id)) {
      path.add(id);
      id = parents.get(id)?.id;
    }
    // Walking ended on its own path: from there on it is a circle.
    if (id !== undefined && path.has(id)) {
      const members = [...path];
      for (const member of members.slice(members.indexOf(id))) parents.delete(member);
    }
    for (const member of path) checked.add(member);
  }
  for (const { task } of linked) {
    const parent = parents.get(task.id);
    if (!parent) continue;
    const siblings = children.get(parent.id);
    if (siblings) siblings.push(task);
    else children.set(parent.id, [task]);
  }
  return { children, parents };
}

/** Every task below `id`. A parent always comes after its own subtasks. */
export function taskDescendants(tree: TaskTree, id: string): Task[] {
  const found: Task[] = [];
  const open = [...(tree.children.get(id) ?? [])];
  for (let task = open.pop(); task; task = open.pop()) {
    found.push(task);
    open.push(...(tree.children.get(task.id) ?? []));
  }
  return found.reverse();
}

/** The parents above `id`, nearest first. */
export function taskAncestors(tree: TaskTree, id: string): Task[] {
  const found: Task[] = [];
  for (let parent = tree.parents.get(id); parent; parent = tree.parents.get(parent.id)) found.push(parent);
  return found;
}
