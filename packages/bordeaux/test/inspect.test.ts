import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import upstream from '@vercel/board/package.json' with { type: 'json' }
import { api, BASE, tokenFor } from './helpers.ts'

/** The cookies a response sets, as a browser would send them back. */
const jar = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((set) => set.split(';')[0])
    .join('; ')

const page = (cookie: string, path: string, init: RequestInit = {}) =>
  SELF.fetch(`${BASE}${path}`, { redirect: 'manual', ...init, headers: { cookie, 'x-inspect-token': 'page', 'sec-fetch-site': 'same-origin', ...init.headers } })

describe('the hosted inspector', () => {
  it('signs a person in, serves upstream’s page, and proxies the board as them', async () => {
    const away = await SELF.fetch(`${BASE}/inspect/`, { redirect: 'manual' })
    expect(away.status).toBe(302)
    expect(away.headers.get('location')).toBe(`${BASE}/inspect/login`)

    // A local board with no GitHub App signs in as a made-up person.
    const login = await SELF.fetch(`${BASE}/inspect/login?id=97&login=ines`, { redirect: 'manual' })
    expect(login.status).toBe(302)
    expect(login.headers.getSetCookie().every((set) => set.includes('Path=/inspect') && set.includes('HttpOnly'))).toBe(true)
    const cookie = jar(login)

    const html = await SELF.fetch(`${BASE}/inspect/`, { headers: { cookie } })
    expect(html.status).toBe(200)
    expect(html.headers.get('content-security-policy')).toContain("script-src 'self'")
    const shell = await html.text()
    expect(shell).toContain('<meta name="inspect-base" content="/inspect">')
    expect(shell).not.toContain('inspect-named')
    // The script's URL names the installed upstream's version, so a cached app.js of the last pin is never served.
    expect(shell).toContain(`/app.js?v=${upstream.version}"`)

    const app = await SELF.fetch(`${BASE}/inspect/app.js?v=${upstream.version}`)
    expect(app.status).toBe(200)
    expect(app.headers.get('content-type')).toContain('javascript')
    expect((await app.text()).length).toBeGreaterThan(100_000)

    const me = await page(cookie, '/inspect/board/me')
    expect(await me.json()).toMatchObject({ principal: 'bordeaux:user:97', handle: 'ines' })
    const posted = await page(cookie, '/inspect/board/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({ channel: 'inspected', text: 'from the page' }),
    })
    expect(posted.status).toBe(201)
    expect(((await posted.json()) as any).message.by.principal).toBe('bordeaux:user:97')
  })

  it('opens a link to a task, signing in on the way', async () => {
    const link = '/inspect/c/dev/web?thread=12'
    const away = await SELF.fetch(`${BASE}${link}`, { redirect: 'manual' })
    expect(away.status).toBe(302)
    const signIn = new URL(away.headers.get('location')!)
    expect(signIn.pathname).toBe('/inspect/login')
    signIn.searchParams.set('id', '96')
    const login = await SELF.fetch(signIn, { redirect: 'manual' })
    expect(login.headers.get('location')).toBe(`${BASE}${link}`)

    const opened = await SELF.fetch(`${BASE}${link}`, { redirect: 'manual', headers: { cookie: jar(login) } })
    expect(opened.status).toBe(200)
    expect(await opened.text()).toContain('<meta name="inspect-base" content="/inspect">')
  })

  it("signs in only to its own page's paths", async () => {
    for (const to of ['https://elsewhere.test/', '//elsewhere.test/', '/../..//elsewhere.test/', '/%2e%2e/admin/boards', '/..\\..\\/elsewhere.test']) {
      const login = await SELF.fetch(`${BASE}/inspect/login?${new URLSearchParams({ id: '96', to })}`, { redirect: 'manual' })
      const at = new URL(login.headers.get('location')!)
      expect(at.origin, to).toBe(BASE)
      expect(at.pathname, to).toMatch(/^\/inspect\//)
    }
  })

  it('starts at the page when a sign-in would return to a path that isn’t it', async () => {
    const landed = async (to: string) => (await SELF.fetch(`${BASE}/inspect/login?${new URLSearchParams({ id: '96', to })}`, { redirect: 'manual' })).headers.get('location')
    for (const to of ['/board', '/board/me', '/login', '/login?to=/c/dev', '/logout', '/app.js', '/callback?code=c&state=s', '/c/../board/me']) expect(await landed(to), to).toBe(`${BASE}/inspect/`)
    for (const to of ['/c/login', '/boards', '/c/board/me?thread=1']) expect(await landed(to), to).toBe(`${BASE}/inspect${to}`)
  })

  it('keeps a person signed in when opening the page renews their sign-in', async () => {
    const login = await SELF.fetch(`${BASE}/inspect/login?id=95&login=rena`, { redirect: 'manual' })
    // Their access token has expired: only the refresh cookie is left.
    const refresh = jar(login).split('; ').find((one) => one.startsWith('bx_inspect_refresh='))!
    const opened = await SELF.fetch(`${BASE}/inspect/c/dev?thread=1`, { redirect: 'manual', headers: { cookie: refresh } })
    expect(opened.status).toBe(200)
    expect(opened.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(opened.headers.getSetCookie().map((set) => set.split('=')[0]).sort()).toEqual(['bx_inspect', 'bx_inspect_refresh'])
    const cookie = jar(opened)
    expect(cookie).not.toContain(refresh)
    expect(await (await page(cookie, '/inspect/board/me')).json()).toMatchObject({ principal: 'bordeaux:user:95' })
    // The new refresh cookie works in its turn.
    const again = await SELF.fetch(`${BASE}/inspect/`, { redirect: 'manual', headers: { cookie: cookie.split('; ').find((one) => one.startsWith('bx_inspect_refresh='))! } })
    expect(again.status).toBe(200)
  })

  it("answers only its own page, and only someone signed in", async () => {
    const cookie = jar(await SELF.fetch(`${BASE}/inspect/login?id=98`, { redirect: 'manual' }))
    expect((await page(cookie, '/inspect/board/me', { headers: { 'x-inspect-token': 'other' } })).status).toBe(403)
    expect((await page(cookie, '/inspect/board/me', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    // A write must carry this origin.
    const write = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'x', text: 'no' }) }
    expect((await page(cookie, '/inspect/board/messages', write)).status).toBe(403)
    // Climbing out of the proxy reaches the page, never the board's admin routes, however it's written.
    const climbed = await page(cookie, '/inspect/board/../admin/boards')
    expect(climbed.headers.get('content-type')).toContain('text/html')
    expect((await page(cookie, '/inspect/board/..%2fadmin/boards')).status).toBe(400)
    expect((await page('', '/inspect/board/me')).status).toBe(401)
    // Signing out is a POST from this page: a link or another site can't do it.
    const shown = await SELF.fetch(`${BASE}/inspect/logout`, { headers: { cookie } })
    expect(shown.headers.getSetCookie()).toEqual([])
    expect(await shown.text()).toContain('<form method="post">')
    // A no-referrer page's form posts `Origin: null`, which is refused.
    expect(shown.headers.get('referrer-policy')).toBe('same-origin')
    expect((await SELF.fetch(`${BASE}/inspect/logout`, { method: 'POST', headers: { cookie, origin: 'null' } })).status).toBe(403)
    expect((await SELF.fetch(`${BASE}/inspect/logout`, { method: 'POST', headers: { cookie, origin: 'https://elsewhere.test' } })).status).toBe(403)
    const out = await SELF.fetch(`${BASE}/inspect/logout`, { method: 'POST', headers: { cookie, origin: BASE } })
    expect(out.headers.getSetCookie().every((set) => set.includes('Max-Age=0'))).toBe(true)
  })

  it('hands on the part of a file a range asks for', async () => {
    const cookie = jar(await SELF.fetch(`${BASE}/inspect/login?id=94&login=vi`, { redirect: 'manual' }))
    const sent = await page(cookie, '/inspect/board/attachments', { method: 'POST', headers: { 'content-type': 'video/mp4', 'x-board-filename': 'clip.mp4', origin: BASE }, body: '0123456789' })
    const { attachment } = (await sent.json()) as { attachment: { id: string } }
    const part = await page(cookie, `/inspect/board/attachments/${attachment.id}`, { headers: { range: 'bytes=5-' } })
    expect([part.status, part.headers.get('content-range'), part.headers.get('content-length'), part.headers.get('accept-ranges')]).toEqual([206, 'bytes 5-9/10', '5', 'bytes'])
    expect(await part.text()).toBe('56789')
    const past = await page(cookie, `/inspect/board/attachments/${attachment.id}`, { headers: { range: 'bytes=10-' } })
    expect([past.status, past.headers.get('content-range')]).toEqual([416, 'bytes */10'])
  })

  it('serves a named board at /b/<name>/inspect, with tokens made out to that board', async () => {
    await api(await tokenFor(99, 'olu'), 'POST', '/admin/boards', { name: 'eng' })
    const login = await SELF.fetch(`${BASE}/b/eng/inspect/login?id=99&login=olu`, { redirect: 'manual' })
    expect(login.headers.getSetCookie()[0]).toContain('Path=/b/eng/inspect')
    const cookie = jar(login)
    expect(await (await page(cookie, '/b/eng/inspect/board/')).json()).toMatchObject({ url: `${BASE}/b/eng` })
    expect((await page(cookie, '/b/eng/inspect/board/me')).status).toBe(200)
    // One path per board, as its cookies are.
    const mixed = await SELF.fetch(`${BASE}/b/Eng/inspect/`, { redirect: 'manual' })
    expect(mixed.status).toBe(301)
    expect(mixed.headers.get('location')).toBe(`${BASE}/b/eng/inspect/`)
  })
})
