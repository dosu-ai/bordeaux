import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { directory, personId } from '../src/worker/auth.ts'
import { boardKey } from '../src/worker/backend.ts'
import { envTeam } from '../src/worker/team.ts'
import { api, BASE, tokenFor } from './helpers.ts'

const MCP = `${BASE}/mcp`
const EVENT = 'messageboard.message.posted'
const CLAIMED = 'messageboard.task.claimed'

/** An MCP client's request: one JSON-RPC message. */
async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const response = await SELF.fetch(MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return (await response.json()) as { result?: any; error?: { code: number; message: string; data?: any } }
}

/** A Standard Webhooks secret: whsec_ and 32 random bytes. */
const newSecret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`

type Received = { headers: Record<string, string>; body: string }
/** What the receiver at hooks.test got at `path` (test/hooks.ts). */
const received = async (path: string): Promise<Received[]> => (await fetch(`https://hooks.test/__log${path}`)).json()

/** Whether one of a delivery's signatures is `secret`'s, as a Standard Webhooks receiver checks it. */
async function signedWith(delivery: Received, secret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(secret.slice('whsec_'.length)), (c) => c.charCodeAt(0)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signed = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${delivery.headers['webhook-id']}.${delivery.headers['webhook-timestamp']}.${delivery.body}`)))
  const expected = `v1,${btoa(String.fromCharCode(...signed))}`
  return delivery.headers['webhook-signature']!.split(' ').includes(expected)
}

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const boardStub = (board: string | null) => env.BOARD.get(env.BOARD.idFromName(boardKey(envTeam(env).id, board)))

/** Runs the board's alarm, which sends what's due, until `done` holds. */
async function until<T>(done: () => Promise<T | false | undefined>, board: string | null = null): Promise<T> {
  for (const deadline = Date.now() + 5000; Date.now() < deadline; await later(100)) {
    await runDurableObjectAlarm(boardStub(board))
    const found = await done()
    if (found) return found
  }
  throw new Error('timed out')
}

/** Runs the board's alarm and lets what it sends land: for checking that nothing more came. */
async function quiet(board: string | null = null) {
  await runDurableObjectAlarm(boardStub(board))
  await later(300)
}

const mcpToken = (id: number, login: string) => tokenFor(id, login, MCP)
const subscribeParams = (path: string, secret: string, args: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  name: EVENT,
  arguments: args,
  delivery: { mode: 'webhook', url: `https://hooks.test${path}`, secret },
  cursor: null,
  ...more,
})
const events = (log: Received[]) => log.map((one) => JSON.parse(one.body)).filter((body) => body.type === undefined)

