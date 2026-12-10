import { env, SELF } from 'cloudflare:test'
import { decodeJwt, importJWK, SignJWT, type JWTPayload } from 'jose'
import { describe, expect, it } from 'vitest'
import { directory } from '../src/worker/auth.ts'
import { broker, RECHECK_MS } from '../src/worker/broker.ts'
import { envTeam } from '../src/worker/team.ts'
import { api, BASE, tokenFor } from './helpers.ts'
import { CLAUDE_CLIENT, ISSUER, KEY, LIAR_ISSUER, OTHER_ISSUER, STRANGER_KEY } from './issuer.ts'

const MCP = `${BASE}/mcp`
const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer'

/** An identity assertion as a Claude organization signs one, with `claims` over the usual ones. */
async function assertion(claims: JWTPayload = {}, { key = KEY, typ = 'oauth-id-jag+jwt' }: { key?: typeof KEY; typ?: string } = {}) {
  const now = Math.floor(Date.now() / 1000)
  const payload = { iss: ISSUER, sub: 'opaque-sub', email: 'ada@acme.dev', aud: [BASE], client_id: CLAUDE_CLIENT, resource: MCP, iat: now, exp: now + 45, jti: crypto.randomUUID(), ...claims }
  return new SignJWT(payload).setProtectedHeader({ alg: 'ES256', kid: 'test', typ }).sign(await importJWK(key, 'ES256'))
}

