import { describe, expect, it } from 'vitest'
import { api, tokenFor } from './helpers.ts'

// Who's typing (upstream 0.75.0): kept in the board's DO, never in the log.

type Typing = { thread: string; channel: string; actor: { id: string; handle: string }; status?: string }
const listed = async (token: string, query = '', headers: Record<string, string> = {}) => (await api(token, 'GET', `/typing${query}`, undefined, headers)).body as { typing: Typing[]; cursor: string }

describe('typing', () => {
  it("lists who's typing where the reader reads, until they post in the thread", async () => {
    const ada = await tokenFor(190, 'ada')
    const { message: root } = (await api(ada, 'POST', '/messages', { channel: 'typing-a', text: 'root' })).body
    const { message: other } = (await api(ada, 'POST', '/messages', { channel: 'typing-b', text: 'elsewhere' })).body
    // Typing in a reply names its thread's root.
    const { message: reply } = (await api(ada, 'POST', '/messages', { re: root.id, text: 'a reply' })).body
    expect((await api(ada, 'POST', `/messages/${reply.id}/typing`, { status: 'running tests' })).status).toBe(200)
    expect((await api(ada, 'POST', `/messages/${other.id}/typing`, { lease: 30 })).status).toBe(200)

    const all = await listed(ada)
    const mine = all.typing.filter((one) => one.channel.startsWith('typing-'))
    expect(mine.map((one) => [one.thread, one.channel, one.actor.handle, one.status])).toEqual([
      [root.id, 'typing-a', 'ada', 'running tests'],
      [other.id, 'typing-b', 'ada', undefined],
    ])
    expect((await listed(ada, '?channel=typing-a')).typing.map((one) => one.thread)).toEqual([root.id])
    // A reader who can't read typing-b doesn't see it.
    expect((await listed(ada, '', { 'x-board-can': 'typing-a=read' })).typing.map((one) => one.channel)).toEqual(['typing-a'])

    await api(ada, 'POST', '/messages', { re: root.id, text: 'done' })
    expect((await listed(ada, '?channel=typing-a')).typing).toEqual([])
    expect((await listed(ada, '?channel=typing-b')).typing).toHaveLength(1)
  })

  it('holds a read with the list it has until someone starts typing, and ends typing when its lease runs out', async () => {
    const bea = await tokenFor(191, 'bea')
    const { message } = (await api(bea, 'POST', '/messages', { channel: 'typing-wait', text: 'root' })).body
    const { cursor } = await listed(bea, '?channel=typing-wait')
    const waiting = listed(bea, `?channel=typing-wait&after=${cursor}&wait=10`)
    await new Promise((resolve) => setTimeout(resolve, 200))
    await api(bea, 'POST', `/messages/${message.id}/typing`, { lease: 1 })
    const woken = await waiting
    expect(woken.typing.map((one) => one.actor.handle)).toEqual(['bea'])
    // The next list is the empty one, once the one-second lease has run out.
    const ended = await listed(bea, `?channel=typing-wait&after=${woken.cursor}&wait=10`)
    expect(ended.typing).toEqual([])
    expect(ended.cursor).toBe(cursor)
  })

  it("refuses typing in a thread the caller can't post in", async () => {
    const cy = await tokenFor(192, 'cy')
    const { message } = (await api(cy, 'POST', '/messages', { channel: 'typing-ro', text: 'root' })).body
    expect((await api(cy, 'POST', `/messages/${message.id}/typing`, {}, { 'x-board-can': 'typing-ro=read' })).status).toBe(403)
    expect((await api(cy, 'POST', '/messages/999999/typing', {})).status).toBe(404)
  })
})
