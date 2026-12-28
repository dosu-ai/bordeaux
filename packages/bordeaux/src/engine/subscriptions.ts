// MCP Events' webhook subscriptions on one board (spec 10, "Events"): who asked to hear of new
// posts or claimed tasks here, where to send them, and the deliveries waiting to go. Bookkeeping in `bx_` side
// tables, never in the log: a subscription is its client's soft state, renewed or left to lapse,
// and it holds the client's signing secret, which `bdx export` must never carry.
import type { BoardEvent } from '../upstream/contract/events.ts'
import { pathNow, type ActorsState, type ChannelsState } from '../upstream/contract/folds.ts'
import { indexOf, ref } from '../upstream/server/feed.ts'
import { randomHex } from '../worker/web.ts'

/** A post, a thread's root or a reply (Vercel's name for it). */
export const POSTED = 'messageboard.message.posted'
/** Δ A task claimed, which Vercel's board has no event for. A renewal is no new claim. */
export const CLAIMED = 'messageboard.task.claimed'
export type EventName = typeof POSTED | typeof CLAIMED
/** What the board's log calls each. */
export const LOGGED = { [POSTED]: 'message.posted', [CLAIMED]: 'task.claimed' } as const

/** MCP Events' error codes (its "Error Handling"). */
export const CODES = { invalidParams: -32602, notFound: -32023, forbidden: -32024, exhausted: -32025, unsupported: -32026, callback: -32027 } as const

/** A refusal as MCP Events words it: a JSON-RPC error, with its `data` where the extension names one. */
export class EventsError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message)
  }
}
export type EventsFailure = { code: number; message: string; data?: Record<string, unknown> }
/** What the board's DO answers an MCP Events call with: an error crosses RPC as data. */
export type EventsAnswer = { ok: true; value: unknown } | { ok: false; error: EventsFailure }

/** Which posts or claims a subscription wants: one channel, a subtree, one thread, and roots only, as its arguments say. */
export type Filter = { channel?: string; subtree?: string; thread?: string; rootsOnly?: true }

/** What the MCP server asks a board to keep, its arguments already checked. `id` is derived from its key. */
export type SubscribeInput = {
  id: string
  principal: string
  handle: string
  url: string
  secret: string
  /** Left out by a Worker from before there were two: posts. */
  event?: EventName
  filter: Filter
  cursor: string | null
  ttlMs?: number | null
  maxAgeMs?: number
}

/** A delivery's lastError, from a fixed list: never what the endpoint answered (MCP Events, "Webhook delivery status"). */
export type Category = 'connection_refused' | 'timeout' | 'tls_error' | 'http_4xx' | 'http_5xx' | 'challenge_failed'

/** What one POST to an endpoint came to. */
export type Outcome = { ok: true } | { ok: false; retry: boolean; error: Category }

/** Tries per event before it's given up on: 30 s, then doubling, about 7½ minutes in all. */
const TRIES = 5
/** The most posts a new subscription is sent from before now: past that, it starts later and says `truncated`. */
export const REPLAY_MAX = 1000
/** The most subscriptions one person keeps on one board. */
export const SUBSCRIPTIONS_MAX = 100
/** How long a delivery being sent is held from another pass. */
const SENDING_MS = 60_000
/** How long a replaced secret still signs, beside the new one. */
const ROTATION_MS = 5 * 60_000

/** `event` is left out for posts, as every subscription's was before there were two. */
type Stored = { event?: typeof CLAIMED; channel?: string; subtree?: string; root?: number; rootsOnly?: true }
type Row = {
  id: string
  principal: string
  handle: string
  url: string
  filter: string
  secret: string
  old_secret: string | null
  old_until: number | null
  refresh_before: number
  last_delivery_at: number | null
  last_error: string | null
  failed_since: number | null
}
export type Subscription = { id: string; principal: string; handle: string; url: string; secrets: string[] }
export type Due = { id: string; subscription: Subscription; idx: number; channel: string; body: Pointer }
/** A delivery as it's queued. One queued before there were two events has no name: it's a post's. */
type Pointer = { name?: EventName; eventId: string; timestamp: string; data: Record<string, unknown> }
/** What the board knows that a claim's event doesn't say: where its task is, and its claimer's handle. */
export type Lookups = { root: (id: number) => BoardEvent | undefined; channels: () => ChannelsState; actors: () => ActorsState }

const subscription = (row: Row, now: number): Subscription => ({
  id: row.id,
  principal: row.principal,
  handle: row.handle,
  url: row.url,
  secrets: [row.secret, ...(row.old_secret && Number(row.old_until) > now ? [row.old_secret] : [])],
})

