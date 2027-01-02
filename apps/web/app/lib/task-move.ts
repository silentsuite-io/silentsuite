import { hasOtherTaskLinks, type Task } from '@silentsuite/core'
import { canWriteCollection } from '@/app/lib/collection-access'
import { collectionPaused, currentUsage, type HostedPlan } from '@/app/lib/hosted-plan'

/** Whether tasks can move out of or into this list: it accepts writes and is not paused on Free. */
export function listTakesMoves(
  list: { id: string; accessLevel?: number } | undefined,
  hostedPlan: HostedPlan | undefined,
  usage = currentUsage(),
): boolean {
  return canWriteCollection(list) && !(hostedPlan === 'free' && collectionPaused(list?.id, usage))
}

const RELATED_TO = /^RELATED-TO(?:;(?:"[^"]*"|[^":])*)?:(.*)$/i

function relatedUids(task: Task): string[] {
  return (task.unknownProperties ?? []).flatMap((line) => {
    const uid = RELATED_TO.exec(line)?.[1]
    return uid === undefined ? [] : [uid.replace(/\\([\;,])/g, '$1').trim()]
  })
}

/**
 * Whether another app made this task a subtask or gave it subtasks (RELATED-TO). Those apps look
 * for a parent in the same list, so moving one of the tasks alone would break them apart.
 */
export function hasTaskRelation(task: Task, tasks: readonly Task[]): boolean {
  return relatedUids(task).length > 0
    || tasks.some((other) => other.id !== task.id && relatedUids(other).includes(task.uid))
}

/**
 * Whether the task has to stay in its list. With subtasks on, a subtask can move alone and loses its
 * parent. A task with subtasks stays: after an unconfirmed move of several tasks, another try could
 * copy some of them twice.
 */
export function blocksTaskMove(task: Task, tasks: readonly Task[], subtasks: boolean): boolean {
  if (!subtasks) return hasTaskRelation(task, tasks)
  return hasOtherTaskLinks(task) || tasks.some((other) => other.id !== task.id && relatedUids(other).includes(task.uid))
}
