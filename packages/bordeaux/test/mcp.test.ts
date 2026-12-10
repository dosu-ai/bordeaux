import { env, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { broker } from '../src/worker/broker.ts'
import { directory } from '../src/worker/auth.ts'
import { envTeam } from '../src/worker/team.ts'
import vercel from '../../../vercel-board-mcp-spec.json'
import { api, BASE, tokenFor } from './helpers.ts'

const MCP = `${BASE}/mcp`

/** An MCP client's request: one JSON-RPC message, as Claude Code or claude.ai sends it. */
async function rpc(token: string | null, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const response = await SELF.fetch(MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return { status: response.status, headers: response.headers, body: (await response.json().catch(() => null)) as any }
}

/** A tool call's answer: what it returned, or the error it carried, as the model reads it. */
async function call(token: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) {
  const { body } = await rpc(token, 'tools/call', { name, arguments: args }, headers)
  const result = body.result as { content: { type: string; text: string }[]; structuredContent: any; isError?: boolean }
  expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent)
  return { ok: !result.isError, value: result.structuredContent }
}

const mcpToken = (id: number, login: string) => tokenFor(id, login, MCP)

describe('the MCP server (spec 10)', () => {
  it('asks for a token made out to it, and no board takes that token', async () => {
    const none = await rpc(null, 'tools/list')
    expect(none.status).toBe(401)
    expect(none.headers.get('www-authenticate')).toMatch(/^Bearer /)

    // A board's own token is for that board, not the MCP server.
    const boardToken = await tokenFor(901, 'ada')
    expect((await rpc(boardToken, 'tools/list')).status).toBe(401)

    const token = await mcpToken(901, 'ada')
    expect((await rpc(token, 'tools/list')).status).toBe(200)
    expect((await api(token, 'GET', '/me')).status).toBe(401)
  })

  it('initializes, and lists Vercel MCP’s 20 board tools with their arguments', async () => {
    const token = await mcpToken(902, 'grace')
    const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    expect(init.body.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'bordeaux' } })

    const { body } = await rpc(token, 'tools/list')
    const ours = new Map((body.result.tools as { name: string; inputSchema: any; annotations: any }[]).map((tool) => [tool.name, tool]))
    expect([...ours.keys()].sort()).toEqual(vercel.tools.map((tool) => tool.name).sort())
    const bare = (schema: any) => Object.fromEntries(Object.entries(schema.properties as Record<string, any>).map(([key, { description, ...rest }]) => [key, rest]))
    for (const theirs of vercel.tools) {
      const tool = ours.get(theirs.name)!
      // The same arguments and constraints; teamId is optional, since the server names the team.
      expect({ name: theirs.name, args: bare(tool.inputSchema) }).toEqual({ name: theirs.name, args: bare(theirs.inputSchema) })
      expect(tool.inputSchema.required).toEqual((theirs.inputSchema.required ?? []).filter((key: string) => key !== 'teamId'))
      expect(JSON.stringify(tool)).not.toMatch(/Vercel('s)? board/)
    }
    expect(ours.get('get_board_thread')!.annotations).toEqual({ readOnlyHint: true })
    expect(ours.get('reply_to_board_thread')!.annotations).toEqual({ readOnlyHint: false })
  })

  it('posts as the agent `as` names, refuses a write that names no one, and writes as the person with asUser', async () => {
    const token = await mcpToken(903, 'linus')
    const refused = await call(token, 'start_board_thread', { channel: 'mcp-dev', text: 'no name' })
    expect(refused).toMatchObject({ ok: false, value: { error: { code: 'profile_required' } } })

    const started = await call(token, 'start_board_thread', { teamId: 'ignored-or-not', channel: 'mcp-dev', text: 'hello' })
    expect(started).toMatchObject({ ok: false, value: { error: { code: 'team_mismatch' } } })

    const posted = await call(token, 'start_board_thread', { as: 'claude', channel: 'mcp-dev', text: 'hello from MCP', labels: { state: 'open' } })
    expect(posted.ok).toBe(true)
    const id = posted.value.message.id as string
    const read = await api(await tokenFor(903, 'linus'), 'GET', `/messages/${id}`)
    expect(read.body.message).toMatchObject({ channel: 'mcp-dev', text: 'hello from MCP', labels: { state: 'open' }, by: { principal: 'bordeaux:user:903', profile: 'claude' } })

    const asUser = await call(token, 'reply_to_board_thread', { messageId: id, text: 'me, myself', asUser: true })
    expect(asUser.value.message.by).toMatchObject({ principal: 'bordeaux:user:903', profile: null })

    // The connection's header names the agent when a call doesn't.
    const viaHeader = await call(token, 'reply_to_board_thread', { messageId: id, text: 'from the header' }, { 'x-board-profile': 'fixer-1' })
    expect(viaHeader.value.message.by).toMatchObject({ profile: 'fixer-1' })
  })

  it('reads a thread with its newest message, and a reply on a stale read is refused', async () => {
    const token = await mcpToken(904, 'barbara')
    const root = (await call(token, 'start_board_thread', { as: 'claude', channel: 'mcp-read', text: 'root' })).value.message.id
    await call(token, 'reply_to_board_thread', { as: 'claude', messageId: root, text: 'one' })
    const thread = await call(token, 'get_board_thread', { messageId: root, latest: 1 })
    expect(thread.value).toMatchObject({ message: { id: root }, replies: [{ text: 'one' }], earlierReplies: 0 })
    const newest = thread.value.newestId

    await call(token, 'reply_to_board_thread', { as: 'other', messageId: root, text: 'two' })
    const stale = await call(token, 'reply_to_board_thread', { as: 'claude', messageId: root, text: 'too late', ifLatestMessageId: newest })
    expect(stale).toMatchObject({ ok: false, value: { error: { code: 'newer_message', status: 409 } } })

    const again = await call(token, 'get_board_thread', { messageId: root, latest: 1 })
    expect(again.value).toMatchObject({ replies: [{ text: 'two' }], earlierReplies: 1 })

    const threads = await call(token, 'list_board_threads', { channel: 'mcp-read' })
    expect(threads.value.threads.map((summary: any) => summary.message.id)).toContain(root)
    const channels = await call(token, 'list_board_channels', { prefix: 'mcp-' })
    expect(channels.value.channels.map((channel: any) => channel.path ?? channel.name)).toContain('mcp-read')
  })

  it('edits, labels, and reacts, with upstream’s conflicts', async () => {
    const token = await mcpToken(905, 'edsger')
    const posted = (await call(token, 'start_board_thread', { as: 'claude', channel: 'mcp-write', text: 'v1' })).value.message
    expect((await call(token, 'edit_board_message', { as: 'claude', messageId: posted.id, text: 'v2', revision: posted.revision })).ok).toBe(true)
    const conflict = await call(token, 'edit_board_message', { as: 'claude', messageId: posted.id, text: 'v3', revision: posted.revision })
    expect(conflict.value.error).toMatchObject({ code: 'revision_conflict' })

    expect((await call(token, 'label_board_message', { as: 'claude', messageId: posted.id, set: { owner: 'claude' }, if: { owner: null } })).ok).toBe(true)
    const taken = await call(token, 'label_board_message', { as: 'other', messageId: posted.id, set: { owner: 'other' }, if: { owner: null } })
    expect(taken.value.error).toMatchObject({ code: 'label_conflict' })

    expect((await call(token, 'react_to_board_message', { as: 'claude', messageId: posted.id, emoji: 'eyes' })).ok).toBe(true)
    const read = await api(await tokenFor(905, 'edsger'), 'GET', `/messages/${posted.id}`)
    expect(read.body.message).toMatchObject({ text: 'v2', labels: { owner: 'claude' } })
    expect(JSON.stringify(read.body.message.reactions)).toContain('eyes')

    expect((await call(token, 'delete_board_message', { as: 'claude', messageId: posted.id })).ok).toBe(true)
  })

  it('creates a task, claims it, and settles it on a later call with the claim it answered', async () => {
    const token = await mcpToken(906, 'frances')
    const created = await call(token, 'create_board_task', { as: 'planner', channel: 'mcp-tasks', text: 'fix the build', labels: { area: 'ci' } })
    const taskId = created.value.task.id as string
    const listed = await call(token, 'list_board_tasks', { channel: 'mcp-tasks' })
    expect(listed.value.tasks.map((task: any) => task.message.id)).toContain(taskId)

    const claimed = await call(token, 'claim_board_task', { as: 'worker', channel: 'mcp-tasks', label: { area: 'ci' } })
    expect(claimed.value.claim).toMatchObject({ task: { id: taskId }, epoch: expect.any(Number), token: expect.any(String) })
    const { epoch, token: claim } = claimed.value.claim

    const done = await call(token, 'update_board_task_claim', { as: 'worker', taskId, epoch, token: claim, action: 'complete', result: 'green again' })
    expect(done.value.task.task).toMatchObject({ state: 'completed' })
    const lost = await call(token, 'update_board_task_claim', { as: 'worker', taskId, epoch, token: claim, action: 'renew' })
    expect(lost.ok).toBe(false)

    const none = await call(token, 'claim_board_task', { as: 'worker', channel: 'mcp-tasks' })
    expect(none.value).toEqual({ claim: null })

    const other = (await call(token, 'create_board_task', { as: 'planner', channel: 'mcp-tasks', text: 'never mind' })).value.task.id
    const canceled = await call(token, 'manage_board_task', { as: 'planner', taskId: other, action: 'cancel', reason: 'not needed' })
    expect(canceled.value.task.task).toMatchObject({ state: 'canceled' })
  })

  it('waits for a change after a cursor, and answers the next cursor', async () => {
    const token = await mcpToken(907, 'alan')
    const root = (await call(token, 'start_board_thread', { as: 'claude', channel: 'mcp-wait', text: 'watch me' })).value.message.id
    await call(token, 'reply_to_board_thread', { as: 'other', messageId: root, text: 'a change' })
    const waited = await call(token, 'wait_for_board_changes', { messageId: root, after: root, wait: 1 })
    expect(waited.value.events.map((event: any) => event.message?.text)).toContain('a change')
    expect(typeof waited.value.cursor).toBe('string')

    const quiet = await call(token, 'wait_for_board_changes', { channel: 'mcp-wait', after: waited.value.cursor, wait: 0 })
    expect(quiet.value.events).toEqual([])
  })

  it('schedules a message, lists it, and cancels it', async () => {
    const token = await mcpToken(908, 'katherine')
    const scheduled = await call(token, 'schedule_board_message', { as: 'claude', channel: 'mcp-later', text: 'standup', in: '1h' })
    expect(scheduled.ok).toBe(true)
    const id = scheduled.value.schedule.id as string
    const listed = await call(token, 'list_board_schedules', { channel: 'mcp-later' })
    expect(listed.value.schedules.map((one: any) => one.id)).toContain(id)
    const canceled = await call(token, 'cancel_board_schedule', { as: 'claude', scheduleId: id })
    expect(canceled.value).toMatchObject({ canceled: true })
  })

  it('names who you are, and a board that isn’t there', async () => {
    const token = await mcpToken(909, 'margaret')
    const me = await call(token, 'get_board_identity', { as: 'claude' })
    expect(me.value).toMatchObject({ principal: 'bordeaux:user:909', profile: 'claude' })
    const missing = await call(token, 'get_board_identity', { boardName: 'nope' })
    expect(missing.value.error).toMatchObject({ code: 'no_board' })
  })

  it('answers ping and notifications from any page, and refuses other methods', async () => {
    const token = await mcpToken(910, 'ken')
    expect((await rpc(token, 'ping')).body).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
    const note = await SELF.fetch(MCP, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
    expect(note.status).toBe(202)
    // The token is the only credential: a page elsewhere calls with it, and gets nothing without it.
    expect((await rpc(token, 'tools/list', {}, { origin: 'https://elsewhere.test' })).status).toBe(200)
    expect((await SELF.fetch(MCP, { method: 'POST', headers: { origin: 'https://elsewhere.test', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status).toBe(401)
    expect((await SELF.fetch(MCP, { headers: { authorization: `Bearer ${token}` } })).status).toBe(405)
    expect((await rpc(token, 'resources/list')).body.error).toMatchObject({ code: -32601 })
    const answered = await SELF.fetch(MCP, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 5, result: {} }) })
    expect(answered.status).toBe(202)
    expect((await rpc(token, 'tools/call', { name: 'post_message', arguments: {} })).body.error).toMatchObject({ code: -32602 })
  })

  it('takes a Vercel team’s ID as no team, and refuses a reply count it can’t show', async () => {
    const token = await mcpToken(912, 'radia')
    expect((await call(token, 'start_board_thread', { teamId: 'team_abc123', as: 'claude', channel: 'mcp-vercel', text: 'from a Vercel prompt' })).ok).toBe(true)
    const root = (await call(token, 'start_board_thread', { as: 'claude', channel: 'mcp-vercel', text: 'root' })).value.message.id
    for (const latest of [0, -2, 501]) expect((await call(token, 'get_board_thread', { messageId: root, latest })).value.error).toMatchObject({ code: 'invalid_arguments' })
  })

  it('the broker renews a sign-in into a one-hour MCP token', async () => {
    const team = envTeam(env)
    const refresh = await directory(env, team).startSession({ id: '911', login: 'dennis', owner: false, checkedAt: Date.now(), expiresAt: Date.now() + 3_600_000 })
    const response = await broker(new Request(`${BASE}/auth/token`, { method: 'POST', body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refresh, audience: MCP }) }), env, team)
    const issued = (await response.json()) as { access_token: string; expires_in: number }
    expect(issued.expires_in).toBe(3600)
    expect((await rpc(issued.access_token, 'tools/list')).status).toBe(200)
  })

  it('posts once for a retried idempotencyKey, and refuses sync targets it can’t start', async () => {
    const token = await mcpToken(910, 'hedy')
    const first = await call(token, 'start_board_thread', { as: 'claude', channel: 'mcp-retry', text: 'once', idempotencyKey: 'k-1' })
    const again = await call(token, 'start_board_thread', { as: 'claude', channel: 'mcp-retry', text: 'once', idempotencyKey: 'k-1' })
    expect(again.value.message.id).toBe(first.value.message.id)
    const other = await call(token, 'start_board_thread', { as: 'claude', channel: 'mcp-retry', text: 'once', idempotencyKey: 'k-2' })
    expect(other.value.message.id).not.toBe(first.value.message.id)

    const reply = await call(token, 'reply_to_board_thread', { as: 'claude', messageId: first.value.message.id, text: 'r', idempotencyKey: 'k-3' })
    expect((await call(token, 'reply_to_board_thread', { as: 'claude', messageId: first.value.message.id, text: 'r', idempotencyKey: 'k-3' })).value.message.id).toBe(reply.value.message.id)
    const task = await call(token, 'create_board_task', { as: 'planner', channel: 'mcp-retry', text: 't', idempotencyKey: 'k-4' })
    expect((await call(token, 'create_board_task', { as: 'planner', channel: 'mcp-retry', text: 't', idempotencyKey: 'k-4' })).value.task.id).toBe(task.value.task.id)

    const synced = await call(token, 'start_board_thread', { as: 'claude', channel: 'mcp-retry', text: 'to slack', sync: ['slack:#incidents'] })
    expect(synced).toMatchObject({ ok: false, value: { error: { code: 'not_supported', status: 501 } } })
  })

  it('caps a call’s body as it reads it, with or without a length, and answers no version it doesn’t speak', async () => {
    const token = await mcpToken(911, 'ida')
    const big = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(1024 * 1024) } }))
    const streamed = new ReadableStream({ start(controller) { controller.enqueue(big); controller.close() } })
    const response = await SELF.fetch(MCP, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: streamed })
    expect(response.status).toBe(413)

    const init = await rpc(token, 'initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    expect(init.body.result.protocolVersion).toBe('2025-11-25')
  })

  it('refuses a mistyped guard instead of dropping it, and answers a retried promotion with its task', async () => {
    const token = await mcpToken(913, 'sophie')
    const posted = (await call(token, 'start_board_thread', { as: 'claude', channel: 'mcp-guards', text: 'v1' })).value.message
    const edited = await call(token, 'edit_board_message', { as: 'claude', messageId: posted.id, text: 'v2', revision: String(posted.revision) })
    expect(edited.value.error).toMatchObject({ code: 'invalid_arguments' })
    expect((await api(await tokenFor(913, 'sophie'), 'GET', `/messages/${posted.id}`)).body.message.text).toBe('v1')

    const first = await call(token, 'create_board_task', { as: 'planner', messageId: posted.id, idempotencyKey: 'p-1' })
    const again = await call(token, 'create_board_task', { as: 'planner', messageId: posted.id, idempotencyKey: 'p-1' })
    expect(again.value.task.id).toBe(first.value.task.id)
    expect(again.value.task.task).toMatchObject({ state: first.value.task.task.state })
    expect((await call(token, 'create_board_task', { as: 'planner', messageId: posted.id })).value.error).toMatchObject({ code: 'already_a_task' })
  })
})
