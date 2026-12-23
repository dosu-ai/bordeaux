import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { boardKey } from '../src/worker/backend.ts'
import { desk, platform } from './config.ts'
import { api, BASE, tokenFor } from './helpers.ts'

const board = (name: string | null = null) => env.BOARD.get(env.BOARD.idFromName(boardKey('default', name)))
/** Runs the board's own work until `done` holds, as its alarm would. */
async function until<T>(done: () => Promise<T | undefined | null | false>, name: string | null = null): Promise<T> {
  for (const deadline = Date.now() + 4000; Date.now() < deadline; ) {
    await runDurableObjectAlarm(board(name))
    const found = await done()
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('timed out')
}

describe("a deployment's own sync", () => {
  it('brings a platform thread onto the board, and sends a board reply back to it', async () => {
    const token = await tokenFor(95, 'helper')
    const webhook = await SELF.fetch(`${BASE}/webhooks/chat`, { method: 'POST', body: JSON.stringify({ type: 'message', threadId: 'chat:C1:100', id: '100', text: 'the printer is on fire', user: 'U2', name: 'Ana' }) })
    expect(webhook.status).toBe(200)

    const root = await until(async () => (await api(token, 'GET', '/messages?channel=support')).body.messages?.find((m: { text: string }) => m.text === 'the printer is on fire'))
    expect(root).toMatchObject({ from: 'chat', author: { name: 'Ana', kind: 'external' } })

    await api(token, 'POST', '/messages', { re: root.id, text: 'putting it out' })
    const sent = await until(async () => platform.posts.find((post) => post.text.includes('putting it out')))
    expect(sent.threadId).toBe('chat:C1:100')
  })

  it('names a profile under another that wrote a reply or that the reply mentions, as upstream 0.80.1 does', async () => {
    const token = await tokenFor(96, 'nia')
    const webhook = await SELF.fetch(`${BASE}/webhooks/chat`, { method: 'POST', body: JSON.stringify({ type: 'message', threadId: 'chat:C1:200', id: '200', text: 'who is on call', user: 'U3', name: 'Bo' }) })
    expect(webhook.status).toBe(200)
    const root = await until(async () => (await api(token, 'GET', '/messages?channel=support')).body.messages?.find((m: { text: string }) => m.text === 'who is on call'))

    // A session of claude writes first, so the board knows it; then it replies and names another session.
    await api(token, 'POST', '/messages', { channel: 'profiles', text: 'here' }, { 'x-board-profile': 'claude/7' })
    await api(token, 'POST', '/messages', { re: root.id, text: 'me, with @nia/claude/7' }, { 'x-board-profile': 'claude/812' })
    const sent = await until(async () => platform.posts.find((post) => post.text.includes('me, with')))
    expect(JSON.parse(sent.text).markdown).toBe('**claude via nia**: me, with claude')
  })
})

describe("a named board's own sync", () => {
  it('keeps discovery, webhooks, credentials and health on the selected board', async () => {
    const owner = await tokenFor(1, 'owner')
    const hook = (name: string) => SELF.fetch(`${BASE}/b/${name}/webhooks/chat`, { method: 'POST' })
    expect((await hook('desk')).status).toBe(404)
    for (const name of ['Desk', 'other']) await api(owner, 'POST', '/admin/boards', { name })
    expect((await api(owner, 'GET', '/b/desk/')).body.sync).toEqual([{ key: 'chat', platform: 'chat' }])
    expect((await api(owner, 'GET', '/b/other/')).body.sync).toEqual([])
    expect((await hook('other')).status).toBe(404)
    expect((await api(owner, 'POST', '/b/desk/messages', { channel: 'ops', text: 'wrong audience' })).status).toBe(401)
    expect((await api(owner, 'GET', '/admin/health?board=Desk')).body.sync).toEqual([{ key: 'chat', platform: 'chat', ok: true }])
    expect((await api(owner, 'GET', '/admin/health?board=other')).body.sync).toEqual([])
  })

  async function queueReply(id: string, text: string) {
    const owner = await tokenFor(1, 'owner')
    await api(owner, 'POST', '/admin/boards', { name: 'desk' })
    const token = await tokenFor(1, 'owner', `${BASE}/b/desk`)
    const body = JSON.stringify({ type: 'message', threadId: `chat:C1:${id}`, id, text: `question ${id}`, user: 'U2' })
    expect((await SELF.fetch(`${BASE}/b/desk/webhooks/chat`, { method: 'POST', body })).status).toBe(200)
    const root = await until(async () => (await api(token, 'GET', '/b/desk/messages?channel=support')).body.messages?.find((m: { text: string }) => m.text === `question ${id}`), 'desk')
    expect(root.from).toBe('chat')

    const post = vi.spyOn(desk.adapter, 'postMessage').mockRejectedValue(new Error('offline'))
    try {
      await api(token, 'POST', '/b/desk/messages', { re: root.id, text })
      await until(async () => post.mock.calls.length > 0, 'desk')
    } finally {
      post.mockRestore()
    }
    return { owner, root }
  }

  it('retries a reply after eviction and redacts through the same provider', async () => {
    const { owner, root } = await queueReply('300', 'on my way')
    await evictDurableObject(board('desk'))
    const sent = await until(async () => desk.posts.find((post) => post.text.includes('on my way')), 'desk')
    expect(sent.threadId).toBe('chat:C1:300')
    expect(platform.posts.some((post) => post.text.includes('on my way'))).toBe(false)
    const done = await api(owner, 'POST', `/admin/messages/${root.id}/redact?board=desk`, { reason: 'private', everywhere: true })
    expect(done.body.everywhere).toEqual({ deleted: true, target: 'chat:C1:300' })
    expect(desk.deletes).toContainEqual({ threadId: 'chat:C1:300', messageId: '300' })
    expect(platform.deletes).toEqual([])
  })

  it("takes turns between threads, so a busy one doesn't hold up another", async () => {
    const owner = await tokenFor(1, 'owner')
    await api(owner, 'POST', '/admin/boards', { name: 'desk' })
    const token = await tokenFor(1, 'owner', `${BASE}/b/desk`)
    const [busy, quiet] = await Promise.all(
      ['600', '601'].map(async (id) => {
        const body = JSON.stringify({ type: 'message', threadId: `chat:C1:${id}`, id, text: `question ${id}`, user: 'U2' })
        await SELF.fetch(`${BASE}/b/desk/webhooks/chat`, { method: 'POST', body })
        return until(async () => (await api(token, 'GET', '/b/desk/messages?channel=support')).body.messages?.find((m: { text: string }) => m.text === `question ${id}`), 'desk')
      }),
    )
    // The busy thread's first reply waits at the platform while the rest queue up behind it.
    const send = desk.adapter.postMessage.bind(desk.adapter)
    const gate = Promise.withResolvers<void>()
    const post = vi.spyOn(desk.adapter, 'postMessage').mockImplementation(async (...args) => {
      await gate.promise
      return send(...args)
    })
    try {
      await api(token, 'POST', '/b/desk/messages', { re: busy.id, text: 'busy 0' })
      // The board's own alarm runs these: a second run beside it would take the quiet thread itself.
      await vi.waitFor(() => expect(post).toHaveBeenCalled())
      for (const n of [1, 2, 3, 4]) await api(token, 'POST', '/b/desk/messages', { re: busy.id, text: `busy ${n}` })
      await api(token, 'POST', '/b/desk/messages', { re: quiet.id, text: 'quiet' })
      await vi.waitFor(async () => {
        const { queues } = (await api(owner, 'GET', '/admin/health?board=desk')).body
        expect(queues.find((queue: { owner: string }) => queue.owner === '@board').pending).toBeGreaterThanOrEqual(6)
      })
      gate.resolve()
      const at = (text: string) => desk.posts.findIndex((sent) => sent.text.includes(text))
      await vi.waitFor(() => expect(Math.min(at('busy 4'), at('quiet'))).toBeGreaterThanOrEqual(0), 4000)
      expect(at('quiet')).toBeLessThan(at('busy 4'))
    } finally {
      gate.resolve()
      post.mockRestore()
    }
  })

  it("sends none of a deleted board's queued replies from one made again by its name", async () => {
    const { owner } = await queueReply('400', 'queued before deletion')
    expect((await api(owner, 'DELETE', '/admin/boards/desk')).body.deleted).toBe(true)
    await api(owner, 'POST', '/admin/boards', { name: 'desk' })
    await new Promise((resolve) => setTimeout(resolve, 1100)) // past the first retry

    const token = await tokenFor(1, 'owner', `${BASE}/b/desk`)
    const body = JSON.stringify({ type: 'message', threadId: 'chat:C1:500', id: '500', text: 'new question', user: 'U2' })
    await SELF.fetch(`${BASE}/b/desk/webhooks/chat`, { method: 'POST', body })
    const root = await until(async () => (await api(token, 'GET', '/b/desk/messages?channel=support')).body.messages?.find((m: { text: string }) => m.text === 'new question'), 'desk')
    await api(token, 'POST', '/b/desk/messages', { re: root.id, text: 'sent after' })
    await until(async () => desk.posts.some((post) => post.text.includes('sent after')), 'desk')
    expect(desk.posts.some((post) => post.text.includes('queued before deletion'))).toBe(false)
  })

  it('drops queued replies once a retry finds the board deleted', async () => {
    const { owner } = await queueReply('410', 'queued by a stale isolate')
    expect((await api(owner, 'DELETE', '/admin/boards/desk')).body.deleted).toBe(true)
    await evictDurableObject(board('desk'))
    await new Promise((resolve) => setTimeout(resolve, 1100)) // past the first retry
    await runDurableObjectAlarm(board('desk'))
    expect((await board('desk').health()).queues.find((queue) => queue.owner === '@board')?.pending ?? 0).toBe(0)
    expect(desk.posts.some((post) => post.text.includes('queued by a stale isolate'))).toBe(false)
  })

  it("keeps a queued reply through a long stretch when the directory doesn't answer", async () => {
    await queueReply('420', 'after the outage')
    /** Runs the board's timers now, however long they'd wait. */
    const soon = async () => {
      await runInDurableObject(board('desk'), async (_instance, state) => void state.storage.sql.exec('update bx_timers set due_at = 0'))
      await runDurableObjectAlarm(board('desk'))
    }
    // The board's own way to the directory is cut, before its first retry is due.
    let asked = 0
    const cut = { idFromName: () => null, get: () => ({ hasBoard: async () => (asked++, Promise.reject(new Error('unreachable'))) }) }
    const swap = (DIRECTORY: unknown) => runInDurableObject(board('desk'), async (instance) => void Object.assign(instance, { env: { ...env, DIRECTORY } }))
    await swap(cut)
    await new Promise((resolve) => setTimeout(resolve, 1100))
    for (let tries = 0; tries < 12; tries++) await soon() // more than the 10 a timer gets
    expect(asked).toBeGreaterThan(10)
    await swap(env.DIRECTORY)
    await soon()
    await vi.waitFor(() => expect(desk.posts.some((post) => post.text.includes('after the outage'))).toBe(true))
  })
})
