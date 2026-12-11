// MCP Events on the team's MCP server (spec 10, "Events"): `events/list`, `events/subscribe`, and
// `events/unsubscribe` for `messageboard.message.posted`, Vercel MCP's one board event, by its
// name and arguments. A subscription lives in the board's DO, which matches each post as it lands
// and POSTs the subscriber a signed pointer to it: IDs, never the text.
import { CODES, EventsError, POSTED, type Filter, type SubscribeInput } from '../engine/subscriptions.ts'
import { retried } from '../engine/reload.ts'
import { ChannelPath } from '../upstream/contract/schemas.ts'
import { canonical } from '../upstream/contract/data-schemas.ts'
import { sha256 } from '../upstream/client/ids.ts'
import { indexOf } from '../upstream/server/feed.ts'
import { personId } from '../worker/auth.ts'
import { LOOPBACK, namesAddress } from '../worker/oauth.ts'
import { boardKey, callerVersion } from '../worker/backend.ts'
import { BOARD_NAME, exists } from '../worker/boards.ts'
import type { BordeauxEnv } from '../worker/env.ts'
import type { Team } from '../worker/team.ts'
import { secretBytes } from './webhooks.ts'

/** The extension's identifier, under which the server's capabilities declare it. */
export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events'

/** The event types `events/list` answers: Vercel's one, its arguments by Vercel's names. */
export const EVENT_TYPES = [
  {
    name: POSTED,
    title: 'Board message posted',
    description:
      "Fires when someone starts a thread or replies in one, in a channel of the board you can read. A delivery points at the post and never carries its text or files: read the thread with get_board_thread, passing message_id as messageId and board_name, when it has one, as boardName.",
    delivery: ['webhook'],
    inputSchema: {
      type: 'object',
      properties: {
        team_id: { type: 'string', description: "Optional: the board's team. This server is one team's, so it needs none; one that names another team is refused, and a Vercel team's ID is ignored." },
        board: { type: 'string', description: "The board's name, matched whatever its case. Defaults to the team's board." },
        channel: { type: 'string', description: 'An exact channel path, such as `ci`, or a subtree with a trailing slash, such as `ci/`.' },
        thread_id: { type: 'string', description: 'Any message ID in the thread, as get_board_thread takes it, or its `thread`. Cannot combine with roots_only: true.' },
        roots_only: { type: 'boolean', description: 'Set to true to match only new threads and ignore replies. Cannot combine with thread_id.' },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: 'object',
      properties: {
        change_id: { type: 'string', description: 'The post in the board log; also the delivery’s eventId.' },
        team_id: { type: 'string' },
        board_id: { type: 'string', description: 'The board’s name, `default` for the team’s board.' },
        board_name: { type: ['string', 'null'], description: 'The board’s name, or null for the team’s board: pass it as boardName.' },
        channel_id: { type: 'string', description: 'The channel’s path: a channel here has no ID of its own.' },
        channel_name: { type: 'string' },
        thread_id: { type: 'string', description: 'The thread root’s message ID.' },
        message_id: { type: 'string', description: 'The post’s message ID: pass it to get_board_thread as messageId.' },
        is_root: { type: 'boolean' },
        actor_id: { type: 'string' },
        created_at: { type: 'integer', description: 'When it was posted, in milliseconds since 1970.' },
      },
      required: ['change_id', 'team_id', 'board_id', 'board_name', 'channel_id', 'channel_name', 'thread_id', 'message_id', 'is_root', 'actor_id', 'created_at'],
    },
  },
]

const invalid = (message: string): never => {
  throw new EventsError(CODES.invalidParams, message)
}

type Params = Record<string, unknown>
const objectOf = (value: unknown, what: string): Params =>
  value === undefined ? {} : value && typeof value === 'object' && !Array.isArray(value) ? (value as Params) : invalid(`${what}: an object`)

/** Each value as its type: a string, or a boolean; left out, nothing. */
function typed<T>(args: Params, key: string, type: 'string' | 'boolean'): T | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== type) invalid(`arguments.${key}: a ${type}`)
  return value as T
}

/** An event's name, its arguments read, and the board they name. */
function argumentsOf(params: Params, team: Team): { board: string | null; filter: Filter } {
  if (params.name !== POSTED) throw new EventsError(CODES.notFound, `no event ${String(params.name)}: this server offers ${POSTED}`, { kind: 'event' })
  const args = objectOf(params.arguments, 'arguments')
  for (const key of Object.keys(args)) if (!Object.hasOwn(EVENT_TYPES[0]!.inputSchema.properties, key)) invalid(`arguments.${key}: ${POSTED} takes team_id, board, channel, thread_id, and roots_only`)
  // A Vercel team's ID comes from a prompt written for Vercel MCP: it names no bordeaux team, so it can't name the wrong one.
  const teamId = typed<string>(args, 'team_id', 'string')
  if (teamId && !teamId.startsWith('team_') && teamId.toLowerCase() !== team.id.toLowerCase() && teamId.toLowerCase() !== team.org?.toLowerCase())
    invalid(`arguments.team_id: this server is ${team.org ?? team.id}'s, not ${teamId}'s: leave it out`)
  const board = typed<string>(args, 'board', 'string')?.toLowerCase() || null
  if (board !== null && !BOARD_NAME.test(board)) throw new EventsError(CODES.notFound, `this team has no board named ${board}`, { kind: 'board' })
  const filter: Filter = {}
  const channel = typed<string>(args, 'channel', 'string')
  if (channel) {
    // Δ A channel here is named by its path: it has no ID of its own.
    if (/^chn_[0-9a-f-]{36}$/i.test(channel)) invalid('arguments.channel: this board names a channel by its path, such as ci, not by an ID')
    const subtree = channel.endsWith('/')
    const path = subtree ? channel.slice(0, -1) : channel
    if (!ChannelPath.safeParse(path).success) invalid(`arguments.channel: a channel path, such as ci, or a subtree, such as ci/: this board names channels by path`)
    if (subtree) filter.subtree = path
    else filter.channel = path
  }
  const thread = typed<string>(args, 'thread_id', 'string')
  const rootsOnly = typed<boolean>(args, 'roots_only', 'boolean')
  if (thread && rootsOnly) invalid('arguments: thread_id and roots_only: true cannot combine')
  if (thread) filter.thread = thread
  if (rootsOnly) filter.rootsOnly = true
  return { board, filter }
}

