import type { AutoRestart } from './types';

/** Delay before restart attempt `attempt` (0-based). The last backoff value is the cap. */
export function backoffDelay(attempt: number, backoff: number[]): number {
  if (!backoff.length) return 1000;
  return backoff[Math.min(attempt, backoff.length - 1)];
}

/** A run that stayed up this long resets the failure counter. */
export const STABLE_AFTER_MS = 60_000;

export type RestartDecision = { action: 'restart'; delay: number; attempt: number } | { action: 'give-up'; attempts: number } | { action: 'none' };

/**
 * Pure bookkeeping for one app's crash loop. The Launcher owns the timers.
 */
export class RestartTracker {
  private failures = 0;
  private lastStart = 0;

  noteStarted(now = Date.now()): void {
    if (this.lastStart && now - this.lastStart > STABLE_AFTER_MS) this.failures = 0;
    this.lastStart = now;
  }

  /** User started/stopped by hand: forget the crash history. */
  reset(): void {
    this.failures = 0;
    this.lastStart = 0;
  }

  onCrash(policy: AutoRestart, now = Date.now()): RestartDecision {
    if (this.lastStart && now - this.lastStart > STABLE_AFTER_MS) this.failures = 0;
    if (!policy.enabled) return { action: 'none' };
    if (this.failures >= policy.maxRetries) return { action: 'give-up', attempts: this.failures };
    const attempt = this.failures++;
    return { action: 'restart', delay: backoffDelay(attempt, policy.backoff), attempt: attempt + 1 };
  }

  get count(): number {
    return this.failures;
  }
}
