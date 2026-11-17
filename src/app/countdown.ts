import { DestroyRef, Signal, computed, inject, signal } from '@angular/core';

/**
 * Whole seconds left until `target()` (epoch ms), never below 0, updated every second. Call it from
 * a component field initializer or constructor (it needs the component's DestroyRef to stop its
 * timer). Used for "Try again in 6s" buttons after the server asks us to wait.
 */
export function countdown(target: () => number): Signal<number> {
  const now = signal(Date.now());
  const id = setInterval(() => now.set(Date.now()), 1000);
  inject(DestroyRef).onDestroy(() => clearInterval(id));
  return computed(() => Math.max(0, Math.ceil((target() - now()) / 1000)));
}
