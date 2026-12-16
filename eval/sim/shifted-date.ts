/**
 * Shifts Date globally so new Date(), Date.now() and PGlite's now() all follow
 * the sim clock. Between jumps, real time passes naturally — AI thinking time
 * counts and timers don't hang. Time only moves forward.
 *
 * Usage:
 *   const handle = installShiftedDate(simStart.getTime() - Date.now());
 *   // new Date() now returns sim time
 *   handle.advance(60_000);   // jump forward 1 minute
 *   handle.jumpTo(target);    // jump to a specific instant
 *   handle.restore();         // put real Date back
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Date constructor overloads are unrepresentable without any
type AnyArgs = any[];

const RealDate = globalThis.Date;
let _offset = 0;

function shiftedNow(): number {
  return RealDate.now() + _offset;
}

/** Date subclass whose no-arg constructor and static now() follow the shift. */
class ShiftedDate extends RealDate {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Date has 7+ constructor overloads
  constructor(...args: any[]) {
    if (args.length === 0) {
      super(shiftedNow());
    } else if (args.length === 1) {
      super(args[0]);
    } else {
      // year, month, [date, hours, minutes, seconds, ms]
      super(args[0], args[1], args[2], args[3], args[4], args[5], args[6]);
    }
  }
  static override now(): number {
    return shiftedNow();
  }
}

// Keep instanceof working.
Object.setPrototypeOf(ShiftedDate.prototype, RealDate.prototype);
Object.setPrototypeOf(ShiftedDate, RealDate);

export interface ShiftedDateHandle {
  /** Put real Date back. */
  restore(): void;
  /** Real wall-clock milliseconds (for log timestamps and durations). */
  realNow(): number;
  /** Current offset in ms (sim - real). */
  getOffset(): number;
  /** Jump forward by ms. No-op if ms <= 0. */
  advance(ms: number): void;
  /** Jump so that new Date() returns `target`. No-op if target is in the past. */
  jumpTo(target: Date): void;
}

export function installShiftedDate(initialOffsetMs: number): ShiftedDateHandle {
  _offset = initialOffsetMs;
  globalThis.Date = ShiftedDate as DateConstructor;
  // Expose realNow for the logger (created before the handle is available).
  (globalThis as { _realDateNow?: () => number })._realDateNow = () => RealDate.now();

  return {
    restore() {
      globalThis.Date = RealDate;
      _offset = 0;
    },
    realNow() {
      return RealDate.now();
    },
    getOffset() {
      return _offset;
    },
    advance(ms: number) {
      if (ms > 0) _offset += ms;
    },
    jumpTo(target: Date) {
      const diff = target.getTime() - shiftedNow();
      if (diff > 0) _offset += diff;
    },
  };
}

/** The Monday of the current real week (for sim start dates that match web searches). */
export function currentWeekMonday(): string {
  const now = new RealDate();
  const day = now.getUTCDay(); // 0=Sun, 1=Mon, ...
  const diff = day === 0 ? -6 : 1 - day;
  const mon = new RealDate(now);
  mon.setUTCDate(mon.getUTCDate() + diff);
  return mon.toISOString().slice(0, 10);
}

/**
 * Sim clock that reads from the shifted Date. EvalClock and Date are the same
 * clock — now() returns new Date(), advance() and set() update the global shift.
 *
 * Extends EvalClock so it can be passed to startEvalApp without changing the interface.
 */
import { EvalClock } from "../clock.js";

export class SimClock extends EvalClock {
  private handle: ShiftedDateHandle;

  constructor(start: Date, handle: ShiftedDateHandle) {
    super(start); // sets the EvalClock's internal ms (never read by SimClock)
    this.handle = handle;
    handle.jumpTo(start);
  }

  // Override EvalClock's arrow property — now() reads the shifted global Date.
  override now = (): Date => new Date();

  override advance(ms: number): void {
    this.handle.advance(ms);
  }

  override set(at: Date): void {
    this.handle.jumpTo(at);
  }

  get realNow(): () => number {
    return this.handle.realNow;
  }

  get shiftHandle(): ShiftedDateHandle {
    return this.handle;
  }
}

export { RealDate };
