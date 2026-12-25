// The board's waits: what a request held open sleeps on, and what wakes it (spec 08, "Long-polls,
// SSE, and waiters").

/** Resolves once something calls `notify()`, or when the signal aborts: the waits of a feed. */
export class Waiters {
  private readonly waiting = new Set<() => void>()

  next(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve()
      const wake = () => {
        this.waiting.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      this.waiting.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }

  notify() {
    for (const wake of [...this.waiting]) wake()
  }
}

/** What a look came to: what it was for, or when to look again even if nothing wakes it (`due`, in epoch ms). */
export type Look<T> = { found: T } | { due: number | undefined }

/** The least time between two looks of one wait, doubled each time to the most: how often upstream's `local()` polls. */
const GAP_MS = 100
const GAP_MAX_MS = 1000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Looks until it finds something or `deadline` comes: null then. Between looks it sleeps until
 * `waiters` is notified, or until the last look's `due`, for what time alone brings (a lease
 * running out). It listens before it looks, so what lands during a look is looked at again.
 * However often it's woken, it never looks more often than polling would.
 */
export async function lookUntil<T>(deadline: number, waiters: Waiters, look: () => Promise<Look<T>>): Promise<T | null> {
  for (let gap = GAP_MS; ; gap = Math.min(gap * 2, GAP_MAX_MS)) {
    const stop = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const woken = waiters.next(stop.signal)
      const looked = await look()
      if ('found' in looked) return looked.found
      const now = Date.now()
      if (now >= deadline) return null
      timer = setTimeout(() => stop.abort(), Math.max(0, Math.min(deadline, looked.due ?? deadline) - now))
      await woken
      await sleep(Math.max(0, Math.min(deadline, now + gap) - Date.now()))
    } finally {
      clearTimeout(timer)
      stop.abort()
    }
  }
}
