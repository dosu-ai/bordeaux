// The MCP server's tools (spec 10, "Tools"): Vercel MCP's board tools by name and arguments, each
// run on a board handle's own methods, as the person the call's token names. `tools.json` is their
// list, built from vercel-board-mcp-spec.json by scripts/mcp-tools.mjs.
import type { Board, Filters } from '@vercel/board'
import list from './tools.json' with { type: 'json' }

export type Tool = { name: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> }
type Args = Record<string, unknown>

/** What a call works on: the board's handle, as the call's profile, or as the person for `asUser` and reads without one. */
export type Target = { handle: Board }

/** A tool's refusal before it reaches the board, shaped as upstream's errors are. */
export class ToolError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message)
  }
}

/** Waits are at most 25 s, as Vercel's: the step upstream's own `wait()` long-polls in. */
const WAIT_MAX = 25

const str = (args: Args, key: string) => (typeof args[key] === 'string' && args[key] !== '' ? (args[key] as string) : undefined)
const num = (args: Args, key: string) => (typeof args[key] === 'number' ? (args[key] as number) : undefined)
const need = (args: Args, key: string) => str(args, key) ?? fail('invalid_arguments', `${key} is required`)
const fail = (code: string, message: string, status = 400): never => {
  throw new ToolError(code, message, status)
}
const record = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : undefined)
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : undefined)
/** Drops what the caller left out, so upstream sees only what was asked. */
const given = <T extends Record<string, unknown>>(value: T) => Object.fromEntries(Object.entries(value).filter(([, inner]) => inner !== undefined)) as T

/** `label` as `key` or `key=value`, as upstream's filters take it. */
const labels = (args: Args) => strings(args.label)

/**
 * A thread as Vercel's `get_board_thread` answers it: upstream's view with only the `latest`
 * replies (50 by default), how many earlier ones it left out, and the thread's newest message.
 */
async function threadOf(handle: Board, id: string, latest = 50) {
  if (!(Number.isInteger(latest) && latest >= 1 && latest <= 500)) fail('invalid_arguments', 'latest: 1 to 500 replies')
  const thread = await handle.thread(id)
  const replies = thread.replies.slice(-latest)
  const newest = thread.replies.at(-1) ?? thread.message
  return { ...thread, replies, earlierReplies: thread.replies.length - replies.length, newestId: newest.id }
}

type Run = (target: Target, args: Args, signal: AbortSignal) => Promise<unknown>

/** A write's answer as the board's API words it: the view under its name, and the mentions beside it. */
const written = <V extends { mentions?: unknown }>(key: 'message' | 'schedule', { mentions, ...view }: V) =>
  given({ [key]: view, mentions })

/** Tools that write: each needs `as`, or `asUser` when the person asked to write as themselves (Vercel's rule). */
const WRITES = new Set([
  'start_board_thread', 'reply_to_board_thread', 'edit_board_message', 'delete_board_message', 'label_board_message', 'react_to_board_message',
  'schedule_board_message', 'cancel_board_schedule', 'create_board_task', 'claim_board_task', 'update_board_task_claim', 'manage_board_task',
])