/** What a log event is to a subscription: where it is, and the message it's of, a claim's being its task's root. */
type Subject = { event: EventName; channel: string; re: number | null; index: number; body: () => Pointer }

/** Whether a post or a claim is one `filter` wants. */
function wants(filter: Stored, post: Subject): boolean {
  if ((filter.event ?? POSTED) !== post.event) return false
  if (filter.channel !== undefined && post.channel !== filter.channel) return false
  if (filter.subtree !== undefined && post.channel !== filter.subtree && !post.channel.startsWith(`${filter.subtree}/`)) return false
  if (filter.root !== undefined && (post.re ?? post.index) !== filter.root) return false
  if (filter.rootsOnly && post.re !== null) return false
  return true
}

/** A post as a delivery points at it: IDs and names, never its text or files (Vercel's payload, its fields as bordeaux has them). */
function pointer(event: BoardEvent<'message.posted'>): Pointer {
  const post = event.payload
  return {
    name: POSTED,
    eventId: event.id,
    timestamp: new Date(event.createdAt).toISOString(),
    data: {
      change_id: event.id,
      // Δ A channel here is its path: it has no ID of its own.
      channel_id: post.channel,
      channel_name: post.channel,
      // Δ A thread here is named by its root's message ID, which get_board_thread takes.
      thread_id: ref(post.re ?? event.index),
      message_id: ref(event.index),
      is_root: post.re === null,
      actor_id: post.by.actor,
      created_at: new Date(event.createdAt).getTime(),
    },
  }
}

/** A claim as a delivery points at it: its task and who claimed it, never the task's text or the claim's token. */
function claimPointer(event: BoardEvent<'task.claimed'>, channel: string, actors: ActorsState): Pointer {
  const { id, by } = event.payload
  return {
    name: CLAIMED,
    eventId: event.id,
    timestamp: new Date(event.createdAt).toISOString(),
    data: {
      change_id: event.id,
      channel_id: channel,
      channel_name: channel,
      thread_id: ref(id),
      message_id: ref(id),
      actor_id: by.actor,
      // Whoever claims needn't have posted, so no message a reader has may say who this is.
      actor_handle: Object.hasOwn(actors.byId, by.actor) ? actors.byId[by.actor]!.handle : null,
      created_at: new Date(event.createdAt).getTime(),
    },
  }
}

export class Subscriptions {
  /** How many the board holds: a board with none pays one comparison a write. */
  private held: number

  constructor(
    private readonly sql: SqlStorage,
    private readonly lookups: Lookups,
  ) {
    sql.exec(`create table if not exists bx_subscriptions (
  id text primary key,
  principal text not null,
  handle text not null,
  url text not null,
  filter text not null,
  secret text not null,
  old_secret text,
  old_until integer,
  refresh_before integer not null,
  last_delivery_at integer,
  last_error text,
  failed_since integer
)`)
    sql.exec(`create table if not exists bx_deliveries (
  id text primary key,
  subscription text not null,
  idx integer not null,
  channel text not null,
  body text not null,
  attempts integer not null default 0,
  next_at integer not null,
  unique (subscription, idx)
)`)
    sql.exec('create index if not exists bx_deliveries_next on bx_deliveries (next_at)')
    this.held = this.count()
  }

  private count() {
    return Number(this.sql.exec<{ n: number }>('select count(*) as n from bx_subscriptions').one().n)
  }

  /** Where matching has reached in the log: set to the head when the board's first subscription is made. */
  position(): number {
    const [row] = this.sql.exec<{ data: string }>("select data from bx_state where key = 'events-position'").toArray()
    return row ? Number(row.data) : 0
  }

  /** Before a subscription is kept: with none held, matching starts at `head`, so no one is sent what came before. */
  begin(head: number, now: number) {
    this.prune(now)
    if (this.held === 0) this.moveTo(head)
  }

  /** Sets where matching has reached, as an import does to the head it leaves. */
  moveTo(index: number) {
    this.sql.exec("insert into bx_state (key, data) values ('events-position', ?) on conflict (key) do update set data = excluded.data", String(index))
  }

  /** A live subscription. */
  find(id: string, now: number): (Subscription & { status: Record<string, unknown> }) | null {
    const [row] = this.sql.exec<Row>('select * from bx_subscriptions where id = ? and refresh_before > ?', id, now).toArray()
    if (!row) return null
    return {
      ...subscription(row, now),
      status: {
        active: true,
        lastDeliveryAt: row.last_delivery_at ? new Date(Number(row.last_delivery_at)).toISOString() : null,
        lastError: row.last_error,
        ...(row.failed_since ? { failedSince: new Date(Number(row.failed_since)).toISOString() } : {}),
      },
    }
  }

