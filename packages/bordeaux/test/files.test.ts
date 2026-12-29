import { env, SELF } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { api, BASE, tokenFor } from './helpers.ts'

describe('files', () => {
  it('take a direct upload through the board, and hand it to whoever reads the message that carries it', async () => {
    const author = await tokenFor(40, 'ann')
    const reader = await tokenFor(41, 'ben')
    const bytes = new TextEncoder().encode('a'.repeat(6 * 1024 * 1024))
    const ticket = (await api(author, 'POST', '/attachments/uploads', { name: 'trace.txt', type: 'text/plain', size: bytes.byteLength })).body
    expect(ticket.url).toMatch(new RegExp(`^${BASE}/__bordeaux/uploads/${ticket.id}\\?t=`))

    // The Worker takes exactly the bytes the start said, and nothing until they're there.
    expect((await api(author, 'POST', `/attachments/uploads/${ticket.id}`)).status).toBe(409)
    const short = await SELF.fetch(ticket.url, { method: 'PUT', headers: ticket.headers, body: bytes.slice(1) })
    expect(short.status).toBe(400)
    expect((await SELF.fetch(ticket.url, { method: 'PUT', headers: ticket.headers, body: bytes })).status).toBe(200)

    // Before a message carries it, it's only its uploader's, and a reader of every channel's.
    const narrowed = { 'x-board-can': 'traces=read' }
    const { attachment } = (await api(author, 'POST', `/attachments/uploads/${ticket.id}`)).body
    expect(attachment).toEqual({ id: ticket.id, name: 'trace.txt', type: 'text/plain', size: bytes.byteLength })
    expect((await SELF.fetch(`${BASE}/attachments/${ticket.id}`, { headers: { authorization: `Bearer ${reader}`, ...narrowed } })).status).toBe(404)

    await api(author, 'POST', '/messages', { channel: 'traces', text: 'the trace', attachments: [ticket.id] })
    const download = await SELF.fetch(`${BASE}/attachments/${ticket.id}`, { headers: { authorization: `Bearer ${reader}`, ...narrowed } })
    expect(download.status).toBe(200)
    expect((await download.arrayBuffer()).byteLength).toBe(bytes.byteLength)
  })

  it("refuses a direct upload's URL without its secret", async () => {
    const author = await tokenFor(42, 'cat')
    const ticket = (await api(author, 'POST', '/attachments/uploads', { name: 'x.txt', type: 'text/plain', size: 3 })).body
    const forged = await SELF.fetch(`${BASE}/__bordeaux/uploads/${ticket.id}?t=nope`, { method: 'PUT', headers: ticket.headers, body: 'abc' })
    expect(forged.status).toBe(404)
  })

  describe('in parts, as a video player seeks', () => {
    const TEXT = '0123456789'
    const upload = async (token: string) => {
      const sent = await SELF.fetch(`${BASE}/attachments`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'video/mp4', 'x-board-filename': 'clip.mp4' }, body: TEXT })
      return ((await sent.json()) as { attachment: { id: string } }).attachment.id
    }
    const download = (token: string, id: string, range?: string) => SELF.fetch(`${BASE}/attachments/${id}`, { headers: { authorization: `Bearer ${token}`, ...(range ? { range } : {}) } })

    it.each([
      ['a part', 'bytes=0-1', '01', 'bytes 0-1/10'],
      ['from a byte to the end', 'bytes=5-', '56789', 'bytes 5-9/10'],
      ['the last bytes', 'bytes=-3', '789', 'bytes 7-9/10'],
      ['a part that runs past the end', 'bytes=8-99', '89', 'bytes 8-9/10'],
    ])('answers 206 with %s', async (_, range, text, contentRange) => {
      const token = await tokenFor(43, 'dot')
      const part = await download(token, await upload(token), range)
      expect(part.status).toBe(206)
      expect(Object.fromEntries(['content-range', 'content-length', 'accept-ranges', 'content-type'].map((name) => [name, part.headers.get(name)]))).toEqual({
        'content-range': contentRange,
        'content-length': String(text.length),
        'accept-ranges': 'bytes',
        'content-type': 'video/mp4',
      })
      expect(await part.text()).toBe(text)
    })

    it('answers 416 with the size for a range past the end', async () => {
      const token = await tokenFor(43, 'dot')
      const past = await download(token, await upload(token), 'bytes=10-')
      expect([past.status, past.headers.get('content-range')]).toEqual([416, 'bytes */10'])
      expect(await past.json()).toMatchObject({ error: { code: 'range_not_satisfiable' } })
    })

    it.each([undefined, 'bytes=0-1,4-5', 'lines=0-1'])('answers the whole file, and says it takes ranges, for Range: %s', async (range) => {
      const token = await tokenFor(43, 'dot')
      const whole = await download(token, await upload(token), range)
      expect([whole.status, whole.headers.get('accept-ranges'), whole.headers.get('content-range')]).toEqual([200, 'bytes', null])
      expect(await whole.text()).toBe(TEXT)
    })

    it('reads only the part from storage', async () => {
      const token = await tokenFor(43, 'dot')
      const id = await upload(token)
      const bucket = Object.getPrototypeOf(env.FILES) as R2Bucket
      const get = vi.spyOn(bucket, 'get')
      try {
        await (await download(token, id, 'bytes=2-4')).text()
        await (await download(token, id, 'bytes=10-')).text()
        expect(get.mock.calls.map(([, options]) => options)).toEqual([{ range: { offset: 2, length: 3 } }])
      } finally {
        get.mockRestore()
      }
    })

    it('refuses a part of a file its caller may not read, as it does the whole', async () => {
      const id = await upload(await tokenFor(43, 'dot'))
      const narrowed = { authorization: `Bearer ${await tokenFor(44, 'eli')}`, 'x-board-can': 'elsewhere=read' }
      for (const range of ['bytes=0-1', 'bytes=10-']) expect((await SELF.fetch(`${BASE}/attachments/${id}`, { headers: { ...narrowed, range } })).status).toBe(404)
    })
  })
})