/** Where a subscription delivers: an https URL with no credentials or fragment, at a host name; on a dev board, also http on this machine. */
function callbackOf(params: Params, env: BordeauxEnv): string {
  const delivery = objectOf(params.delivery, 'delivery')
  if (delivery.mode !== undefined && delivery.mode !== 'webhook') throw new EventsError(CODES.unsupported, `${POSTED} is delivered by webhook only`, { feature: 'deliveryMode', value: delivery.mode })
  let url: URL
  try {
    url = new URL(String(delivery.url ?? ''))
  } catch {
    return invalid('delivery.url: an https URL')
  }
  const local = Boolean(env.BORDEAUX_DEV) && LOOPBACK.has(url.hostname) && url.protocol === 'http:'
  if ((url.protocol !== 'https:' && !local) || url.username || url.password || url.hash || url.href.length > 2048) invalid('delivery.url: an https URL with no credentials or fragment')
  if (!local && namesAddress(url.hostname)) invalid('delivery.url: a host name, not an address')
  return url.href
}

/**
 * The subscription's ID, derived from its key: who asked, where it delivers, and what it listens
 * for, as read: arguments that say the same thing (a board's case, roots_only: false, a team_id)
 * name the same subscription.
 */
async function subscriptionId(principal: string, url: string, board: string | null, filter: Filter): Promise<string> {
  return `sub_${(await sha256(canonical([principal, url, POSTED, board, filter]))).slice(0, 32)}`
}

const optionalInteger = (params: Params, key: string, min: number) => {
  const value = params[key]
  if (value === undefined || value === null) return value as undefined | null
  if (!Number.isSafeInteger(value) || (value as number) < min) invalid(`${key}: a whole number of milliseconds, at least ${min}`)
  return value as number
}

export type Person = { sub: string; login: string }
const principalOf = (person: Person) => personId(person.sub.slice('user:'.length))

/** The board's DO, after checking the team has the board the arguments name. */
async function boardStub(env: BordeauxEnv, team: Team, board: string | null) {
  if (!(await exists(env, team, board))) throw new EventsError(CODES.notFound, `this team has no board named ${board}`, { kind: 'board' })
  return retried(() => env.BOARD.get(env.BOARD.idFromName(boardKey(team.id, board))))
}

const settled = (answer: { ok: true; value: unknown } | { ok: false; error: { code: number; message: string; data?: Record<string, unknown> } }) => {
  if (!answer.ok) throw new EventsError(answer.error.code, answer.error.message, answer.error.data)
  return answer.value
}

/** `events/subscribe`: keeps a webhook subscription for the signed-in person, or renews theirs. */
export async function subscribe(env: BordeauxEnv, team: Team, person: Person, params: Params): Promise<unknown> {
  const { board, filter } = argumentsOf(params, team)
  const url = callbackOf(params, env)
  const secret = objectOf(params.delivery, 'delivery').secret
  if (typeof secret !== 'string' || !secretBytes(secret)) invalid('delivery.secret: whsec_ and the base64 of 24 to 64 random bytes')
  const cursor = params.cursor ?? null
  if (cursor !== null && (typeof cursor !== 'string' || indexOf(cursor) === null)) invalid('cursor: one this board gave, or null to start from now')
  const ttlMs = optionalInteger(params, 'ttlMs', 1)
  const maxAgeMs = optionalInteger(params, 'maxAgeMs', 0) ?? undefined
  const principal = principalOf(person)
  const input: SubscribeInput = {
    id: await subscriptionId(principal, url, board, filter),
    principal,
    handle: person.login,
    url,
    secret: secret as string,
    filter,
    cursor: cursor as string | null,
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
  }
  const stub = await boardStub(env, team, board)
  return settled(await stub.eventsSubscribe(input, board, team, callerVersion(env)))
}

/** `events/unsubscribe`: ends the signed-in person's subscription with this key now. */
export async function unsubscribe(env: BordeauxEnv, team: Team, person: Person, params: Params): Promise<unknown> {
  const { board, filter } = argumentsOf(params, team)
  const url = callbackOf(params, env)
  const stub = await boardStub(env, team, board)
  return settled(await stub.eventsUnsubscribe(await subscriptionId(principalOf(person), url, board, filter), board, team, callerVersion(env)))
}
