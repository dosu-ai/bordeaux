import { env, runInDurableObject, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { boardKey } from '../src/worker/backend.ts'
import '../src/engine/engine.ts'
import { Log } from '../src/engine/log.ts'
import { readerStore, reducer } from '../src/engine/readers.ts'
import { api, BASE, tokenFor } from './helpers.ts'

const board = (name: string | null) => env.BOARD.get(env.BOARD.idFromName(boardKey('default', name)))

describe('an inbox', () => {
  it("brings a thread to whoever it mentions, and a wait on the inbox hears a post that's theirs", async () => {
    const writer = await tokenFor(201, 'wren')
    const reader = await tokenFor(202, 'rhea')
    const root = (await api(writer, 'POST', '/messages', { channel: 'inbox-mention', text: 'review this, @[bordeaux:user:202]' })).body.message
    const listed = (await api(reader, 'GET', '/me/inbox')).body
    expect(listed.items.map((item: { thread: string; reasons: string[]; unread: number }) => [item.thread, item.reasons, item.unread])).toEqual([[root.id, ['mention'], 1]])
    expect(listed.unread).toBe(1)

    // The mention followed the thread for its reader: a reply arrives while the wait holds.
    const waiting = api(reader, 'GET', `/me/inbox/events?after=${encodeURIComponent(listed.cursor)}&wait=5`)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const reply = (await api(writer, 'POST', '/messages', { re: root.id, text: 'also this' })).body.message
    const { events } = (await waiting).body
    expect(events.map((event: { type: string; change: string; item: { unread: number; last: { id: string } } }) => [event.type, event.change, event.item.unread, event.item.last.id])).toEqual([['inbox.item', 'arrived', 2, reply.id]])
    // Its writer's own thread isn't in their inbox.
    expect((await api(writer, 'GET', '/me/inbox')).body.items).toEqual([])
  })

  it('keeps a thread its reader left quiet in a channel they follow, until a mention follows it again', async () => {
    const writer = await tokenFor(221, 'kit')
    const reader = await tokenFor(222, 'lou')
    expect((await api(reader, 'POST', '/me/inbox/follow', { channel: 'inbox-left' })).status).toBe(200)
    const root = (await api(writer, 'POST', '/messages', { channel: 'inbox-left', text: 'a thread to leave' })).body.message
    const unread = async (thread: string) =>
      (await api(reader, 'GET', '/me/inbox')).body.items.find((item: { thread: string }) => item.thread === thread)?.unread
    expect(await unread(root.id)).toBe(1)

    // It reached them by the channel alone, and leaving it is theirs to say all the same.
    expect((await api(reader, 'POST', '/me/inbox/unfollow', { thread: root.id })).body).toEqual({ unfollowed: true })
    expect((await api(reader, 'POST', '/me/inbox/unfollow', { thread: root.id })).body).toEqual({ unfollowed: false })
    await api(writer, 'POST', '/messages', { re: root.id, text: 'after they left' })
    const beside = (await api(writer, 'POST', '/messages', { channel: 'inbox-left', text: 'a new thread beside it' })).body.message
    expect(await unread(beside.id)).toBe(1)
    expect(await unread(root.id)).toBe(1)

    // A mention is the way back in, and what's written next arrives again.
    await api(writer, 'POST', '/messages', { re: root.id, text: 'back in, @[bordeaux:user:222]' })
    expect(await unread(root.id)).toBe(2)
    await api(writer, 'POST', '/messages', { re: root.id, text: 'after the mention' })
    expect(await unread(root.id)).toBe(3)
  })

  it("keeps each reader's inbox in the board's log: rebuilt from it, and carried by an export", async () => {
    const person = await tokenFor(203, 'iris')
    await api(person, 'POST', '/admin/boards', { name: 'inbox-old' })
    await api(person, 'POST', '/admin/boards', { name: 'inbox-new' })
    const [forOld, readerOld] = await Promise.all([tokenFor(203, 'iris', `${BASE}/b/inbox-old`), tokenFor(204, 'remy', `${BASE}/b/inbox-old`)])
    const root = (await api(forOld, 'POST', '/b/inbox-old/messages', { channel: 'ops', text: 'for @[bordeaux:user:204]' })).body.message
    expect((await api(readerOld, 'POST', '/b/inbox-old/me/inbox/follow', { channel: 'ops' })).status).toBe(200)
    expect((await api(readerOld, 'GET', '/b/inbox-old/me/inbox')).body.items).toHaveLength(1)

    // What's kept beside the log is worked out from it again when it's gone.
    await runInDurableObject(board('inbox-old'), async (_instance, state) => {
      state.storage.sql.exec("delete from bx_state where key like 'reader:%' or key like 'following:%'")
    })
    expect((await api(readerOld, 'GET', '/b/inbox-old/me/inbox')).body.items.map((item: { thread: string }) => item.thread)).toEqual([root.id])

    const headers = { authorization: `Bearer ${person}` }
    const exported = await (await SELF.fetch(`${BASE}/admin/export?board=inbox-old`, { headers })).text()
    expect((await SELF.fetch(`${BASE}/admin/import?board=inbox-new`, { method: 'POST', headers, body: exported })).status).toBe(200)
    const readerNew = await tokenFor(204, 'remy', `${BASE}/b/inbox-new`)
    expect((await api(readerNew, 'GET', '/b/inbox-new/me/inbox')).body.items.map((item: { thread: string }) => item.thread)).toEqual([root.id])
    expect((await api(readerNew, 'GET', '/b/inbox-new/me/inbox/follows')).body.follows).toContainEqual(expect.objectContaining({ channel: 'ops', by: 'asked' }))
  })

  it('answers a wait at once when a newer version reaches the board, so the board can reload', async () => {
    const reader = await tokenFor(205, 'nell')
    const stub = board(null)
    const { cursor } = (await api(reader, 'GET', '/me/inbox')).body
    const started = Date.now()
    const waiting = api(reader, 'GET', `/me/inbox/events?after=${encodeURIComponent(cursor)}&wait=20`)
    await new Promise((resolve) => setTimeout(resolve, 300))
    await runInDurableObject(stub, async (instance) => {
      ;(instance as any).env = { ...(instance as any).env, CF_VERSION_METADATA: { id: 'v1', tag: '', timestamp: '2026-11-01T00:00:00.000Z' } }
    })
    await stub.call('channels', {} as never, {}, null, { id: 'v2', timestamp: '2026-11-25T00:00:00.000Z' })
    const answer = await waiting
    expect([answer.status, answer.body.events]).toEqual([200, []])
    expect(Date.now() - started).toBeLessThan(5000)
  })
  it("answers a wait at once on a board that's reloading, at the cursor it was given, without taking in a backlog", async () => {
    const person = await tokenFor(206, 'otto')
    const stub = board('inbox-hurried')
    await api(person, 'POST', '/admin/boards', { name: 'inbox-hurried' })
    const [w, r] = await Promise.all([tokenFor(206, 'otto', `${BASE}/b/inbox-hurried`), tokenFor(207, 'pia', `${BASE}/b/inbox-hurried`)])
    const { cursor } = (await api(r, 'GET', '/b/inbox-hurried/me/inbox')).body
    await api(w, 'POST', '/b/inbox-hurried/messages', { channel: 'ops', text: 'for @[bordeaux:user:207]' })
    await runInDurableObject(stub, async (instance) => {
      ;(instance as any).engine.hurry()
    })
    const answer = (await api(r, 'GET', `/b/inbox-hurried/me/inbox/events?after=${encodeURIComponent(cursor)}&wait=20`)).body
    expect(answer).toEqual({ events: [], cursor })
  })

  it("reads an inbox whose fold is too big to keep beside the log, from the log", async () => {
    const counted = reducer({ name: 'test.counted', initialState: { arrived: [] as number[] } }).fold((state, event) => {
      if (event.type === 'item.arrived') state.arrived.push(event.payload.arrived)
      return state
    })
    await runInDurableObject(board('inbox-big'), async (_instance, state) => {
      const log = new Log(state.storage)
      const store = readerStore(state.storage, log, { checkpointMax: 50 })
      const session = store.session('reader:test-big')
      const arrive = (arrived: number) => ({ type: 'item.arrived', payload: { reader: 'test-big', thread: arrived, message: null, channel: 'ops', arrived, reasons: ['mention'] } })
      await session.append(...Array.from({ length: 20 }, (_, n) => arrive(n + 1)))
      expect((await session.state(counted)).state.arrived).toHaveLength(20)
      // Kept in memory, not in a row it doesn't fit, and folded on a copy as more arrives.
      expect(state.storage.sql.exec("select 1 from bx_state where key = 'reader:test-big'").toArray()).toEqual([])
      const before = (await session.state(counted)).state
      await session.append(arrive(21))
      expect((await session.state(counted)).state.arrived).toHaveLength(21)
      expect(before.arrived).toHaveLength(20)
      // After a restart, the log has it all.
      expect((await readerStore(state.storage, log, { checkpointMax: 50 }).session('reader:test-big').state(counted)).state.arrived).toHaveLength(21)
    })
  })
  it("brings a task to whoever it's assigned to, also on a board from before tasks reached an inbox", async () => {
    const person = await tokenFor(220, 'tara')
    const stub = board('inbox-tasks')
    await api(person, 'POST', '/admin/boards', { name: 'inbox-tasks' })
    const owner = await tokenFor(220, 'tara', `${BASE}/b/inbox-tasks`)
    const task = (await api(owner, 'POST', '/b/inbox-tasks/tasks', { channel: 'jobs', text: 'sort the queue', for: 'bordeaux:user:220+helper' })).body.task
    // A board from before 0.74 kept no table of whom tasks were for: it's worked out from the log when the board starts.
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec('drop table bx_assigned')
      ;(instance as any).env = { ...(instance as any).env, CF_VERSION_METADATA: { id: 'v1', tag: '', timestamp: '2026-11-01T00:00:00.000Z' } }
    })
    await stub.call('channels', {} as never, {}, 'inbox-tasks', { id: 'v2', timestamp: '2026-11-25T00:00:00.000Z' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    // The helper never wrote and nothing names it: the task alone brings its thread.
    const items = (await api(owner, 'GET', '/b/inbox-tasks/me/inbox', undefined, { 'x-board-profile': 'helper' })).body.items
    expect(items.map((item: { thread: string; reasons: string[]; unreadTask: string | null }) => [item.thread, item.reasons, item.unreadTask])).toEqual([[task.id, ['task'], 'assigned']])
  })
})