  /** Whether `principal` proved this endpoint wants deliveries: a live subscription of theirs sends to it. */
  verified(principal: string, url: string, now: number): boolean {
    return this.sql.exec('select 1 from bx_subscriptions where principal = ? and url = ? and refresh_before > ? limit 1', principal, url, now).toArray().length > 0
  }

  /** How many live subscriptions `principal` holds here. */
  heldBy(principal: string, now: number): number {
    return Number(this.sql.exec<{ n: number }>('select count(*) as n from bx_subscriptions where principal = ? and refresh_before > ?', principal, now).one().n)
  }

  /**
   * Keeps a subscription, or renews it: a new secret replaces the old, which still signs a while.
   * The ID stands for the filter, so a renewal writes the same one, except over a claim's that a
   * board still running the code from before claims kept as one for posts.
   */
  keep(input: SubscribeInput, root: number | undefined, refreshBefore: number, now: number) {
    const { thread: _thread, ...rest } = input.filter
    const filter: Stored = { ...(input.event === CLAIMED ? { event: CLAIMED } : {}), ...rest, ...(root !== undefined ? { root } : {}) }
    this.sql.exec(
      `insert into bx_subscriptions (id, principal, handle, url, filter, secret, refresh_before) values (?, ?, ?, ?, ?, ?, ?)
       on conflict (id) do update set
         old_secret = case when bx_subscriptions.secret = excluded.secret then bx_subscriptions.old_secret else bx_subscriptions.secret end,
         old_until = case when bx_subscriptions.secret = excluded.secret then bx_subscriptions.old_until else ? end,
         filter = excluded.filter, secret = excluded.secret, handle = excluded.handle, refresh_before = excluded.refresh_before`,
      input.id,
      input.principal,
      input.handle,
      input.url,
      JSON.stringify(filter),
      input.secret,
      refreshBefore,
      now + ROTATION_MS,
    )
    this.held = this.count()
  }

  /** Ends a subscription and what it had waiting: false when there was none. */
  remove(id: string): boolean {
    const gone = this.sql.exec('delete from bx_subscriptions where id = ?', id).rowsWritten > 0
    this.sql.exec('delete from bx_deliveries where subscription = ?', id)
    this.held = this.count()
    return gone
  }

  /** Drops the subscriptions whose clients stopped renewing them, and what they had waiting. */
  private prune(now: number) {
    if (this.sql.exec('delete from bx_subscriptions where refresh_before <= ?', now).rowsWritten === 0) return
    this.sql.exec('delete from bx_deliveries where subscription not in (select id from bx_subscriptions)')
    this.held = this.count()
  }

  /** The channel a task is in now, by the path its root was posted under: a claim names none. */
  private taskChannel(id: number): string | null {
    const root = this.lookups.root(id)
    return root?.type === 'message.posted' ? pathNow(this.lookups.channels(), (root as BoardEvent<'message.posted'>).payload.channel, root.index) : null
  }

  /** A delivery as it's sent now: a claim's says where its task is by then, which a rename may have moved while it waited. */
  current(due: Due): Due {
    const id = due.body.name === CLAIMED ? indexOf(String(due.body.data.message_id)) : null
    const channel = id === null ? null : this.taskChannel(id)
    if (channel === null || channel === due.channel) return due
    return { ...due, channel, body: { ...due.body, data: { ...due.body.data, channel_id: channel, channel_name: channel } } }
  }

  /** A log event as subscriptions match it: null for one that's no event of theirs. */
  private subject(event: BoardEvent): Subject | null {
    if (event.type === 'message.posted') {
      const post = event as BoardEvent<'message.posted'>
      return { event: POSTED, channel: post.payload.channel, re: post.payload.re, index: post.index, body: () => pointer(post) }
    }
    if (event.type !== 'task.claimed') return null
    const claim = event as BoardEvent<'task.claimed'>
    const channel = this.taskChannel(claim.payload.id)
    if (channel === null) return null
    return { event: CLAIMED, channel, re: null, index: claim.payload.id, body: () => claimPointer(claim, channel, this.lookups.actors()) }
  }

  /** Queues, for each live subscription `only` names (all when it names none), the posts and claims among `events` it wants. */
  queue(events: readonly BoardEvent[], now: number, only?: string): number {
    const rows = only
      ? this.sql.exec<Row>('select id, filter from bx_subscriptions where id = ?', only).toArray()
      : this.sql.exec<Row>('select id, filter from bx_subscriptions where refresh_before > ?', now).toArray()
    const filters = rows.map((row) => ({ id: row.id, filter: JSON.parse(row.filter) as Stored }))
    const claims = filters.some(({ filter }) => filter.event === CLAIMED)
    let queued = 0
    for (const event of events) {
      // A claim costs a read of its root, so only for a board where someone asked.
      if (event.type === 'task.claimed' && !claims) continue
      const subject = this.subject(event)
      if (!subject) continue
      let body: string | undefined
      for (const { id, filter } of filters) {
        if (!wants(filter, subject)) continue
        body ??= JSON.stringify(subject.body())
        queued += this.sql.exec('insert or ignore into bx_deliveries (id, subscription, idx, channel, body, next_at) values (?, ?, ?, ?, ?, ?)', webhookId(), id, event.index, subject.channel, body, now).rowsWritten
      }
    }
    return queued
  }

