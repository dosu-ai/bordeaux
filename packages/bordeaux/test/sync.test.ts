import { describe, expect, it } from 'vitest'
import { SELF } from 'cloudflare:test'
import { api, BASE, storageCalls, tokenFor } from './helpers.ts'

const sync = [{ key: 'acme-slack', platform: 'slack' }]
const soon = () => new Promise((resolve) => setTimeout(resolve, 200))
const author = { id: 'acme-slack:user:U1', handle: 'ana', name: 'Ana', avatar: null, isBot: false }

describe('watchers matching', () => {
  it('keeps matching after a pull that found nothing to match', async () => {
    const token = await tokenFor(80, 'wes')
    await api(token, 'POST', '/watchers', { watch: { all: { tail: 'quiet' } } })
    // A pull with nothing new runs matching with nothing to do: it mustn't stop the next run.
    expect((await api(token, 'GET', '/watchers/matches')).body.matches).toEqual([])
    const { message } = (await api(await tokenFor(81, 'other'), 'POST', '/messages', { channel: 'quiet', text: 'now' })).body
    const { matches } = (await api(token, 'GET', '/watchers/matches?wait=2')).body
    expect(matches.map((m: { event: { message?: { id: string } } }) => m.event.message?.id)).toEqual([message.id])
  })

  it('wakes a pull that waits for a match, and leaves the board alone till then', async () => {
    const token = await tokenFor(85, 'xan')
    const pull = (wait: number) => api(token, 'GET', `/watchers/matches?wait=${wait}`)
    await api(token, 'POST', '/watchers', { watch: { all: { tail: 'pulled' } } })
    await pull(0)
    const once = await storageCalls(() => pull(0))
    expect(await storageCalls(async () => expect((await pull(2)).body.matches).toEqual([]))).toBeLessThanOrEqual(2 * once)

    const waiting = pull(10)
    await soon()
    const { message } = (await api(await tokenFor(86, 'yan'), 'POST', '/messages', { channel: 'pulled', text: 'now' })).body
    expect((await waiting).body.matches).toMatchObject([{ attempt: 0, event: { message: { id: message.id } } }])
  })

  it('wakes a pull when a match that failed is due again, and not while that try is out', async () => {
    const token = await tokenFor(87, 'zed')
    const pull = (wait: number) => api(token, 'GET', `/watchers/matches?wait=${wait}`)
    await api(token, 'POST', '/watchers', { watch: { all: { tail: 'retried' } } })
    await api(await tokenFor(88, 'abe'), 'POST', '/messages', { channel: 'retried', text: 'now' })
    const [first] = (await pull(0)).body.matches
    await api(token, 'POST', `/watchers/matches/${first.id}/ack`, { lease: first.lease, error: 'try later' })
    // Nothing is written when its second is up.
    expect((await pull(4)).body.matches).toMatchObject([{ id: first.id, attempt: 1 }])

    const once = await storageCalls(() => pull(0))
    expect(await storageCalls(async () => expect((await pull(1)).body.matches).toEqual([]))).toBeLessThanOrEqual(2 * once)
  })
})

describe('a sync elsewhere', () => {
  it('imports as a profile of itself, records where it delivered, and gets every change as @sync', async () => {
    const token = await tokenFor(82, 'bridge')
    await api(token, 'POST', '/watchers', { watch: {}, sync })
    // Discovery lists the board's own sync first, then what's registered here.
    expect((await api(token, 'GET', '/')).body.sync).toEqual([{ key: 'chat', platform: 'chat' }, { key: 'slack', platform: 'slack' }, ...sync])
    const origin = { channel: 'acme-slack:C1', thread: 'acme-slack:C1:100', subthread: null, message: '100', context: null }
    const imported = await api(token, 'POST', '/sync/imports', { op: 'post', author, from: 'acme-slack', channel: 'support', text: 'help!', origin, id: 'slack-100' })
    expect(imported.status).toBe(200)
    const { message } = (await api(token, 'GET', `/messages/${imported.body.message}`)).body
    expect(message).toMatchObject({ text: 'help!', from: 'acme-slack', by: { principal: 'bordeaux:user:82', actor: 'bordeaux:user:82+acme-slack:user:U1' } })

    // Sent again, it lands once; another root can't take its platform thread.
    expect((await api(token, 'POST', '/sync/imports', { op: 'post', author, from: 'acme-slack', channel: 'support', text: 'help!', origin, id: 'slack-100' })).body.message).toBe(message.id)
    const second = await api(token, 'POST', '/sync/imports', { op: 'post', author, from: 'acme-slack', channel: 'support', text: 'again', origin: { ...origin, message: '101' } })
    expect(second.body.error.code).toBe('already_synced')

    // A reply on the board goes to the sync as a match of its @sync watcher, and its receipt is a copy.
    const reply = (await api(await tokenFor(83, 'agent'), 'POST', '/messages', { re: message.id, text: 'on it' })).body.message
    // A thread's matches come one at a time: the import's own, then, once that's acked, the reply's.
    const first = (await api(token, 'GET', '/watchers/matches?wait=2')).body.matches[0]
    expect(first).toMatchObject({ watcher: '@sync', event: { type: 'message.posted', message: { id: message.id } } })
    await api(token, 'POST', `/watchers/matches/${first.id}/ack`, { lease: first.lease })
    const next = (await api(token, 'GET', '/watchers/matches?wait=2')).body.matches[0]
    expect(next).toMatchObject({ watcher: '@sync', event: { type: 'message.posted', message: { id: reply.id } } })
    await api(token, 'POST', '/sync/receipts', { kind: 'message', message: reply.id, target: 'acme-slack:C1:100', external: { thread: 'acme-slack:C1:100', message: '102' } })
    expect((await api(token, 'GET', `/sync/copies?message=${reply.id}`)).body.copies[reply.id]['acme-slack:C1:100']).toEqual({ thread: 'acme-slack:C1:100', message: '102' })
  })
})

