import { describe, expect, it } from 'vitest';
import {
  hasOtherTaskLinks, startTaskTimer, stopTaskTimer, taskAncestors, taskDescendants, taskParentUid, taskTimeRecord,
  taskTimerStretch, taskTimeTotal, taskTree, withTaskParent, withTaskTime,
} from './task-links.js';
import { nextTaskOccurrence } from './task-recurrence.js';
import { deserializeTask, serializeTask, type Task } from './task.js';

const at = (iso: string) => new Date(iso);
const item = (...lines: string[]) => deserializeTask(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:t', 'SUMMARY:T',
  ...lines, 'END:VTODO', 'END:VCALENDAR'].join('\r\n'));
const saved = (task: Task, unknownProperties: string[]) => deserializeTask(serializeTask({ ...task, unknownProperties }));
const task = (id: string, parent?: string, listId = 'list', uid = id): Task => ({
  ...item(), id, uid, listId, ...(parent ? { unknownProperties: [`RELATED-TO:${parent}`] } : {}),
});

describe('parent', () => {
  it.each([
    ['RELATED-TO:p', 'p'],
    ['RELATED-TO;RELTYPE=PARENT:p', 'p'],
    ['related-to;reltype="parent":p', 'p'],
    ['RELATED-TO;X-A="1:2";RELTYPE=PARENT:p', 'p'],
    ['RELATED-TO:a\\,b', 'a,b'],
    ['RELATED-TO;RELTYPE=CHILD:p', undefined],
    ['RELATED-TO;RELTYPE=SIBLING:p', undefined],
    ['RELATED-TO:', undefined],
  ])('reads %s', (line, parent) => expect(taskParentUid(item(line))).toBe(parent));

  it('changes only the parent line, in place, and survives a save', () => {
    const before = item('X-A:1', 'RELATED-TO;RELTYPE=SIBLING:s', 'RELATED-TO;RELTYPE=PARENT;X-V=1:old', 'RELATED-TO:older', 'RELATED-TO;RELTYPE=CHILD:c');
    const after = saved(before, withTaskParent(before, 'a,b'));
    expect(after.unknownProperties).toEqual(['X-A:1', 'RELATED-TO;RELTYPE=SIBLING:s', 'RELATED-TO;RELTYPE=PARENT;X-V=1:a\\,b', 'RELATED-TO;RELTYPE=CHILD:c']);
    expect(taskParentUid(after)).toBe('a,b');
    expect(withTaskParent(after, null)).toEqual(['X-A:1', 'RELATED-TO;RELTYPE=SIBLING:s', 'RELATED-TO;RELTYPE=CHILD:c']);
    expect(hasOtherTaskLinks(after)).toBe(true);
  });

  it('adds a parent to a task without one', () => {
    expect(withTaskParent(item('X-A:1'), 'p')).toEqual(['X-A:1', 'RELATED-TO:p']);
    expect(hasOtherTaskLinks(item('RELATED-TO:p'))).toBe(false);
  });
});

describe('tree', () => {
  it('nests any depth and lists subtasks before their parents', () => {
    const tree = taskTree([task('a'), task('b', 'a'), task('c', 'b'), task('d', 'a')]);
    expect(tree.children.get('a')!.map((t) => t.id)).toEqual(['b', 'd']);
    const below = taskDescendants(tree, 'a').map((t) => t.id);
    expect(below.sort()).toEqual(['b', 'c', 'd']);
    const order = taskDescendants(tree, 'a').map((t) => t.id);
    expect(order.indexOf('c')).toBeLessThan(order.indexOf('b'));
    expect(taskAncestors(tree, 'c').map((t) => t.id)).toEqual(['b', 'a']);
  });

  it('shows a task with a missing parent, a parent in another list, or a circle as a normal task', () => {
    const tree = taskTree([task('a', 'gone'), task('b', 'c', 'other'), task('c'), task('x', 'y'), task('y', 'x'), task('z', 'x'), task('self', 'self')]);
    expect([...tree.parents.keys()]).toEqual(['z']);
    expect(taskDescendants(tree, 'x').map((t) => t.id)).toEqual(['z']);
  });

  it('picks the same parent for a shared UID whatever the order', () => {
    const tasks = [task('2', undefined, 'list', 'same'), task('1', undefined, 'list', 'same'), task('child', 'same')];
    for (const order of [tasks, [...tasks].reverse()]) expect(taskTree(order).parents.get('child')!.id).toBe('1');
  });
});

