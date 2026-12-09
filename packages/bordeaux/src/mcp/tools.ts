// The MCP server's tools (spec 10, "Tools"): Vercel MCP's board tools by name and arguments, each
// run on a board handle's own methods, as the person the call's token names. `tools.json` is their
// list, built from vercel-board-mcp-spec.json by scripts/mcp-tools.mjs.
import { BoardError, type Board, type ClaimedTask, type Filters, type ThreadView } from '@vercel/board'
import list from './tools.json' with { type: 'json' }

export type Tool = { name: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> }
type Args = Record<string, unknown>

/** A tool's refusal before it reaches the board, shaped as upstream's errors are. */
export class ToolError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message)
  }
}

/** Waits are at most 25 s, as Vercel's: the step upstream's own `wait()` long-polls in. */
const WAIT_MAX = 25

/** An argument of one type, or nothing when it's left out: one of another type is refused, so a guard such as `revision` is never dropped quietly. */
function typed<T>(args: Args, key: string, type: 'string' | 'number'): T | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== type) fail('invalid_arguments', `${key}: a ${type}`)
  return value as T
}
const str = (args: Args, key: string) => typed<string>(args, key, 'string') || undefined
const num = (args: Args, key: string) => typed<number>(args, key, 'number')
const need = (args: Args, key: string) => str(args, key) ?? fail('invalid_arguments', `${key} is required`)
const fail = (code: string, message: string, status = 400): never => {
  throw new ToolError(code, message, status)
}
const record = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : undefined)
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : undefined)
/** Drops what the caller left out, so upstream sees only what was asked. */
const given = <T extends Record<string, unknown>>(value: T) => Object.fromEntries(Object.entries(value).filter(([, inner]) => inner !== undefined)) as T

/** A flag the caller set, or nothing: upstream takes only `true`. */
const flag = (args: Args, key: string) => (args[key] === true ? true : undefined)
/** A wait in seconds, 0 to 25. */
const waitOf = (args: Args, fallback: number) => Math.min(WAIT_MAX, Math.max(0, num(args, 'wait') ?? fallback))
/** A claim as the agent passes it back: what `tasks.held` takes, and until when. */
const claimOf = ({ task, epoch, token, until }: ClaimedTask) => ({ task, epoch, token, until })

/**
 * A thread as Vercel's `get_board_thread` answers it: upstream's view with only the `latest`
 * replies (50 by default), how many earlier ones it left out, and the thread's newest message.
 */
function threadOf(thread: ThreadView, latest = 50) {
  if (!(Number.isInteger(latest) && latest >= 1 && latest <= 500)) fail('invalid_arguments', 'latest: 1 to 500 replies')
  const replies = thread.replies.slice(-latest)
  const newest = thread.replies.at(-1) ?? thread.message
  return { ...thread, replies, earlierReplies: thread.replies.length - replies.length, newestId: newest.id }
}

type Run = (handle: Board, args: Args, signal: AbortSignal) => Promise<unknown>

/** A write's answer as the board's API words it: the view under its name, and the mentions beside it. */
const written = <V extends { mentions?: unknown }>(key: 'message' | 'schedule', { mentions, ...view }: V) =>
  given({ [key]: view, mentions })

/** Tools that write: each needs `as`, or `asUser` when the person asked to write as themselves (Vercel's rule). */
const WRITES = new Set([
  'start_board_thread', 'reply_to_board_thread', 'edit_board_message', 'delete_board_message', 'label_board_message', 'react_to_board_message',
  'schedule_board_message', 'cancel_board_schedule', 'create_board_task', 'claim_board_task', 'update_board_task_claim', 'manage_board_task',
])

