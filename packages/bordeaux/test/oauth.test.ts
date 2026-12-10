import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { BASE, tokenFor } from './helpers.ts'

const MCP = `${BASE}/mcp`
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback'

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')

async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  return { verifier, challenge }
}

async function register(redirects: string[] = [CLAUDE], name = 'Claude') {
  const response = await SELF.fetch(`${BASE}/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: redirects, client_name: name, token_endpoint_auth_method: 'client_secret_post' }) })
  return { status: response.status, body: (await response.json()) as any }
}

const authorizeUrl = (params: Record<string, string>) => `${BASE}/auth/authorize?${new URLSearchParams({ response_type: 'code', code_challenge_method: 'S256', resource: MCP, state: 'xyz', ...params })}`

/** The consent page as the person's browser gets it: the page, its cookie, and the request it names. */
async function consentPage(url: string) {
  const response = await SELF.fetch(url, { redirect: 'manual' })
  const html = await response.text()
  return { response, html, cookie: response.headers.getSetCookie().map((set) => set.split(';')[0]).join('; '), request: /name="request" value="([0-9a-f]+)"/.exec(html)?.[1] ?? '' }
}

/** The person's answer on that page. */
const answer = (cookie: string, request: string, decision: string, id = '1', origin = BASE) =>
  SELF.fetch(`${BASE}/auth/authorize`, { method: 'POST', redirect: 'manual', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ request, decision, id }) })

const token = async (params: Record<string, string>) => {
  const response = await SELF.fetch(`${BASE}/auth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) })
  return { status: response.status, body: (await response.json()) as any }
}