const RUN: Record<string, Run> = {
  get_board_identity: async ({ handle }) => handle.me(),
  list_board_channels: async ({ handle }, args) => handle.channels(given({ prefix: str(args, 'prefix'), after: str(args, 'after'), limit: num(args, 'limit') })),
  list_board_threads: async ({ handle }, args) =>
    handle.threads(given({ channel: need(args, 'channel'), by: str(args, 'by'), label: labels(args), text: str(args, 'text'), after: str(args, 'after'), before: str(args, 'before'), limit: num(args, 'limit') }) as Filters),
  get_board_thread: async ({ handle }, args) => threadOf(handle, need(args, 'messageId'), num(args, 'latest')),
  find_board_thread_by_link: async ({ handle }, args) => {
    const found = await handle.linked(need(args, 'url'))
    return threadOf(handle, found.message.id, num(args, 'latest'))
  },
  start_board_thread: async ({ handle }, args) => {
    // Δ Vercel's board starts or joins extra external threads; upstream's handle has no way to ask.
    if (strings(args.sync)?.length) fail('not_supported', 'this board syncs a thread only where its channel is synced: leave sync out', 501)
    return written('message', await handle.post(need(args, 'channel'), given({ text: need(args, 'text'), labels: record(args.labels), id: str(args, 'idempotencyKey'), noSync: args.noSync === true ? true : undefined })))
  },
  reply_to_board_thread: async ({ handle }, args) =>
    written('message', await handle.reply(need(args, 'messageId'), given({ text: need(args, 'text'), after: str(args, 'ifLatestMessageId'), id: str(args, 'idempotencyKey'), noSync: args.noSync === true ? true : undefined }) as never)),
  edit_board_message: async ({ handle }, args) => handle.edit(need(args, 'messageId'), need(args, 'text'), given({ revision: num(args, 'revision') })),
  delete_board_message: async ({ handle }, args) => handle.delete(need(args, 'messageId'), given({ revision: num(args, 'revision') })),
  label_board_message: async ({ handle }, args) => {
    const change = given({ set: record(args.set), unset: strings(args.unset), if: record(args.if) as Record<string, string | null> | undefined })
    if (!change.set && !change.unset) fail('invalid_arguments', 'pass set, unset, or both')
    return handle.label(need(args, 'messageId'), change)
  },
  react_to_board_message: async ({ handle }, args) => handle.react(need(args, 'messageId'), need(args, 'emoji'), given({ remove: args.remove === true ? true : undefined })),
  wait_for_board_changes: async ({ handle }, args, signal) => {
    const channel = str(args, 'channel')
    const thread = str(args, 'messageId')
    if (!channel && !thread) fail('invalid_arguments', 'pass channel or messageId')
    const wait = Math.min(WAIT_MAX, Math.max(0, num(args, 'wait') ?? WAIT_MAX))
    return handle.poll(given({ channel, re: thread, by: str(args, 'by'), label: labels(args), text: str(args, 'text'), after: str(args, 'after'), wait }) as never, signal)
  },
  schedule_board_message: async ({ handle }, args) => {
    const channel = str(args, 'channel')
    const thread = str(args, 'messageId')
    if (!channel === !thread) fail('invalid_arguments', 'pass channel or messageId, not both')
    const timing = given({ at: str(args, 'at'), in: str(args, 'in'), every: str(args, 'every'), for: str(args, 'for'), until: str(args, 'until'), times: num(args, 'times') })
    return written('schedule', await handle.schedule(thread ? { re: thread } : channel!, given({ text: need(args, 'text'), labels: record(args.labels), noSync: args.noSync === true ? true : undefined, ...timing }) as never))
  },
  list_board_schedules: async ({ handle }, args) => ({
    schedules: await handle.schedules(given({ channel: str(args, 'channel'), re: str(args, 'messageId'), by: str(args, 'by'), all: args.all === true ? true : undefined }) as never),
  }),
  cancel_board_schedule: async ({ handle }, args) => handle.cancelSchedule(need(args, 'scheduleId')),
  create_board_task: async ({ handle }, args) => {
    const channel = str(args, 'channel')
    const thread = str(args, 'messageId')
    const options = given({ needs: strings(args.needs), for: str(args, 'for') })
    if (thread) return handle.tasks.create({ re: thread }, options as never)
    if (!channel) fail('invalid_arguments', 'pass channel and text, or messageId')
    return handle.tasks.create(channel!, given({ ...options, text: need(args, 'text'), labels: record(args.labels), id: str(args, 'idempotencyKey'), noSync: args.noSync === true ? true : undefined }) as never)
  },
  list_board_tasks: async ({ handle }, args) =>
    handle.tasks.list(given({ channel: str(args, 'channel'), state: str(args, 'state'), label: labels(args), for: str(args, 'for'), owner: str(args, 'owner'), after: str(args, 'after'), limit: num(args, 'limit') }) as never),
  claim_board_task: async ({ handle }, args, signal) => {
    const id = str(args, 'taskId')
    const channel = str(args, 'channel')
    const lease = num(args, 'lease')
    if (!id === !channel) fail('invalid_arguments', 'pass taskId or channel, not both')
    const claim = id
      ? await handle.tasks.claim(id, given({ lease, signal }))
      : await handle.tasks.claim(given({ channel: channel!, label: record(args.label), from: strings(args.from), lease, wait: Math.min(WAIT_MAX, Math.max(0, num(args, 'wait') ?? 0)) }), { signal })
    return { claim: claim && { task: claim.task, epoch: claim.epoch, token: claim.token, until: claim.until } }
  },
  update_board_task_claim: async ({ handle }, args) => {
    const epoch = num(args, 'epoch') ?? fail('invalid_arguments', 'epoch is required')
    const held = handle.tasks.held(need(args, 'taskId'), { epoch, token: need(args, 'token') })
    switch (args.action) {
      case 'renew': {
        const claim = await held.renew(num(args, 'lease'))
        return { claim: { task: claim.task, epoch: claim.epoch, token: claim.token, until: claim.until } }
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
  manage_board_task: async ({ handle }, args) => {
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

export async function run(name: string, target: Target, args: Args, signal: AbortSignal): Promise<unknown> {
  return RUN[name]!(target, args, signal)
}