describe('MCP Events (spec 10, "Events")', () => {
  it('declares the extension and lists Vercel’s board event and ours, by webhook', async () => {
    const token = await mcpToken(1101, 'ev-list')
    const init = await rpc(token, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    expect(init.result.capabilities.extensions).toEqual({ 'io.modelcontextprotocol/events': {} })
    const { result } = await rpc(token, 'events/list')
    expect(result.resultType).toBe('complete')
    expect(result.events.map((event: { name: string; delivery: string[] }) => [event.name, event.delivery])).toEqual([
      [EVENT, ['webhook']],
      [CLAIMED, ['webhook']],
    ])
    expect(Object.keys(result.events[0].inputSchema.properties).sort()).toEqual(['board', 'channel', 'roots_only', 'team_id', 'thread_id'])
    expect(Object.keys(result.events[1].inputSchema.properties).sort()).toEqual(['board', 'channel', 'team_id', 'thread_id'])
    expect((await rpc(token, 'events/poll', { name: EVENT, arguments: {}, cursor: null })).error).toMatchObject({ code: -32026, data: { feature: 'deliveryMode', value: 'poll' } })
  })

  it('refuses a subscription it can’t keep, before it asks the endpoint anything', async () => {
    const token = await mcpToken(1102, 'ev-refuse')
    const secret = newSecret()
    const codeOf = async (params: Record<string, unknown>) => (await rpc(token, 'events/subscribe', params)).error
    expect(await codeOf({ ...subscribeParams('/ok/refused', secret, {}), name: 'message.created' })).toMatchObject({ code: -32023, data: { kind: 'event' } })
    expect(await codeOf(subscribeParams('/ok/refused', 'whsec_short', {}))).toMatchObject({ code: -32602 })
    expect(await codeOf({ ...subscribeParams('/ok/refused', secret, {}), delivery: { url: 'http://hooks.test/ok/refused', secret } })).toMatchObject({ code: -32602 })
    expect(await codeOf({ ...subscribeParams('/ok/refused', secret, {}), delivery: { url: 'https://10.0.0.1/hook', secret } })).toMatchObject({ code: -32602 })
    expect(await codeOf(subscribeParams('/ok/refused', secret, { thread_id: '1', roots_only: true }))).toMatchObject({ code: -32602 })
    expect(await codeOf(subscribeParams('/ok/refused', secret, { channel: 'chn_550e8400-e29b-41d4-a716-446655440000' }))).toMatchObject({ code: -32602 })
    expect(await codeOf(subscribeParams('/ok/refused', secret, { team_id: 'another-team' }))).toMatchObject({ code: -32602 })
    expect(await codeOf(subscribeParams('/ok/refused', secret, { board: 'no-such-board' }))).toMatchObject({ code: -32023, data: { kind: 'board' } })
    expect(await codeOf(subscribeParams('/ok/refused', secret, { thread_id: '999999' }))).toMatchObject({ code: -32023, data: { kind: 'thread' } })
    expect(await codeOf(subscribeParams('/ok/refused', secret, {}, { cursor: 'not-a-cursor' }))).toMatchObject({ code: -32602 })
    expect(await received('/ok/refused')).toEqual([])

    // An endpoint that doesn't echo the challenge gets nothing.
    expect(await codeOf(subscribeParams('/deaf/one', secret, {}))).toMatchObject({ code: -32027, data: { reason: 'challenge_failed' } })
    const [challenge] = await received('/deaf/one')
    expect(JSON.parse(challenge!.body)).toMatchObject({ type: 'verification' })
    expect(await signedWith(challenge!, secret)).toBe(true)
    // Nor does one that answers with more than a challenge's worth of body.
    expect(await codeOf(subscribeParams('/loud/one', secret, {}))).toMatchObject({ code: -32027, data: { reason: 'challenge_failed' } })
  })

  it('delivers a signed pointer to each post the subscription wants, and renews without asking again', async () => {
    const token = await mcpToken(1103, 'ev-ci')
    const poster = await tokenFor(1103, 'ev-ci')
    const secret = newSecret()
    const params = subscribeParams('/ok/ci', secret, { team_id: 'team_fromVercel', channel: 'ev-ci/', roots_only: true }, { ttlMs: 600_000 })
    const subscribed = await rpc(token, 'events/subscribe', params)
    expect(subscribed.result).toMatchObject({ resultType: 'complete', id: expect.stringMatching(/^sub_[0-9a-f]{32}$/), truncated: false })
    const granted = Date.parse(subscribed.result.refreshBefore) - Date.now()
    expect(granted).toBeGreaterThan(590_000)
    expect(granted).toBeLessThanOrEqual(600_000)
    const [verification] = await received('/ok/ci')
    expect(verification!.headers['x-mcp-subscription-id']).toBe(subscribed.result.id)

    const root = (await api(poster, 'POST', '/messages', { channel: 'ev-ci/builds', text: 'build failed on main: a secret stack trace' })).body.message
    await api(poster, 'POST', '/messages', { re: root.id, text: 'looking' })
    await api(poster, 'POST', '/messages', { channel: 'ev-other', text: 'elsewhere' })
    await until(async () => events(await received('/ok/ci')).length > 0)
    await quiet()
    const log = await received('/ok/ci')
    const sent = events(log)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual({
      eventId: expect.any(String),
      name: EVENT,
      timestamp: root.createdAt,
      data: {
        change_id: sent[0].eventId,
        team_id: envTeam(env).id,
        board_id: 'default',
        board_name: null,
        channel_id: 'ev-ci/builds',
        channel_name: 'ev-ci/builds',
        thread_id: root.id,
        message_id: root.id,
        is_root: true,
        actor_id: 'bordeaux:user:1103',
        created_at: Date.parse(root.createdAt),
      },
      cursor: expect.any(String),
    })
    expect(log.at(-1)!.body).not.toContain('secret stack trace')
    const delivery = log.at(-1)!
    expect(delivery.headers).toMatchObject({ 'content-type': 'application/json', 'x-mcp-subscription-id': subscribed.result.id, 'webhook-id': expect.stringMatching(/^msg_[0-9a-f]{32}$/) })
    expect(Math.abs(Number(delivery.headers['webhook-timestamp']) - Date.now() / 1000)).toBeLessThan(60)
    expect(await signedWith(delivery, secret)).toBe(true)

    // A renewal keeps the ID, asks the endpoint nothing, and says how delivery goes. Its cursor has passed the post.
    // Arguments that say the same thing renew it too: a Vercel team's ID names nothing here.
    const renewed = await rpc(token, 'events/subscribe', { ...params, arguments: { channel: 'ev-ci/', roots_only: true, thread_id: null }, cursor: '1' })
    expect(renewed.result).toMatchObject({ id: subscribed.result.id, truncated: false, deliveryStatus: { active: true, lastError: null, lastDeliveryAt: expect.any(String) } })
    expect(Number(renewed.result.cursor)).toBeGreaterThanOrEqual(Number(root.id))
    expect(await received('/ok/ci')).toHaveLength(log.length)
    await quiet()
    expect(events(await received('/ok/ci'))).toHaveLength(1)

    // Unsubscribed, it hears no more, and a second unsubscribe finds nothing.
    const key = { name: EVENT, arguments: params.arguments, delivery: { url: params.delivery.url } }
    expect((await rpc(token, 'events/unsubscribe', key)).result).toEqual({ resultType: 'complete' })
    expect((await rpc(token, 'events/unsubscribe', key)).error).toMatchObject({ code: -32023, data: { kind: 'subscription' } })
    await api(poster, 'POST', '/messages', { channel: 'ev-ci/builds', text: 'failed again' })
    await quiet()
    expect(events(await received('/ok/ci'))).toHaveLength(1)
  })

  it('follows one thread, sends a new subscription what it missed since its cursor, and signs with both secrets while one replaces the other', async () => {
    const token = await mcpToken(1104, 'ev-thread')
    const poster = await tokenFor(1104, 'ev-thread')
    const root = (await api(poster, 'POST', '/messages', { channel: 'ev-thread', text: 'is this safe?' })).body.message
    const early = (await api(poster, 'POST', '/messages', { re: root.id, text: 'early reply' })).body.message
    await api(poster, 'POST', '/messages', { channel: 'ev-thread', text: 'another thread' })

    const first = newSecret()
    const params = subscribeParams('/ok/thread', first, { thread_id: early.id }, { cursor: root.id })
    const subscribed = await rpc(token, 'events/subscribe', params)
    expect(subscribed.result.truncated).toBe(false)
    // Its cursor stops short of the reply still waiting to go.
    expect(subscribed.result.cursor).toBe(String(Number(early.id) - 1))
    await until(async () => events(await received('/ok/thread')).length > 0)
    await quiet()
    expect(events(await received('/ok/thread')).map((event) => event.data.message_id)).toEqual([early.id])

    const second = newSecret()
    await rpc(token, 'events/subscribe', { ...params, delivery: { ...params.delivery, secret: second } })
    const late = (await api(poster, 'POST', '/messages', { re: root.id, text: 'late reply' })).body.message
    await until(async () => events(await received('/ok/thread')).length > 1)
    const log = await received('/ok/thread')
    expect(events(log).map((event) => event.data)).toEqual([expect.objectContaining({ message_id: early.id }), expect.objectContaining({ message_id: late.id, thread_id: root.id, is_root: false })])
    expect(await signedWith(log.at(-1)!, first)).toBe(true)
    expect(await signedWith(log.at(-1)!, second)).toBe(true)
  })

  it('tries a failing endpoint again and says so on renewal, and gives up at once on 410', async () => {
    const token = await mcpToken(1105, 'ev-fail')
    const poster = await tokenFor(1105, 'ev-fail')
    const failing = subscribeParams('/fail/one', newSecret(), { channel: 'ev-fail' })
    await rpc(token, 'events/subscribe', failing)
    const gone = subscribeParams('/gone/one', newSecret(), { channel: 'ev-fail' })
    await rpc(token, 'events/subscribe', gone)
    const post = (await api(poster, 'POST', '/messages', { channel: 'ev-fail', text: 'anyone?' })).body.message
    await until(async () => events(await received('/fail/one')).length > 0 && events(await received('/gone/one')).length > 0)
    await quiet()
    expect(events(await received('/fail/one'))).toHaveLength(1)
    expect(events(await received('/gone/one'))).toHaveLength(1)

    const renewed = await rpc(token, 'events/subscribe', failing)
    expect(renewed.result.deliveryStatus).toMatchObject({ active: true, lastError: 'http_5xx', failedSince: expect.any(String) })
    // The failed post still waits, so the cursor stays short of it.
    expect(renewed.result.cursor).toBe(String(Number(post.id) - 1))
    expect((await rpc(token, 'events/subscribe', gone)).result.cursor).not.toBe(String(Number(post.id) - 1))

    // Not yet due again: an alarm now sends nothing more.
    await quiet()
    expect(events(await received('/fail/one'))).toHaveLength(1)
  })

  it('sends the rest on the next alarm when a slow endpoint uses up a run', async () => {
    // A minute ahead, so the board's alarm runs only when this test runs it.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 })
    const real = globalThis.fetch
    // The endpoint takes 16 s over each delivery: longer than a run may last.
    const slow = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const response = await real(input, init)
      if (input === 'https://hooks.test/ok/slow' && !String(init?.body).includes('"verification"')) vi.setSystemTime(Date.now() + 16_000)
      return response
    })
    try {
      const token = await mcpToken(1108, 'ev-slow')
      const poster = await tokenFor(1108, 'ev-slow')
      const before = (await api(poster, 'POST', '/messages', { channel: 'ev-slow', text: 'before' })).body.message
      const first = (await api(poster, 'POST', '/messages', { channel: 'ev-slow', text: 'first' })).body.message
      const second = (await api(poster, 'POST', '/messages', { channel: 'ev-slow', text: 'second' })).body.message
      // From a cursor, so both posts are due in one run.
      const subscribed = await rpc(token, 'events/subscribe', subscribeParams('/ok/slow', newSecret(), { channel: 'ev-slow' }, { cursor: before.id }))
      expect(subscribed.error).toBeUndefined()
      const sent = async () => events(await received('/ok/slow')).map((event) => event.data.message_id)

      expect(await runDurableObjectAlarm(boardStub(null))).toBe(true)
      expect(await sent()).toEqual([first.id])
      expect(await runDurableObjectAlarm(boardStub(null))).toBe(true)
      expect(await sent()).toEqual([first.id, second.id])
    } finally {
      slow.mockRestore()
      vi.useRealTimers()
    }
  })

  it('delivers only what the subscriber may read now, and ends the subscription when they can read nothing', async () => {
    const owner = await tokenFor(1106, 'ev-boss')
    await directory(env, envTeam(env)).setOwner(personId(1106), true, Date.now() + 3_600_000)
    expect((await api(owner, 'POST', '/admin/boards', { name: 'evsec' })).status).toBeLessThan(300)
    const ownerHere = await tokenFor(1106, 'ev-boss', `${BASE}/b/evsec`)
    expect((await api(ownerHere, 'POST', '/b/evsec/grants/g1/revoke', { lockMeOut: true })).status).toBe(200)
    expect((await api(ownerHere, 'POST', '/b/evsec/grants', { principals: [{ kind: 'user', userId: '1106' }], can: { '*': ['read', 'post'] } })).status).toBe(200)
    const grant = await api(ownerHere, 'POST', '/b/evsec/grants', { principals: [{ kind: 'user', userId: '1107' }], can: { open: ['read'] } })
    expect(grant.status).toBe(200)

    const token = await mcpToken(1107, 'ev-member')
    const secret = newSecret()
    expect((await rpc(token, 'events/subscribe', subscribeParams('/ok/sec', secret, { board: 'EvSec', channel: 'closed' }))).error).toMatchObject({ code: -32024 })
    const subscribed = await rpc(token, 'events/subscribe', subscribeParams('/ok/sec', secret, { board: 'EvSec' }))
    expect(subscribed.result.id).toMatch(/^sub_/)

    const shown = (await api(ownerHere, 'POST', '/b/evsec/messages', { channel: 'open', text: 'for everyone' })).body.message
    await api(ownerHere, 'POST', '/b/evsec/messages', { channel: 'closed', text: 'owners only' })
    await until(async () => events(await received('/ok/sec')).length > 0, 'evsec')
    await quiet('evsec')
    expect(events(await received('/ok/sec')).map((event) => [event.data.message_id, event.data.board_name])).toEqual([[shown.id, 'evsec']])

    // Their grant goes: the next delivery ends the subscription instead.
    expect((await api(ownerHere, 'POST', `/b/evsec/grants/${grant.body.grant.id}/revoke`, {})).status).toBe(200)
    await api(ownerHere, 'POST', '/b/evsec/messages', { channel: 'open', text: 'after' })
    const log = await until(async () => {
      const got = await received('/ok/sec')
      return JSON.parse(got.at(-1)!.body).type === 'terminated' && got
    }, 'evsec')
    expect(JSON.parse(log.at(-1)!.body)).toEqual({ type: 'terminated', error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } } })
    expect(log.at(-1)!.headers['webhook-id']).toMatch(/^msg_terminated_/)
    expect(events(log)).toHaveLength(1)
    expect((await rpc(token, 'events/unsubscribe', { name: EVENT, arguments: { board: 'EvSec' }, delivery: { url: 'https://hooks.test/ok/sec' } })).error).toMatchObject({ code: -32023 })
  })
  it('delivers a signed pointer to each task claimed, naming who claimed it, and none for a renewal, a release, or a post', async () => {
    const token = await mcpToken(1108, 'ev-claims')
    const maker = await tokenFor(1109, 'ev-maker')
    const taker = await tokenFor(1110, 'ev-taker')
    const secret = newSecret()
    // A claim is of a whole task, so there are no replies to leave out.
    expect((await rpc(token, 'events/subscribe', { ...subscribeParams('/ok/claims', secret, { roots_only: true }), name: CLAIMED })).error).toMatchObject({ code: -32602 })
    const params = { ...subscribeParams('/ok/claims', secret, { channel: 'ev-claims/' }), name: CLAIMED }
    const subscribed = await rpc(token, 'events/subscribe', params)
    expect(subscribed.result.id).toMatch(/^sub_/)
    // The same arguments for posts are another subscription, and each hears only its own event.
    const posts = await rpc(token, 'events/subscribe', { ...params, name: EVENT, delivery: { ...params.delivery, url: 'https://hooks.test/ok/claims-posts' } })
    const both = await rpc(token, 'events/subscribe', { ...params, name: EVENT })
    expect(new Set([subscribed.result.id, posts.result.id, both.result.id]).size).toBe(3)
    expect((await rpc(token, 'events/unsubscribe', { name: EVENT, arguments: params.arguments, delivery: { url: params.delivery.url } })).result).toEqual({ resultType: 'complete' })

    const task = (await api(maker, 'POST', '/tasks', { channel: 'ev-claims/work', text: 'retry failed exports: a secret plan' })).body.task
    const other = (await api(maker, 'POST', '/tasks', { channel: 'ev-elsewhere', text: 'another' })).body.task
    expect((await api(taker, 'POST', `/tasks/${other.id}/claim`, {})).status).toBe(200)
    const claimed = await api(taker, 'POST', `/tasks/${task.id}/claim`, {})
    expect(claimed.status).toBe(200)
    const { epoch, token: proof } = claimed.body.claim
    expect((await api(taker, 'POST', `/tasks/${task.id}/renew`, { epoch, token: proof })).status).toBe(200)
    await until(async () => events(await received('/ok/claims')).length > 0)
    await quiet()
    const log = await received('/ok/claims')
    const sent = events(log)
    expect(sent).toEqual([
      {
        eventId: expect.any(String),
        name: CLAIMED,
        timestamp: expect.any(String),
        data: {
          change_id: sent[0].eventId,
          team_id: envTeam(env).id,
          board_id: 'default',
          board_name: null,
          channel_id: 'ev-claims/work',
          channel_name: 'ev-claims/work',
          thread_id: task.id,
          message_id: task.id,
          actor_id: 'bordeaux:user:1110',
          actor_handle: 'ev-taker',
          created_at: Date.parse(sent[0].timestamp),
        },
        cursor: expect.any(String),
      },
    ])
    // Neither the task's text nor anything of the claim's secret, which the log keeps a hash of.
    expect(log.at(-1)!.body).not.toMatch(/secret plan|[0-9a-f]{64}/)
    expect(await signedWith(log.at(-1)!, secret)).toBe(true)
    expect(events(await received('/ok/claims-posts')).map((event) => [event.name, event.data.message_id])).toEqual([[EVENT, task.id]])

    // Made and claimed in one call, a task is one claim too.
    const taken = await api(taker, 'POST', '/tasks', { channel: 'ev-claims/work', text: 'mine from the start', claim: true })
    expect(taken.body.claim).toBeTruthy()
    await until(async () => events(await received('/ok/claims')).length > 1)
    expect(events(await received('/ok/claims')).at(-1).data).toMatchObject({ message_id: taken.body.task.id, actor_handle: 'ev-taker' })

    // Let go and taken again, it's a new claim. A new subscription to the one task is sent both from its cursor.
    expect((await api(taker, 'POST', `/tasks/${task.id}/release`, { epoch, token: proof })).status).toBe(200)
    expect((await api(maker, 'POST', `/tasks/${task.id}/claim`, {})).status).toBe(200)
    await until(async () => events(await received('/ok/claims')).length > 2)
    expect(events(await received('/ok/claims')).map((event) => event.data.actor_handle)).toEqual(['ev-taker', 'ev-taker', 'ev-maker'])
    const missed = await rpc(token, 'events/subscribe', { ...subscribeParams('/ok/claims-missed', secret, { thread_id: task.id }, { cursor: task.id }), name: CLAIMED })
    expect(missed.result.truncated).toBe(false)
    await until(async () => events(await received('/ok/claims-missed')).length > 1)
    expect(events(await received('/ok/claims-missed')).map((event) => event.data.actor_handle)).toEqual(['ev-taker', 'ev-maker'])
  })

  it('says where a claimed task is now, after its channel was renamed, and only to who may read it there', async () => {
    const owner = await tokenFor(1111, 'ev-chief')
    await directory(env, envTeam(env)).setOwner(personId(1111), true, Date.now() + 3_600_000)
    expect((await api(owner, 'POST', '/admin/boards', { name: 'evmove' })).status).toBeLessThan(300)
    const here = await tokenFor(1111, 'ev-chief', `${BASE}/b/evmove`)
    const tasks = []
    for (const channel of ['old', 'hidden']) tasks.push((await api(here, 'POST', '/b/evmove/tasks', { channel, text: 'a task' })).body.task)
    const [moved, hidden] = tasks
    expect((await api(here, 'POST', '/b/evmove/channels/rename', { from: 'old', to: 'new' })).status).toBe(200)
    expect((await api(here, 'POST', '/b/evmove/grants/g1/revoke', { lockMeOut: true })).status).toBe(200)
    expect((await api(here, 'POST', '/b/evmove/grants', { principals: [{ kind: 'user', userId: '1111' }], can: { '*': ['read', 'post', 'label'] } })).status).toBe(200)
    expect((await api(here, 'POST', '/b/evmove/grants', { principals: [{ kind: 'user', userId: '1112' }], can: { new: ['read'] } })).status).toBe(200)

    const token = await mcpToken(1112, 'ev-reader')
    for (const [path, args] of [['/ok/move-new', { channel: 'new' }], ['/ok/move-old', { channel: 'old/' }], ['/ok/move-all', {}]] as const) await rpc(token, 'events/subscribe', { ...subscribeParams(path, newSecret(), { board: 'evmove', ...args }), name: CLAIMED })
    for (const { id } of [hidden, moved]) expect((await api(here, 'POST', `/b/evmove/tasks/${id}/claim`, {})).status).toBe(200)
    await until(async () => events(await received('/ok/move-new')).length > 0 && events(await received('/ok/move-all')).length > 0, 'evmove')
    await quiet('evmove')
    for (const path of ['/ok/move-new', '/ok/move-all']) expect(events(await received(path)).map((event) => [event.data.message_id, event.data.channel_name])).toEqual([[moved.id, 'new']])
    expect(events(await received('/ok/move-old'))).toEqual([])
  })

  it('says where a claimed task is by the time it’s sent, when its channel was renamed while it waited', async () => {
    const owner = await tokenFor(1113, 'ev-mover')
    await directory(env, envTeam(env)).setOwner(personId(1113), true, Date.now() + 3_600_000)
    expect((await api(owner, 'POST', '/admin/boards', { name: 'evwait' })).status).toBeLessThan(300)
    const here = await tokenFor(1113, 'ev-mover', `${BASE}/b/evwait`)
    const { task } = (await api(here, 'POST', '/b/evwait/tasks', { channel: 'before', text: 'a task' })).body
    expect((await api(here, 'POST', '/b/evwait/grants/g1/revoke', { lockMeOut: true })).status).toBe(200)
    expect((await api(here, 'POST', '/b/evwait/grants', { principals: [{ kind: 'user', userId: '1113' }], can: { '*': ['read', 'post', 'label', 'manage'] } })).status).toBe(200)
    // The reader may read this one channel, by a grant that moves with it.
    expect((await api(here, 'POST', '/b/evwait/grants', { principals: [{ kind: 'user', userId: '1114' }], can: { before: ['read'] } })).status).toBe(200)

    const token = await mcpToken(1114, 'ev-waiter')
    expect((await rpc(token, 'events/subscribe', { ...subscribeParams('/fail/wait', newSecret(), { board: 'evwait' }), name: CLAIMED })).error).toBeUndefined()
    expect((await api(here, 'POST', `/b/evwait/tasks/${task.id}/claim`, {})).status).toBe(200)
    await until(async () => events(await received('/fail/wait')).length === 1, 'evwait')

    expect((await api(here, 'POST', '/b/evwait/channels/rename', { from: 'before', to: 'after' })).status).toBe(200)
    // Its next try is due now, not in 30 s.
    await runInDurableObject(boardStub('evwait'), (_, state) => {
      state.storage.sql.exec('update bx_deliveries set next_at = ?', Date.now())
      state.storage.sql.exec("update bx_timers set due_at = ? where kind = 'deliver'", Date.now())
    })
    const [first, second] = await until(async () => {
      const got = events(await received('/fail/wait'))
      return got.length > 1 && got
    }, 'evwait')
    expect(first.data).toMatchObject({ channel_id: 'before', channel_name: 'before' })
    expect(second).toMatchObject({ eventId: first.eventId, data: { message_id: task.id, channel_id: 'after', channel_name: 'after' } })
  })

  it('repairs, on renewal, a claim subscription that a board from before claims kept as one for posts', async () => {
    const token = await mcpToken(1115, 'ev-deploy')
    const here = await tokenFor(1115, 'ev-deploy')
    const params = { ...subscribeParams('/ok/deploy', newSecret(), { channel: 'ev-deploy' }), name: CLAIMED }
    const { id } = (await rpc(token, 'events/subscribe', params)).result
    // What that board stored: the same filter, without the event it didn't know.
    await runInDurableObject(boardStub(null), (_, state) => void state.storage.sql.exec("update bx_subscriptions set filter = json_remove(filter, '$.event') where id = ?", id))
    expect((await rpc(token, 'events/subscribe', params)).result.id).toBe(id)

    const { task } = (await api(here, 'POST', '/tasks', { channel: 'ev-deploy', text: 'a task' })).body
    expect((await api(here, 'POST', `/tasks/${task.id}/claim`, {})).status).toBe(200)
    await until(async () => events(await received('/ok/deploy')).length > 0)
    await quiet()
    expect(events(await received('/ok/deploy')).map((event) => [event.name, event.data.message_id])).toEqual([[CLAIMED, task.id]])
  })
})