async function rpc(access: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const response = await SELF.fetch(MCP, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${access}`, ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  return { status: response.status, body: (await response.json().catch(() => null)) as any }
}

/** A client signing a person in, start to finish: what the client ends up with. */
async function signIn(clientId: string, redirect: string, person: string) {
  const { verifier, challenge } = await pkce()
  const { cookie, request } = await consentPage(authorizeUrl({ client_id: clientId, redirect_uri: redirect, code_challenge: challenge }))
  const back = new URL((await answer(cookie, request, 'allow', person)).headers.get('location')!)
  return token({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: verifier, client_id: clientId, redirect_uri: redirect, resource: MCP })
}

describe("the MCP server's OAuth sign-in (spec 10)", () => {
  it('points a client with no token at its metadata, and the metadata at the issuer', async () => {
    const refused = await SELF.fetch(MCP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(refused.status).toBe(401)
    expect(refused.headers.get('www-authenticate')).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`)

    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const resource = await SELF.fetch(`${BASE}${path}`)
      expect(resource.status).toBe(200)
      expect(await resource.json()).toMatchObject({ resource: MCP, authorization_servers: [BASE] })
    }
    const server = (await (await SELF.fetch(`${BASE}/.well-known/oauth-authorization-server`)).json()) as any
    expect(server).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/auth/authorize`,
      token_endpoint: `${BASE}/auth/token`,
      registration_endpoint: `${BASE}/auth/register`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    })
  })

  it('registers a client, signs the person in, and its token reaches the tools as them', async () => {
    const { status, body: client } = await register()
    expect(status).toBe(201)
    // Public, whatever it asked for: PKCE proves it, not a secret.
    expect(client).toMatchObject({ redirect_uris: [CLAUDE], token_endpoint_auth_method: 'none' })
    expect(client.client_secret).toBeUndefined()

    const { verifier, challenge } = await pkce()
    const shown = await consentPage(authorizeUrl({ client_id: client.client_id, redirect_uri: CLAUDE, code_challenge: challenge }))
    expect(shown.response.status).toBe(200)
    expect(shown.response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(shown.html).toContain('Claude')
    expect(shown.html).toContain('claude.ai')
    expect(shown.html).toContain('registered itself')

    const allowed = await answer(shown.cookie, shown.request, 'allow', '611')
    expect(allowed.status).toBe(302)
    const back = new URL(allowed.headers.get('location')!)
    expect(`${back.origin}${back.pathname}`).toBe(CLAUDE)
    expect(back.searchParams.get('state')).toBe('xyz')
    expect(back.searchParams.get('iss')).toBe(BASE)
    const code = back.searchParams.get('code')!

    const exchange = { grant_type: 'authorization_code', code, client_id: client.client_id, redirect_uri: CLAUDE, resource: MCP }
    expect((await token({ ...exchange, code_verifier: 'x'.repeat(43) })).body.error).toBe('invalid_grant')
    // A wrong verifier spent the code: a code is good once, whatever happens.
    const again = await signIn(client.client_id, CLAUDE, '611')
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600 })
    expect((await token({ ...exchange, code_verifier: verifier })).body.error).toBe('invalid_grant')

    const me = await rpc(again.body.access_token, 'tools/call', { name: 'get_board_identity', arguments: {} })
    expect(me.status).toBe(200)
    expect(JSON.stringify(me.body.result.structuredContent)).toContain('bordeaux:user:611')

    // Any page may call the server with a token, and read the challenge when it has none.
    expect((await rpc(again.body.access_token, 'tools/list', {}, { origin: 'https://claude.ai' })).status).toBe(200)
    const tokenless = await SELF.fetch(MCP, { method: 'POST', headers: { origin: 'https://claude.ai', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })
    expect(tokenless.status).toBe(401)
    expect(tokenless.headers.get('access-control-expose-headers')).toBe('www-authenticate')
    expect(tokenless.headers.get('www-authenticate')).toContain('resource_metadata=')
    const preflight = await SELF.fetch(MCP, { method: 'OPTIONS', headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type' } })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-headers')).toContain('authorization')
    const fromPage = await SELF.fetch(MCP, { method: 'POST', headers: { origin: 'https://claude.ai', authorization: `Bearer ${again.body.access_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })
    expect(fromPage.headers.get('access-control-allow-origin')).toBe('*')
  })

  it("renews only for its own client, and only for the MCP server", async () => {
    const { body: client } = await register()
    const first = await signIn(client.client_id, CLAUDE, '612')
    const refresh = (params: Record<string, string>) => token({ grant_type: 'refresh_token', ...params })

    const renewed = await refresh({ refresh_token: first.body.refresh_token, client_id: client.client_id })
    expect(renewed.status).toBe(200)
    expect((await rpc(renewed.body.access_token, 'tools/list')).status).toBe(200)
    // Rotated: the old refresh token is spent.
    expect((await refresh({ refresh_token: first.body.refresh_token, client_id: client.client_id })).body.error).toBe('invalid_grant')

    const other = await signIn(client.client_id, CLAUDE, '613')
    expect((await refresh({ refresh_token: other.body.refresh_token, client_id: 'bxc_' + '0'.repeat(32) })).body.error).toBe('invalid_grant')
    expect((await refresh({ refresh_token: other.body.refresh_token })).body.error).toBe('invalid_grant')
    expect((await refresh({ refresh_token: other.body.refresh_token, client_id: client.client_id, resource: BASE })).body.error).toBe('invalid_target')
    // None of those spent it: its own client still renews with it.
    expect((await refresh({ refresh_token: other.body.refresh_token, client_id: client.client_id })).status).toBe(200)
  })

  it('takes a client by its metadata document, with a loopback redirect on any port', async () => {
    const id = 'https://client.test/client.json'
    const shown = await consentPage(authorizeUrl({ client_id: id, redirect_uri: 'http://localhost:43117/callback', code_challenge: (await pkce()).challenge }))
    expect(shown.response.status).toBe(200)
    expect(shown.html).toContain('Test Code')
    expect(shown.html).toContain('runs on your computer')

    const signed = await signIn(id, 'http://127.0.0.1:5999/callback', '614')
    expect(signed.status).toBe(200)
    expect((await rpc(signed.body.access_token, 'tools/list')).status).toBe(200)

    // A document that names another client_id isn't that client's.
    const forged = await consentPage(authorizeUrl({ client_id: 'https://client.test/forged.json', redirect_uri: 'https://elsewhere.test/cb', code_challenge: (await pkce()).challenge }))
    expect(forged.response.status).toBe(400)
    const empty = await consentPage(authorizeUrl({ client_id: 'https://client.test/null.json', redirect_uri: 'https://elsewhere.test/cb', code_challenge: (await pkce()).challenge }))
    expect(empty.response.status).toBe(400)
  })

  it('never sends a code to a redirect the client didn’t list, and asks for PKCE', async () => {
    const { body: client } = await register()
    const elsewhere = await SELF.fetch(authorizeUrl({ client_id: client.client_id, redirect_uri: 'https://evil.test/cb', code_challenge: (await pkce()).challenge }), { redirect: 'manual' })
    expect(elsewhere.status).toBe(400)
    expect(elsewhere.headers.get('location')).toBeNull()

    // A client that registered itself gets a page for a bad request, so the board never forwards a stranger's link.
    const plain = await SELF.fetch(authorizeUrl({ client_id: client.client_id, redirect_uri: CLAUDE, code_challenge: 'short', code_challenge_method: 'plain' }), { redirect: 'manual' })
    expect(plain.status).toBe(400)
    expect(plain.headers.get('location')).toBeNull()
    expect(await plain.text()).toContain('invalid_request')

    // A client named by its metadata document is told, at its own redirect.
    const known = { client_id: 'https://client.test/client.json', redirect_uri: 'http://localhost:4000/callback' }
    const target = await SELF.fetch(authorizeUrl({ ...known, code_challenge: (await pkce()).challenge, resource: BASE }), { redirect: 'manual' })
    expect(new URL(target.headers.get('location')!).searchParams.get('error')).toBe('invalid_target')
    const unplain = await SELF.fetch(authorizeUrl({ ...known, code_challenge: 'short', code_challenge_method: 'plain' }), { redirect: 'manual' })
    expect(new URL(unplain.headers.get('location')!).searchParams.get('error')).toBe('invalid_request')

    expect((await register(['http://evil.test/cb'])).status).toBe(400)
    expect((await register(['javascript:alert(1)'])).status).toBe(400)
  })

  it('takes the consent only from its own page, in the browser it was shown in, once', async () => {
    // A token request naming the consent as a code doesn't spend it.
    {
      const { body: client } = await register()
      const shown = await consentPage(authorizeUrl({ client_id: client.client_id, redirect_uri: CLAUDE, code_challenge: (await pkce()).challenge }))
      expect((await token({ grant_type: 'authorization_code', code: shown.request, code_verifier: 'x'.repeat(43), client_id: client.client_id, redirect_uri: CLAUDE })).body.error).toBe('invalid_grant')
      expect((await answer(shown.cookie, shown.request, 'allow')).status).toBe(302)
    }

    const { body: client } = await register()
    const url = authorizeUrl({ client_id: client.client_id, redirect_uri: CLAUDE, code_challenge: (await pkce()).challenge })

    const shown = await consentPage(url)
    expect((await answer(shown.cookie, shown.request, 'allow', '1', 'https://evil.test')).status).toBe(403)
    expect((await answer('', shown.request, 'allow')).status).toBe(400)

    const denied = await answer(shown.cookie, shown.request, 'deny')
    expect(new URL(denied.headers.get('location')!).searchParams.get('error')).toBe('access_denied')
    expect((await answer(shown.cookie, shown.request, 'allow')).status).toBe(400)
  })

  it("keeps bdx's bearer tokens working beside it", async () => {
    expect((await rpc(await tokenFor(615, 'kay', MCP), 'tools/list')).status).toBe(200)
  })
})