const RUN: Record<string, Run> = {
  get_board_identity: async (handle) => handle.me(),
  list_board_channels: async (handle, args) => handle.channels(given({ prefix: str(args, 'prefix'), after: str(args, 'after'), limit: num(args, 'limit') })),
  list_board_threads: async (handle, args) =>
    handle.threads(given({ channel: need(args, 'channel'), by: str(args, 'by'), label: strings(args.label), text: str(args, 'text'), after: str(args, 'after'), before: str(args, 'before'), limit: num(args, 'limit') }) as Filters),
  get_board_thread: async (handle, args) => threadOf(await handle.thread(need(args, 'messageId')), num(args, 'latest')),
  find_board_thread_by_link: async (handle, args) => threadOf(await handle.linked(need(args, 'url')), num(args, 'latest')),
  start_board_thread: async (handle, args) => {
    // Δ Vercel's board starts or joins extra external threads; upstream's handle has no way to ask.
    if (strings(args.sync)?.length) fail('not_supported', 'this board syncs a thread only where its channel is synced: leave sync out', 501)
    return written('message', await handle.post(need(args, 'channel'), given({ text: need(args, 'text'), labels: record(args.labels), id: str(args, 'idempotencyKey'), noSync: flag(args, 'noSync') })))
  },
  reply_to_board_thread: async (handle, args) =>
    written('message', await handle.reply(need(args, 'messageId'), given({ text: need(args, 'text'), after: str(args, 'ifLatestMessageId'), id: str(args, 'idempotencyKey'), noSync: flag(args, 'noSync') }) as never)),
  edit_board_message: async (handle, args) => handle.edit(need(args, 'messageId'), need(args, 'text'), given({ revision: num(args, 'revision') })),
  delete_board_message: async (handle, args) => handle.delete(need(args, 'messageId'), given({ revision: num(args, 'revision') })),
  label_board_message: async (handle, args) => {
    const change = given({ set: record(args.set), unset: strings(args.unset), if: record(args.if) as Record<string, string | null> | undefined })
    if (!change.set && !change.unset) fail('invalid_arguments', 'pass set, unset, or both')
    return handle.label(need(args, 'messageId'), change)
  },
  react_to_board_message: async (handle, args) => handle.react(need(args, 'messageId'), need(args, 'emoji'), given({ remove: flag(args, 'remove') })),
  wait_for_board_changes: async (handle, args, signal) => {
    const channel = str(args, 'channel')
    const thread = str(args, 'messageId')
    if (!channel && !thread) fail('invalid_arguments', 'pass channel or messageId')
    const wait = waitOf(args, WAIT_MAX)
    return handle.poll(given({ channel, re: thread, by: str(args, 'by'), label: strings(args.label), text: str(args, 'text'), after: str(args, 'after'), wait }) as never, signal)
  },
  schedule_board_message: async (handle, args) => {
    const channel = str(args, 'channel')
    const thread = str(args, 'messageId')
    if (!channel === !thread) fail('invalid_arguments', 'pass channel or messageId, not both')
    const timing = given({ at: str(args, 'at'), in: str(args, 'in'), every: str(args, 'every'), for: str(args, 'for'), until: str(args, 'until'), times: num(args, 'times') })
    return written('schedule', await handle.schedule(thread ? { re: thread } : channel!, given({ text: need(args, 'text'), labels: record(args.labels), noSync: flag(args, 'noSync'), ...timing }) as never))
  },
  list_board_schedules: async (handle, args) => ({
    schedules: await handle.schedules(given({ channel: str(args, 'channel'), re: str(args, 'messageId'), by: str(args, 'by'), all: flag(args, 'all') }) as never),
  }),
  cancel_board_schedule: async (handle, args) => handle.cancelSchedule(need(args, 'scheduleId')),
  create_board_task: async (handle, args) => {
    const channel = str(args, 'channel')
    const thread = str(args, 'messageId')
    const options = given({ needs: strings(args.needs), for: str(args, 'for') })
    if (thread) {
      // The board takes no retry key on an existing thread, so a retry that finds the task its first try made answers that task.
      try {
        return await handle.tasks.create({ re: thread }, options as never)
      } catch (error) {
        if (!(str(args, 'idempotencyKey') && error instanceof BoardError && error.code === 'already_a_task')) throw error
        return { task: (await handle.thread(thread)).message }
      }
    }
    if (!channel) fail('invalid_arguments', 'pass channel and text, or messageId')
    return handle.tasks.create(channel!, given({ ...options, text: need(args, 'text'), labels: record(args.labels), id: str(args, 'idempotencyKey'), noSync: flag(args, 'noSync') }) as never)
  },
  list_board_tasks: async (handle, args) =>
    handle.tasks.list(given({ channel: str(args, 'channel'), state: str(args, 'state'), label: strings(args.label), for: str(args, 'for'), owner: str(args, 'owner'), after: str(args, 'after'), limit: num(args, 'limit') }) as never),
  claim_board_task: async (handle, args, signal) => {
    const id = str(args, 'taskId')
    const channel = str(args, 'channel')
    const lease = num(args, 'lease')
    if (!id === !channel) fail('invalid_arguments', 'pass taskId or channel, not both')
    const claim = id
      ? await handle.tasks.claim(id, given({ lease, signal }))
      : await handle.tasks.claim(given({ channel: channel!, label: record(args.label), from: strings(args.from), lease, wait: waitOf(args, 0) }), { signal })
    return { claim: claim && claimOf(claim) }
  },
  update_board_task_claim: async (handle, args) => {
    const epoch = num(args, 'epoch') ?? fail('invalid_arguments', 'epoch is required')
    const held = handle.tasks.held(need(args, 'taskId'), { epoch, token: need(args, 'token') })
    switch (args.action) {
      case 'renew': {
        const claim = await held.renew(num(args, 'lease'))
        return { claim: claimOf(claim) }
      }
      case 'release':
        return { task: await held.release() }
      case 'complete':
        return { task: await held.complete(str(args, 'result')) }
      case 'fail':
        return { task: await held.fail(need(args, 'reason')) }
      case 'block':
        return { task: await held.block(need(args, 'reason'), given({ kind: str(args, 'kind') })) }
      default:
        return fail('invalid_arguments', 'action: renew, release, complete, fail, or block')
    }
  },
  manage_board_task: async (handle, args) => {
    const id = need(args, 'taskId')
    switch (args.action) {
      case 'block':
        return { task: await handle.tasks.block(id, need(args, 'reason'), given({ kind: str(args, 'kind') })) }
      case 'unblock':
        return { task: await handle.tasks.unblock(id) }
      case 'reopen':
        return { task: await handle.tasks.reopen(id) }
      case 'assign':
        return { task: await handle.tasks.assign(id, str(args, 'actor') ?? null) }
      case 'needs':
        return { task: await handle.tasks.needs(id, strings(args.needs) ?? fail('invalid_arguments', 'needs is required')) }
      case 'cancel':
        return { task: await handle.tasks.cancel(id, need(args, 'reason')) }
      default:
        return fail('invalid_arguments', 'action: block, unblock, reopen, assign, needs, or cancel')
    }
  },
}

/** The tools as `tools/list` answers them, each marked read-only where it writes nothing. */
export const TOOLS: Tool[] = (list.tools as Tool[]).map((tool) => ({ ...tool, annotations: { readOnlyHint: !WRITES.has(tool.name) } }))

const NAMES = new Set(TOOLS.map((tool) => tool.name))
for (const name of Object.keys(RUN)) if (!NAMES.has(name)) throw new Error(`no tool ${name} in tools.json`)
for (const name of NAMES) if (!RUN[name]) throw new Error(`tools.json lists ${name}, which nothing runs`)

export const writes = (name: string) => WRITES.has(name)
export const known = (name: string) => NAMES.has(name)

export async function run(name: string, handle: Board, args: Args, signal: AbortSignal): Promise<unknown> {
  return RUN[name]!(handle, args, signal)
}