describe("a sync elsewhere's inbox", () => {
  it('takes an event once, even when the platform sends it again after it was handled', async () => {
    const token = await tokenFor(84, 'relay')
    await api(token, 'POST', '/watchers', { watch: {}, sync })
    const event = {
      kind: 'reaction',
      channel: 'acme-slack:C1',
      thread: 'acme-slack:C1:200',
      subthread: null,
      message: '200',
      context: null,
      emoji: 'eyes',
      added: true,
      author,
    }
    const push = () => api(token, 'POST', '/inbox/acme-slack', { events: [{ id: 'evt-reaction-1', event, raw: {} }] })
    expect((await push()).status).toBe(200)
    const first = (await api(token, 'GET', '/inbox/acme-slack/next')).body.items
    expect(first).toHaveLength(1)
    expect((await api(token, 'POST', `/inbox/acme-slack/${first[0].id}/ack`, { lease: first[0].lease })).status).toBe(200)
    // Slack, say, delivers the same event again: it's handled already.
    expect((await push()).status).toBe(200)
    expect((await api(token, 'GET', '/inbox/acme-slack/next')).body.items).toEqual([])
  })
})

describe('what a sync elsewhere imports (0.61, 0.64)', () => {
  /** A file as a sync uploads it, before any message carries it. */
  async function upload(token: string, name: string) {
    const response = await SELF.fetch(`${BASE}/attachments`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain', 'x-board-filename': name }, body: 'shot' })
    return ((await response.json()) as { attachment: { id: string } }).attachment.id
  }

  it("keeps a link preview's copied file, for whoever reads the message that links it", async () => {
    const token = await tokenFor(85, 'copier')
    await api(token, 'POST', '/watchers', { watch: {}, sync })
    const file = await upload(token, 'shot.png')
    const origin = { channel: 'acme-slack:C2', thread: 'acme-slack:C2:300', subthread: null, message: '300', context: null }
    const snapshot = { author: 'Bo', text: 'see this', createdAt: null, files: [{ name: 'shot.png', url: 'https://files.slack.com/shot.png', attachment: file }] }
    const link = { url: 'https://acme.slack.com/archives/C9/p1', message: null, snapshot, unavailable: null }
    const imported = await api(token, 'POST', '/sync/imports', { op: 'post', author, from: 'acme-slack', channel: 'previews', text: 'look', origin, links: [link] })
    expect(imported.status).toBe(200)

    const reader = await tokenFor(86, 'reader')
    const narrowed = { 'x-board-can': 'previews=read' }
    const { message } = (await api(reader, 'GET', `/messages/${imported.body.message}`, undefined, narrowed)).body
    expect(message.links[0].snapshot.files[0]).toEqual({ name: 'shot.png', url: 'https://files.slack.com/shot.png', attachment: { id: file, name: 'shot.png', type: 'text/plain', size: 4 } })
    const download = await SELF.fetch(`${BASE}/attachments/${file}`, { headers: { authorization: `Bearer ${reader}`, ...narrowed } })
    expect(download.status).toBe(200)
    expect(await download.text()).toBe('shot')

    // With the message's own files, a message carries at most 10.
    const own = await Promise.all(Array.from({ length: 10 }, (_, at) => upload(token, `own-${at}.txt`)))
    const over = await api(token, 'POST', '/sync/imports', { op: 'post', author, from: 'acme-slack', channel: 'previews', text: 'too many', attachments: own, links: [link] })
    expect(over.status).toBe(400)
  })

  it('shows who the sync says a platform user is, until an import says no one', async () => {
    const token = await tokenFor(87, 'namer')
    await api(token, 'POST', '/watchers', { watch: {}, sync })
    const person = { ...author, id: 'acme-slack:user:U7', handle: 'pat', name: 'Pat', person: 'bordeaux:user:87' }
    const origin = { channel: 'acme-slack:C3', thread: 'acme-slack:C3:400', subthread: null, message: '400', context: null }
    const imported = await api(token, 'POST', '/sync/imports', { op: 'post', author: person, from: 'acme-slack', channel: 'people', text: 'hi', origin })
    expect(imported.status).toBe(200)
    const shown = async () => (await api(token, 'GET', '/actors')).body.actors.find((one: { handle: string; person?: string }) => one.handle.includes('pat'))
    expect((await shown()).person).toBe('bordeaux:user:87')
    expect((await api(token, 'GET', `/messages/${imported.body.message}`)).body.message.author).toMatchObject({ person: 'bordeaux:user:87' })

    // A person is said of an author alone, never of whom a text mentions.
    const quinn = { ...author, id: 'acme-slack:user:U8', handle: 'quinn', name: 'Quinn', person: 'bordeaux:user:88' }
    const mention = await api(token, 'POST', '/sync/imports', { op: 'post', author, from: 'acme-slack', channel: 'people', text: `@[${quinn.id}]`, mentioned: [quinn], origin: { ...origin, thread: 'acme-slack:C3:401', message: '401' } })
    expect(mention.status).toBe(200)
    const mentioned = (await api(token, 'GET', '/actors')).body.actors.find((one: { handle: string }) => one.handle.includes('quinn'))
    expect(mentioned).toBeDefined()
    expect(mentioned.person).toBeUndefined()

    // Its next import without one says they're no one now: the delete records it, as a write does.
    const { person: _, ...nobody } = person
    expect((await api(token, 'POST', '/sync/imports', { op: 'delete', author: nobody, from: 'acme-slack', origin: { thread: origin.thread, message: '400' } })).status).toBe(200)
    expect((await shown()).person).toBeUndefined()
  })
})
