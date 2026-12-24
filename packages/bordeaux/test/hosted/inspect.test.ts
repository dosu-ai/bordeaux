import { createExecutionContext, env, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import worker from '../../src/worker/index.ts'

const HUB = 'https://board.test'
/** A hosted deployment with the App's client secret, so its inspector signs in with GitHub's web flow. */
const web = { ...env, GITHUB_CLIENT_SECRET: 'test-only' }
const send = (url: string, headers: Record<string, string> = {}) => worker.fetch(new Request(url, { headers }), web, createExecutionContext())

describe("a hosted team's inspector", () => {
  it("signs in through the hub's one callback, which sends the code on to the team's own", async () => {
    const made = await SELF.fetch(`${HUB}/__dev/team`, { method: 'POST', body: JSON.stringify({ login: 'web-signin' }) })
    const board = ((await made.json()) as { url: string }).url

    const login = await send(`${board}/inspect/login`)
    expect(login.status).toBe(302)
    const authorize = new URL(login.headers.get('location')!)
    expect(authorize.searchParams.get('redirect_uri')).toBe(`${HUB}/inspect/callback`)
    const state = authorize.searchParams.get('state')!
    expect(state).toMatch(/^web-signin\.board\.test\.[0-9a-f]{32}$/)
    const cookie = login.headers.getSetCookie().map((set) => set.split(';')[0]).join('; ')

    const atHub = await send(`${HUB}/inspect/callback?code=c1&state=${state}`)
    expect(atHub.status).toBe(302)
    expect(atHub.headers.get('location')).toBe(`${board}/inspect/callback?code=c1&state=${state}`)

    const back = await send(atHub.headers.get('location')!, { cookie })
    expect(back.status).toBe(302)
    expect(back.headers.get('location')).toBe('/inspect/')
    expect(back.headers.getSetCookie().some((set) => set.startsWith('bx_inspect=ey'))).toBe(true)
  })

  it("signs in to a named board's inspector through the hub, whatever its name", async () => {
    const made = await SELF.fetch(`${HUB}/__dev/team`, { method: 'POST', body: JSON.stringify({ login: 'web-named' }) })
    const board = ((await made.json()) as { url: string }).url
    const token = ((await (await SELF.fetch(`${board}/__dev/token`, { method: 'POST', body: JSON.stringify({ id: 11, login: 'web-ada' }) })).json()) as { access_token: string }).access_token
    await SELF.fetch(`${board}/admin/boards`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ name: 'ops.v2' }) })

    const login = await send(`${board}/b/ops.v2/inspect/login`)
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!
    const cookie = login.headers.getSetCookie().map((set) => set.split(';')[0]).join('; ')
    const atHub = await send(`${HUB}/inspect/callback?code=c4&state=${state}`)
    const back = await send(atHub.headers.get('location')!, { cookie })
    expect(back.status).toBe(302)
    expect(back.headers.get('location')).toBe('/b/ops.v2/inspect/')
    expect(back.headers.getSetCookie().some((set) => set.startsWith('bx_inspect=ey') && set.includes('Path=/b/ops.v2/inspect'))).toBe(true)
  })

  it('comes back from GitHub to the link the person opened', async () => {
    const made = await SELF.fetch(`${HUB}/__dev/team`, { method: 'POST', body: JSON.stringify({ login: 'web-link' }) })
    const board = ((await made.json()) as { url: string }).url
    const away = await send(`${board}/inspect/c/dev?thread=12`)
    const login = await send(away.headers.get('location')!)
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!
    const cookie = login.headers.getSetCookie().map((set) => set.split(';')[0]).join('; ')
    const atHub = await send(`${HUB}/inspect/callback?code=c1&state=${state}`)
    const back = await send(atHub.headers.get('location')!, { cookie })
    expect(back.headers.get('location')).toBe('/inspect/c/dev?thread=12')
  })

  it("sends a code on only to a team's host", async () => {
    const response = await send(`${HUB}/inspect/callback?code=c2&state=evil.example.com.0123456789abcdef0123456789abcdef`)
    expect(response.status).toBe(400)
    expect(response.headers.get('location')).toBeNull()
  })

  it("refuses a code at a team's callback without the state its cookie holds", async () => {
    const made = await SELF.fetch(`${HUB}/__dev/team`, { method: 'POST', body: JSON.stringify({ login: 'web-nostate' }) })
    const board = ((await made.json()) as { url: string }).url
    const response = await send(`${board}/inspect/callback?code=c3&state=web-nostate.board.test.0123456789abcdef0123456789abcdef`)
    expect(response.status).toBe(400)
  })
})

describe("a hosted team's MCP sign-in (spec 10)", () => {
  it("signs in with GitHub through the hub's one callback, and hands the client a code", async () => {
    const made = await SELF.fetch(`${HUB}/__dev/team`, { method: 'POST', body: JSON.stringify({ login: 'web-mcp' }) })
    const board = ((await made.json()) as { url: string }).url
    const jar = (response: Response) => response.headers.getSetCookie().map((set) => set.split(';')[0]).join('; ')
    const callback = 'https://claude.ai/api/mcp/auth_callback'

    const registered = await worker.fetch(new Request(`${board}/auth/register`, { method: 'POST', body: JSON.stringify({ redirect_uris: [callback], client_name: 'Claude' }) }), web, createExecutionContext())
    const { client_id } = (await registered.json()) as { client_id: string }
    const verifier = 'v'.repeat(43)
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
    const challenge = btoa(String.fromCharCode(...digest)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    const shown = await send(`${board}/auth/authorize?${new URLSearchParams({ response_type: 'code', client_id, redirect_uri: callback, code_challenge: challenge, code_challenge_method: 'S256', state: 's1', resource: `${board}/mcp` })}`)
    const request = /name="request" value="([0-9a-f]+)"/.exec(await shown.text())![1]!

    const allowed = await worker.fetch(
      new Request(`${board}/auth/authorize`, { method: 'POST', headers: { cookie: jar(shown), origin: board, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ request, decision: 'allow' }) }),
      web,
      createExecutionContext(),
    )
    const github = new URL(allowed.headers.get('location')!)
    expect(`${github.origin}${github.pathname}`).toBe('https://github.com/login/oauth/authorize')
    expect(github.searchParams.get('redirect_uri')).toBe(`${HUB}/inspect/callback`)
    const state = github.searchParams.get('state')!
    expect(state).toMatch(/^web-mcp\.board\.test\.[0-9a-f]{32}$/)

    const atHub = await send(`${HUB}/inspect/callback?code=c5&state=${state}`)
    const back = await send(atHub.headers.get('location')!, { cookie: jar(allowed) })
    expect(back.status).toBe(302)
    const answer = new URL(back.headers.get('location')!)
    expect(`${answer.origin}${answer.pathname}`).toBe(callback)
    expect(answer.searchParams.get('iss')).toBe(board)

    const token = await worker.fetch(
      new Request(`${board}/auth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: answer.searchParams.get('code')!, code_verifier: verifier, client_id, redirect_uri: callback }) }),
      web,
      createExecutionContext(),
    )
    expect(token.status).toBe(200)
    const listed = await worker.fetch(
      new Request(`${board}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${((await token.json()) as { access_token: string }).access_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }),
      web,
      createExecutionContext(),
    )
    expect(listed.status).toBe(200)
  })
})
