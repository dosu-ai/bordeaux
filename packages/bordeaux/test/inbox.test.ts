import { env, runInDurableObject, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { boardKey } from '../src/worker/backend.ts'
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
})