  /** Matches what the log has past the stored position: how many deliveries it queued. With none held, it costs nothing. */
  follow(history: (gte: number, lte: number) => BoardEvent[], head: () => number, now: number): number {
    if (this.held === 0) return 0
    this.prune(now)
    let queued = 0
    const last = head()
    for (let from = this.position(); from < last; ) {
      const events = history(from + 1, Math.min(last, from + 200))
      if (events.length === 0) break
      queued += this.queue(events, now)
      from = events.at(-1)!.index
      this.moveTo(from)
    }
    return queued
  }

  /**
   * The cursor a client may keep for subscription `id`: every event of its at or before it was delivered
   * or given up on. It stops short of what is still waiting, so keeping it never skips one.
   */
  watermark(id: string): string {
    const [row] = this.sql.exec<{ idx: number | null }>('select min(idx) as idx from bx_deliveries where subscription = ?', id).toArray()
    return ref(row?.idx !== null && row?.idx !== undefined ? Number(row.idx) - 1 : this.position())
  }

  /**
   * The deliveries due by `now`, oldest post first, with their live subscriptions. Each is held
   * for a minute while it's sent, so a second pass doesn't send it too; one whose sender dies
   * comes back then.
   */
  due(now: number, limit: number): Due[] {
    this.prune(now)
    const due = this.sql
      .exec<Row & { delivery: string; idx: number; channel: string; body: string }>(
        `select d.id as delivery, d.idx, d.channel, d.body, s.* from bx_deliveries d join bx_subscriptions s on s.id = d.subscription
         where d.next_at <= ? order by d.idx, d.id limit ?`,
        now,
        limit,
      )
      .toArray()
      .map((row) => ({ id: row.delivery, subscription: subscription(row, now), idx: Number(row.idx), channel: row.channel, body: JSON.parse(row.body) as Due['body'] }))
    if (due.length > 0) this.sql.exec(`update bx_deliveries set next_at = ? where id in (${due.map(() => '?').join(',')})`, now + SENDING_MS, ...due.map((one) => one.id))
    return due
  }

  /** Gives back deliveries held for sending that weren't sent: the next pass may send them. */
  release(ids: readonly string[], now: number) {
    if (ids.length > 0) this.sql.exec(`update bx_deliveries set next_at = ? where id in (${ids.map(() => '?').join(',')})`, now, ...ids)
  }

  /** When the next delivery is due, or null when none waits. */
  nextDue(): number | null {
    const [row] = this.sql.exec<{ at: number | null }>('select min(next_at) as at from bx_deliveries').toArray()
    return row?.at === null || row?.at === undefined ? null : Number(row.at)
  }

  /** Drops a delivery its subscriber may no longer have. */
  drop(id: string) {
    this.sql.exec('delete from bx_deliveries where id = ?', id)
  }

  /**
   * How a delivery went: done, given up on (the endpoint refused it for good, or it ran out of
   * tries), or tried again after 30 s, doubling. Answers whether it was given up on.
   */
  settle(due: Due, outcome: Outcome, now: number): boolean {
    if (outcome.ok) {
      this.drop(due.id)
      this.sql.exec('update bx_subscriptions set last_delivery_at = ?, last_error = null, failed_since = null where id = ?', now, due.subscription.id)
      return false
    }
    this.sql.exec('update bx_subscriptions set last_error = ?, failed_since = coalesce(failed_since, ?) where id = ?', outcome.error, now, due.subscription.id)
    const [row] = this.sql.exec<{ attempts: number }>('update bx_deliveries set attempts = attempts + 1 where id = ? returning attempts', due.id).toArray()
    const attempts = Number(row?.attempts ?? TRIES)
    if (!outcome.retry || attempts >= TRIES) {
      this.drop(due.id)
      return true
    }
    this.sql.exec('update bx_deliveries set next_at = ? where id = ?', now + 30_000 * 2 ** (attempts - 1), due.id)
    return false
  }
}

/** A delivery's `webhook-id`: random, never derived from the event, which every subscription it matches shares. */
export const webhookId = (kind?: string) => `msg_${kind ? `${kind}_` : ''}${randomHex(16)}`