/** Claude's request at the token endpoint. */
async function exchange(signed: string, params: Record<string, string> = {}) {
  const response = await SELF.fetch(`${BASE}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: JWT_BEARER, assertion: signed, client_id: CLAUDE_CLIENT, resource: MCP, ...params }),
  })
  return { status: response.status, body: (await response.json()) as any }
}

/** A board that trusts ISSUER, and Ada, who signed in once with ada@acme.dev verified on GitHub. */
async function setUp() {
  const owner = ((await (await SELF.fetch(`${BASE}/__dev/token`, { method: 'POST', body: JSON.stringify({ id: 1, login: 'owner', owner: true }) })).json()) as { access_token: string }).access_token
  expect((await api(owner, 'POST', '/admin/trusted-issuers', { issuer: ISSUER })).status).toBe(200)
  await SELF.fetch(`${BASE}/__dev/token`, { method: 'POST', body: JSON.stringify({ id: 801, login: 'ada', emails: ['Ada@Acme.dev', 'ada@home.test'] }) })
  return owner
}

async function identity(access: string) {
  const response = await SELF.fetch(MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${access}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_board_identity', arguments: {} } }),
  })
  return JSON.stringify(((await response.json()) as any).result.structuredContent)
}

describe('auto-connect: an identity assertion for the MCP server (spec 10)', () => {
  it('advertises the JWT bearer grant', async () => {
    const server = (await (await SELF.fetch(`${BASE}/.well-known/oauth-authorization-server`)).json()) as any
    expect(server.grant_types_supported).toContain(JWT_BEARER)
  })

  it("trades a trusted organization's assertion for an hour's token, with no refresh token, as the member it names", async () => {
    await setUp()
    const traded = await exchange(await assertion())
    expect(traded.status).toBe(200)
    expect(traded.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600 })
    expect(traded.body.refresh_token).toBeUndefined()
    expect(await identity(traded.body.access_token)).toContain('bordeaux:user:801')

    // Claude leaves `resource` out when the organization's identity provider can't pass it on.
    const bare = await assertion({ resource: undefined })
    const withoutResource = await SELF.fetch(`${BASE}/auth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: JWT_BEARER, assertion: bare, client_id: CLAUDE_CLIENT }) })
    expect(withoutResource.status).toBe(200)
    // Any address GitHub verified for them, in any letter case.
    expect((await exchange(await assertion({ email: 'ADA@home.test' }))).status).toBe(200)
    // The MCP server's URL as RFC 8707 compares it, trailing slash and all; never another board's.
    expect((await exchange(await assertion(), { resource: `${MCP}/` })).status).toBe(200)
    expect((await exchange(await assertion(), { audience: BASE })).body.error).toBe('invalid_target')
  })

  it("finds a member by the addresses GitHub verified for them when they signed in, and only those", async () => {
    await setUp()
    // GitHub, faked at the process boundary: a member signing in with the device flow (`bdx login`).
    const github = (emails: Response, role: string) =>
      (async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gho_secret' })
        if (url === 'https://api.github.com/user') return Response.json({ id: 803, login: 'cleo' })
        if (url === 'https://api.github.com/user/memberships/orgs/acme') return Response.json({ state: 'active', role })
        if (url === 'https://api.github.com/user/emails?per_page=100&page=1') return emails
        if (url === 'https://api.github.com/user/emails?per_page=100&page=2') return Response.json([{ email: 'cleo@page2.test', verified: true }])
        return new Response('unexpected', { status: 500 })
      }) as typeof fetch
    const signIn = (emails: Response, role = 'member') =>
      broker(new Request(`${BASE}/auth/token`, { method: 'POST', body: JSON.stringify({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: 'dc' }) }), env, envTeam(env), github(emails, role))

    // A full first page sends the board on to the next.
    const listed = [{ email: 'cleo@acme.dev', verified: true, primary: true }, { email: 'cleo@unverified.test', verified: false, primary: false }, ...Array.from({ length: 98 }, (_, at) => ({ email: `cleo+${at}@acme.dev`, verified: false }))]
    // Signed in first as an org owner, then again as a member.
    expect((await signIn(Response.json(listed), 'admin')).status).toBe(200)
    const asOwner = await exchange(await assertion({ email: 'cleo@acme.dev' }))
    expect(decodeJwt(asOwner.body.access_token).owner).toBe(true)
    expect((await exchange(await assertion({ email: 'cleo@page2.test' }))).status).toBe(200)
    expect((await exchange(await assertion({ email: 'cleo@unverified.test' }))).body.error).toBe('access_denied')

    // An App without the "Email addresses" permission still signs people in, and keeps what it had.
    expect((await signIn(Response.json({ message: 'Resource not accessible by integration' }, { status: 403 }))).status).toBe(200)
    const kept = await exchange(await assertion({ email: 'cleo@acme.dev' }))
    expect(kept.status).toBe(200)
    // What that sign-in found holds for the kept addresses: no longer an owner.
    expect(decodeJwt(kept.body.access_token).owner).toBeUndefined()
  })

  it('takes each assertion once', async () => {
    await setUp()
    const signed = await assertion()
    expect((await exchange(signed)).status).toBe(200)
    expect((await exchange(signed)).body).toMatchObject({ error: 'invalid_grant', error_description: 'that assertion was already used' })
  })

  it("refuses an issuer the team doesn't trust, even one a path away from a trusted one", async () => {
    await setUp()
    for (const iss of [OTHER_ISSUER, `${ISSUER}x`, `${ISSUER}/`]) {
      const refused = await exchange(await assertion({ iss }))
      expect(refused.status).toBe(400)
      expect(refused.body.error).toBe('invalid_grant')
      expect(refused.body.error_description).toContain("doesn't trust the issuer")
    }
  })

  it("refuses a signature that isn't the issuer's, and keys from a discovery document that names another issuer", async () => {
    const owner = await setUp()
    expect((await exchange(await assertion({}, { key: STRANGER_KEY }))).body.error).toBe('invalid_grant')
    await api(owner, 'POST', '/admin/trusted-issuers', { issuer: LIAR_ISSUER })
    const lied = await exchange(await assertion({ iss: LIAR_ISSUER }))
    expect(lied.body).toMatchObject({ error: 'invalid_grant', error_description: `${LIAR_ISSUER}'s discovery document names another issuer` })
    await api(owner, 'DELETE', `/admin/trusted-issuers?issuer=${encodeURIComponent(LIAR_ISSUER)}`)
  })

  it('refuses an assertion of another type, for another audience or client, out of date, or with no jti', async () => {
    await setUp()
    const now = Math.floor(Date.now() / 1000)
    const cases: [string, Promise<string>][] = [
      ['typ', assertion({}, { typ: 'JWT' })],
      ['aud', assertion({ aud: ['https://elsewhere.test'] })],
      ['aud', assertion({ aud: [BASE, 'https://elsewhere.test'] })],
      ['client_id', assertion({ client_id: 'https://client.test/client.json' })],
      ['exp', assertion({ iat: now - 600, exp: now - 300 })],
      ['iat', assertion({ iat: now + 600, exp: now + 645 })],
      ['jti', assertion({ jti: undefined })],
    ]
    for (const [claim, signed] of cases) {
      const refused = await exchange(await signed)
      expect(refused.status, claim).toBe(400)
      expect(refused.body.error, claim).toBe('invalid_grant')
    }
  })

  it('refuses a resource that is another server, in the assertion or the request', async () => {
    await setUp()
    expect((await exchange(await assertion({ resource: 'https://elsewhere.test/mcp' }))).body.error).toBe('invalid_target')
    expect((await exchange(await assertion({ resource: [MCP, 'https://elsewhere.test/mcp'] }))).body.error).toBe('invalid_target')
    expect((await exchange(await assertion(), { resource: `${BASE}/b/ops` })).body.error).toBe('invalid_target')
    // A trailing slash and the host's letter case don't make it another server.
    expect((await exchange(await assertion({ resource: `${MCP.replace('board.test', 'BOARD.test')}/` }))).status).toBe(200)
  })

  it('refuses an address no one signed in with, telling the admin why', async () => {
    await setUp()
    const refused = await exchange(await assertion({ email: 'grace@acme.dev' }))
    expect(refused.status).toBe(400)
    expect(refused.body.error).toBe('access_denied')
    expect(refused.body.error_description).toContain('grace@acme.dev')
    expect(refused.body.error_description).toContain('sign in once')
  })

  it("doesn't spend an assertion it refused: once the person signs in, the same one trades", async () => {
    await setUp()
    const signed = await assertion({ email: 'dora@acme.dev' })
    expect((await exchange(signed)).body.error).toBe('access_denied')
    await SELF.fetch(`${BASE}/__dev/token`, { method: 'POST', body: JSON.stringify({ id: 804, login: 'dora', emails: ['dora@acme.dev'] }) })
    expect((await exchange(signed)).status).toBe(200)
  })

  it("checks the member against the org again once their last check is 12 hours old, and can't without the board's GitHub App", async () => {
    await setUp()
    await directory(env, envTeam(env)).linkEmails({ id: '802', login: 'bob', owner: false, checkedAt: Date.now() - RECHECK_MS - 1000 }, ['bob@acme.dev'])
    const refused = await exchange(await assertion({ email: 'bob@acme.dev' }))
    expect(refused.body.error).toBe('invalid_grant')
    expect(refused.body.error_description).toContain('GitHub App')
  })

  it('stops taking an issuer once an owner removes it', async () => {
    const owner = await setUp()
    expect((await exchange(await assertion())).status).toBe(200)
    expect((await api(owner, 'DELETE', `/admin/trusted-issuers?issuer=${encodeURIComponent(ISSUER)}`)).body).toEqual({ issuer: ISSUER, removed: true })
    expect((await exchange(await assertion())).body.error).toBe('invalid_grant')
  })

  it("lists the team's issuers, and takes only a Claude organization's", async () => {
    const owner = await setUp()
    const listed = await api(owner, 'GET', '/admin/trusted-issuers')
    expect(listed.body).toMatchObject({ issuers: [{ issuer: ISSUER, by: 'bordeaux:user:1' }] })
    expect((await api(owner, 'POST', '/admin/trusted-issuers', { issuer: ISSUER })).body.added).toBe(false)
    for (const issuer of ['https://evil.test/issuers/iss_test', 'http://identity.anthropic.com/issuers/iss_test', 'https://identity.anthropic.com/issuers/a/b', 'https://identity.anthropic.com.evil.test/issuers/x'])
      expect((await api(owner, 'POST', '/admin/trusted-issuers', { issuer })).status, issuer).toBe(400)
    expect((await api(owner, 'POST', '/admin/trusted-issuers', null)).status).toBe(400)
    // Only an owner changes them, however much a token manages.
    const member = await tokenFor(2, 'member')
    expect((await api(member, 'GET', '/admin/trusted-issuers')).status).toBe(200)
    expect((await api(member, 'POST', '/admin/trusted-issuers', { issuer: OTHER_ISSUER })).status).toBe(403)
  })
})
