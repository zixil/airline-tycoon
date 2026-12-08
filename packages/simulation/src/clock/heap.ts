import { compareCodepoint, type SimMinute } from '@airline-tycoon/shared';
import type { EventPriorityCode } from './index.js';

export interface OrderedEventKey {
  readonly id: string;
  readonly simMinute: SimMinute;
  readonly priority: EventPriorityCode;
  readonly sequence: number;
}

export interface ClockPosition {
  readonly simMinute: SimMinute;
  readonly phase: EventPriorityCode;
}

/**
 * Total deterministic order for queued simulation events (ARCHITECTURE.md §8):
 * (simMinute, priority, sequence, id).
 */
export function compareOrderedEvents(a: OrderedEventKey, b: OrderedEventKey): number {
  if (a.simMinute !== b.simMinute) {
    return a.simMinute - b.simMinute;
  }
  if (a.priority !== b.priority) {
    return a.priority - b.priority;
  }
  if (a.sequence !== b.sequence) {
    return a.sequence - b.sequence;
  }
  return compareCodepoint(a.id, b.id);
}

/**
 * Compares two (simMinute, phase/priority) clock positions.
 */
export function compareClockPositions(a: ClockPosition, b: ClockPosition): number {
  if (a.simMinute !== b.simMinute) {
    return a.simMinute - b.simMinute;
  }
  return a.phase - b.phase;
}

/**
 * Enforces ARCHITECTURE.md §8 invariant:
 * no handler may enqueue an event at an earlier (simMinute, priority) than the current cursor.
 */
export function assertValidEventEnqueue(
  cursor: ClockPosition,
  event: Pick<OrderedEventKey, 'id' | 'simMinute' | 'priority'>,
): void {
  if (
    event.simMinute < cursor.simMinute ||
    (event.simMinute === cursor.simMinute && event.priority < cursor.phase)
  ) {
    throw new RangeError(
      `Event queue monotonicity violation: cannot enqueue "${event.id}" at (${String(event.simMinute)}, ${String(event.priority)}) behind cursor (${String(cursor.simMinute)}, ${String(cursor.phase)})`,
    );
  }
}

/**
 * Binary min-heap ordered by (simMinute, priority, sequence, id).
 * Deterministic across all JS runtimes; supports snapshot extraction in sorted order.
 */
export class EventMinHeap<T extends OrderedEventKey> {
  private readonly items: T[] = [];

  constructor(initialItems?: readonly T[]) {
    if (initialItems && initialItems.length > 0) {
      for (const item of initialItems) {
        this.items.push(item);
      }
      for (let i = Math.floor(this.items.length / 2) - 1; i >= 0; i -= 1) {
        this.siftDown(i);
      }
    }
  }

  get size(): number {
    return this.items.length;
  }

  isEmpty(): boolean {
    return this.items.length === 0;
  }

  peek(): T | undefined {
    return this.items[0];
  }

  push(item: T): void {
    this.items.push(item);
    this.siftUp(this.items.length - 1);
  }

  pop(): T | undefined {
    const length = this.items.length;
    if (length === 0) {
      return undefined;
    }
    const min = this.items[0];
    const last = this.items.pop();
    if (length > 1 && last !== undefined) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return min;
  }

  /**
   * Returns all remaining events in canonical sorted order without mutating the heap.
   */
  toSortedArray(): T[] {
    return [...this.items].sort(compareOrderedEvents);
  }

  private siftUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const curItem = this.items[i];
      const parentItem = this.items[parent];
      if (!curItem || !parentItem || compareOrderedEvents(curItem, parentItem) >= 0) {
        break;
      }
      this.items[i] = parentItem;
      this.items[parent] = curItem;
      i = parent;
    }
  }

  private siftDown(index: number): void {
    let i = index;
    const len = this.items.length;
    while (i < len) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;

      const smallestItem = this.items[smallest];
      const leftItem = left < len ? this.items[left] : undefined;
      if (leftItem && smallestItem && compareOrderedEvents(leftItem, smallestItem) < 0) {
        smallest = left;
      }

      const nextSmallestItem = this.items[smallest];
      const rightItem = right < len ? this.items[right] : undefined;
      if (rightItem && nextSmallestItem && compareOrderedEvents(rightItem, nextSmallestItem) < 0) {
        smallest = right;
      }

      if (smallest === i) {
        break;
      }
      const cur = this.items[i];
      const target = this.items[smallest];
      if (!cur || !target) {
        break;
      }
      this.items[i] = target;
      this.items[smallest] = cur;
      i = smallest;
    }
  }
}