describe('time', () => {
  it.each([[0, undefined], [59, 'PT59S'], [60, 'PT1M'], [3600, 'PT1H'], [3605, 'PT1H0M5S'], [5100, 'PT1H25M'], [360000, 'PT100H']])(
    'stores %s seconds', (seconds, duration) => {
      const after = saved(item(), withTaskTime(item(), { spent: seconds }));
      expect(after.unknownProperties ?? []).toEqual(duration ? [`X-SILENTSUITE-TIME-SPENT:${duration}`] : []);
      expect(taskTimeRecord(after)).toEqual({ spent: seconds });
    });

  it('starts once, stops once and keeps the seconds', () => {
    const before = item('X-SILENTSUITE-TIME-SPENT:PT10S', 'X-A:1');
    const running = saved(before, startTaskTimer(before, at('2027-01-02T09:00:00.900Z'))!);
    expect(startTaskTimer(running, at('2027-01-02T09:05:00Z'))).toBeUndefined();
    expect(taskTimeTotal(running, at('2027-01-02T09:00:30Z'))).toBe(40);
    const stopped = saved(running, stopTaskTimer(running, at('2027-01-02T09:00:30Z'))!);
    expect(stopped.unknownProperties).toEqual(['X-SILENTSUITE-TIME-SPENT:PT40S', 'X-A:1']);
    expect(stopTaskTimer(stopped, at('2027-01-02T10:00:00Z'))).toBeUndefined();
  });

  it('adds nothing for a start in the future and ignores unreadable lines', () => {
    const future = item('X-SILENTSUITE-TIMER-START:20270102T100000Z');
    expect(taskTimeTotal(future, at('2027-01-02T09:00:00Z'))).toBe(0);
    expect(stopTaskTimer(future, at('2027-01-02T09:00:00Z'))).toEqual([]);
    expect(taskTimeRecord(item('X-SILENTSUITE-TIME-SPENT:-PT5M', 'X-SILENTSUITE-TIMER-START:20271399T990000Z'))).toEqual({ spent: 0 });
    expect(taskTimeRecord(item('X-SILENTSUITE-TIME-SPENT:soon', 'X-SILENTSUITE-TIMER-START:yesterday'))).toEqual({ spent: 0 });
  });

  it('ends a timer another app left running when that app finished the task', () => {
    const done = item('STATUS:COMPLETED', 'COMPLETED:20270102T093000Z', 'X-SILENTSUITE-TIME-SPENT:PT1M', 'X-SILENTSUITE-TIMER-START:20270102T090000Z');
    const later = at('2027-01-09T09:00:00Z');
    expect(taskTimeTotal(done, later)).toBe(31 * 60);
    expect(stopTaskTimer(done, later)).toEqual(['X-SILENTSUITE-TIME-SPENT:PT31M']);
    const undated = item('STATUS:COMPLETED', 'X-SILENTSUITE-TIMER-START:20270102T090000Z');
    expect(taskTimeTotal(undated, later)).toBe(0);
  });

  it('adds more than a day only when told to', () => {
    const forgotten = item('X-SILENTSUITE-TIME-SPENT:PT1M', 'X-SILENTSUITE-TIMER-START:20270102T090000Z');
    const now = at('2027-01-04T09:00:00Z');
    expect(taskTimerStretch(forgotten, now)).toBe(48 * 3600);
    expect(stopTaskTimer(forgotten, now)).toEqual(['X-SILENTSUITE-TIME-SPENT:PT1M']);
    expect(stopTaskTimer(forgotten, now, true)).toEqual(['X-SILENTSUITE-TIME-SPENT:PT48H1M']);
  });

  it('keeps the changed COUNT of a repeating task when its timer stops in the same save', () => {
    const repeating = item('DUE;VALUE=DATE:20270102', 'RRULE:FREQ=DAILY;COUNT=3', 'X-SILENTSUITE-TIMER-START:20270102T090000Z');
    const next = nextTaskOccurrence(repeating) as Partial<Task>;
    const lines = stopTaskTimer({ ...repeating, ...next }, at('2027-01-02T09:10:00Z'))!;
    expect(lines).toEqual(expect.arrayContaining(['RRULE:FREQ=DAILY;COUNT=2', 'X-SILENTSUITE-TIME-SPENT:PT10M']));
    expect(lines.some((line) => line.includes('TIMER-START'))).toBe(false);
  });
});
