// MCP's sign-in (spec 10, "Signing in"): the team's Worker is its MCP server's OAuth 2.1
// authorization server, with the team's issuer. A client finds it from the server's metadata,
// names itself with a Client ID Metadata Document or registers (RFC 7591), and sends the person
// here; the person signs in with GitHub's web flow, as the inspector does, and the client trades
// the code for a token made out to `<team URL>/mcp` and a refresh token. No scopes: what the
// person may do is their grants on each board, which board() checks on every call.
import { readCapped } from '../upstream/server/routing.ts'
import { directory } from './auth.ts'
import { REFRESH_TTL_MS } from './broker.ts'
import type { Session } from './directory.ts'
import type { BordeauxEnv } from './env.ts'
import { sha256 } from '../engine/files.ts'
import { startSignIn, type SignedIn } from './signin.ts'
import { cookie, cookies, CORS, devPeople, escape, HEADERS, page, randomHex, redirect } from './web.ts'
import { Lru } from './lru.ts'
import { mcpAudience, type Team } from './team.ts'

const AUTHORIZE = '/auth/authorize'
const REGISTER = '/auth/register'
const TOKEN = '/auth/token'
/** RFC 9728's path for `<team URL>/mcp`, and the bare one clients try next. */
const RESOURCE_METADATA = '/.well-known/oauth-protected-resource/mcp'
const RESOURCE_METADATA_ROOT = '/.well-known/oauth-protected-resource'
const SERVER_METADATA = '/.well-known/oauth-authorization-server'
/** RFC 7523's grant, which auto-connect trades an identity assertion with (spec 10). */
export const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer'

/** How long a person has to consent. */
const CONSENT_MS = 10 * 60_000
/** How long a client has to trade its code. */
const CODE_MS = 60_000
/** A client's metadata document, and a registration's body. */
const METADATA_MAX = 5 * 1024
const REGISTRATION_MAX = 16 * 1024

const CONSENT_COOKIE = 'bx_mcp_consent'

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { ...HEADERS, ...CORS, ...headers } })
/** An OAuth error answer (RFC 6749 §5.2), for every route under `/auth/`. */
export const oauthError = (status: number, error: string, description: string, extra: Record<string, unknown> = {}) => json(status, { error, error_description: description, ...extra })
/** A CORS preflight's answer: it grants nothing, since no cookie rides with these routes. */
export const preflight = () => new Response(null, { status: 204, headers: CORS })

/** The discovery documents, or null for another path. */
export function metadata(request: Request, team: Team): Response | null {
  const { pathname } = new URL(request.url)
  if (pathname !== RESOURCE_METADATA && pathname !== RESOURCE_METADATA_ROOT && pathname !== SERVER_METADATA) return null
  if (request.method === 'OPTIONS') return preflight()
  if (request.method !== 'GET' && request.method !== 'HEAD') return oauthError(405, 'invalid_request', 'GET only')
  const cached = { 'cache-control': 'public, max-age=300' }
  if (pathname === SERVER_METADATA)
    return json(
      200,
      {
        issuer: team.url,
        authorization_endpoint: `${team.url}${AUTHORIZE}`,
        token_endpoint: `${team.url}${TOKEN}`,
        registration_endpoint: `${team.url}${REGISTER}`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token', JWT_BEARER],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      },
      cached,
    )
  return json(200, { resource: mcpAudience(team), authorization_servers: [team.url], bearer_methods_supported: ['header'], resource_name: `${new URL(team.url).host} board` }, cached)
}

/** What the challenge on a 401 from `/mcp` points at. */
export const resourceMetadataUrl = (team: Team) => `${team.url}${RESOURCE_METADATA}`

// --- Clients: a metadata document's URL, or one that registered here. ---

type Client = { id: string; name: string; redirects: string[]; verified: boolean }

export const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
/** Whether a URL's host is an address, or this machine, rather than a host name. */
export const namesAddress = (hostname: string) => LOOPBACK.has(hostname) || /^[\d.]+$/.test(hostname) || hostname.startsWith('[')
/** Schemes a redirect may never use: a page of its own, or no page at all. */
const NEVER = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:'])

/** A redirect URI a client may list: HTTPS, HTTP on loopback, or a native app's own scheme (RFC 8252). */
function redirectable(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > 2000) return false
  const url = URL.parse(uri)
  if (!url || url.hash || url.username || url.password || NEVER.has(url.protocol)) return false
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname)
  return true
}

/** Whether `uri` is one the client lists: exactly, or on loopback on any port (RFC 8252 §7.3). */
function listed(client: Client, uri: string): boolean {
  if (client.redirects.includes(uri)) return true
  const asked = URL.parse(uri)
  if (!asked || asked.protocol !== 'http:' || !LOOPBACK.has(asked.hostname)) return false
  return client.redirects.some((kept) => {
    const url = URL.parse(kept)
    if (!url || url.protocol !== 'http:' || url.hostname !== asked.hostname) return false
    url.port = asked.port
    return url.toString() === asked.toString()
  })
}

/** Metadata documents this isolate fetched, until their Cache-Control says to fetch again. */
const documents = new Lru<string, { client: Client; until: number }>(200)

/** A client named by its metadata document's URL (MCP 2025-11-25, "Client ID Metadata Documents"), or why not. */
async function documentClient(id: string): Promise<Client | string> {
  const kept = documents.get(id)
  if (kept && kept.until > Date.now()) return kept.client
  if (kept) documents.delete(id)
  const url = URL.parse(id)
  if (!url || url.protocol !== 'https:' || url.pathname === '/' || url.hash || url.username || url.password) return 'a client_id URL is HTTPS, with a path'
  if (namesAddress(url.hostname)) return "a client_id URL names a host, not an address"
  let response: Response
  try {
    response = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(5000) })
  } catch {
    return `${url.host} didn't answer for its client metadata`
  }
  if (response.status !== 200) return `${url.host} answered ${response.status} for its client metadata`
  let doc: { client_id?: unknown; client_name?: unknown; redirect_uris?: unknown }
  try {
    doc = JSON.parse(new TextDecoder().decode(await readCapped(response as unknown as Request, METADATA_MAX)))
  } catch {
    return `${url.host}'s client metadata isn't JSON of at most ${METADATA_MAX} bytes`
  }
  if (!doc || typeof doc !== 'object' || doc.client_id !== id) return "the client metadata's client_id isn't its own URL"
  if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0 || !doc.redirect_uris.every(redirectable)) return 'the client metadata lists no redirect_uris this server takes'
  const client = { id, name: typeof doc.client_name === 'string' && doc.client_name ? doc.client_name.slice(0, 100) : url.host, redirects: doc.redirect_uris as string[], verified: true }
  const age = Math.min(Number(/max-age=(\d+)/.exec(response.headers.get('cache-control') ?? '')?.[1] ?? 300), 3600)
  if (age > 0) documents.set(id, { client, until: Date.now() + age * 1000 })
  return client
}

const REGISTERED = /^bxc_[0-9a-f]{32}$/

/** A client this server knows: its metadata document's, or one that registered here; or why not. */
export async function clientOf(env: BordeauxEnv, team: Team, id: string): Promise<Client | string> {
  if (id.startsWith('https://')) return documentClient(id)
  const found = REGISTERED.test(id) ? ((await directory(env, team).client(id)) as { name: string; redirect_uris: string[] } | null) : null
  if (!found) return 'this server has no client by that client_id: register again'
  return { id, name: found.name, redirects: found.redirect_uris, verified: false }
}

/** `POST /auth/register` (RFC 7591): a public client, kept until it's unused for 30 days. */
async function register(request: Request, env: BordeauxEnv, team: Team): Promise<Response> {
  let body: { redirect_uris?: unknown; client_name?: unknown }
  try {
    body = JSON.parse(new TextDecoder().decode(await readCapped(request, REGISTRATION_MAX)))
  } catch {
    return oauthError(400, 'invalid_client_metadata', `a registration is JSON of at most ${REGISTRATION_MAX} bytes`)
  }
  const redirects = body?.redirect_uris
  if (!Array.isArray(redirects) || redirects.length === 0 || redirects.length > 10 || !redirects.every(redirectable))
    return oauthError(400, 'invalid_redirect_uri', 'redirect_uris: 1 to 10 URIs, each HTTPS, HTTP on localhost, or an app scheme')
  const name = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : 'an unnamed app'
  const id = `bxc_${randomHex(16)}`
  if ((await directory(env, team).registerClient(id, { name, redirect_uris: redirects })) === 'full')
    return json(429, { error: 'temporarily_unavailable', error_description: 'too many apps registered here and not used yet: try again tomorrow' }, { 'retry-after': '3600' })
  // Every client here is public: it proves itself with PKCE, never a secret (MCP's clients are apps people run).
  return json(201, {
    client_id: id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: redirects,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  })
}

// --- Authorizing: the person sees who asks, consents, and signs in with GitHub. ---

/** One authorization request, as it's held between the consent page, GitHub, and the code. */
type Asked = { client: string; name: string; verified: boolean; redirect: string; challenge: string; state: string | null }

/** Sends the person back to the client with `params`, and the issuer that answered (RFC 9207). */
function back(team: Team, asked: Pick<Asked, 'redirect' | 'state'>, params: Record<string, string>, headers: Headers = new Headers()): Response {
  const url = new URL(asked.redirect)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  if (asked.state !== null) url.searchParams.set('state', asked.state)
  url.searchParams.set('iss', team.url)
  return redirect(url.toString(), headers)
}

/** A sign-in page: it keeps its Origin on the consent's POST (a no-referrer page posts `Origin: null`), and is never framed. */
const signInPage = (status: number, title: string, body: string, headers: Headers = new Headers()) => {
  headers.set('referrer-policy', 'same-origin')
  headers.set('x-frame-options', 'DENY')
  return page(`🍷 ${title}`, body, status, headers)
}

const failure = (status: number, message: string, headers?: Headers) => signInPage(status, 'sign-in failed', `<h1>🍷 sign-in failed</h1><p>${escape(message)}</p>`, headers)

/** `GET /auth/authorize`: checks the request, then shows the person who asks. */
async function authorize(request: Request, env: BordeauxEnv, team: Team): Promise<Response> {
  const params = new URL(request.url).searchParams
  const clientId = params.get('client_id') ?? ''
  const redirect = params.get('redirect_uri') ?? ''
  // Until the client and its redirect check out, nothing goes back to it: the page says what's wrong.
  const client = clientId ? await clientOf(env, team, clientId) : 'client_id is required'
  if (typeof client === 'string') return failure(400, client)
  if (!listed(client, redirect)) return failure(400, `${client.name} didn't list that redirect_uri`)
  const state = params.get('state')
  // A client that registered itself is anyone's: a page, so the board never forwards a stranger's link (RFC 9700 §4.11.2).
  const refuse = (error: string, description: string) => (client.verified ? back(team, { redirect, state }, { error, error_description: description }) : failure(400, `${error}: ${description}`))
  if (params.get('response_type') !== 'code') return refuse('unsupported_response_type', 'response_type: code')
  const challenge = params.get('code_challenge') ?? ''
  if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9._~-]{43,128}$/.test(challenge)) return refuse('invalid_request', 'PKCE with code_challenge_method S256 is required')
  const resource = params.get('resource')
  if (resource !== null && resource !== mcpAudience(team)) return refuse('invalid_target', `resource: this server signs in to ${mcpAudience(team)} only`)

  const id = randomHex(16)
  await directory(env, team).holdGrant('consent', id, { client: client.id, name: client.name, verified: client.verified, redirect, challenge, state } satisfies Asked, CONSENT_MS)
  const headers = new Headers()
  // The consent is this browser's: another page can't submit it for the person.
  headers.append('set-cookie', cookie(team, CONSENT_COOKIE, id, AUTHORIZE, CONSENT_MS / 1000))
  const to = URL.parse(redirect)!
  const local = to.protocol === 'http:'
  const notes = [
    client.verified ? `It names itself at ${escape(new URL(client.id).host)}.` : 'It registered itself here, so its name is its own word.',
    local ? 'It runs on your computer: continue only if you just started it.' : '',
  ].filter(Boolean)
  const dev = devPeople(env) ? '<p>A local board: sign in as a made-up person. <label>GitHub user ID <input name="id" value="1" inputmode="numeric"></label></p>' : ''
  return signInPage(
    200,
    'sign in',
    `<h1>🍷 ${escape(client.name)} wants your board</h1>
<p><b>${escape(client.name)}</b> asks to read and write the boards at <b>${escape(new URL(team.url).host)}</b> as you, with what you can do there.</p>
<p>It will get you back at <b>${escape(to.host || to.protocol)}</b>. ${notes.join(' ')}</p>
<form method="post" action="${AUTHORIZE}"><input type="hidden" name="request" value="${id}">${dev}
<button type="submit" name="decision" value="allow">Continue${devPeople(env) ? '' : ' with GitHub'}</button><button type="submit" name="decision" value="deny">Cancel</button></form>`,
    headers,
  )
}

/** `POST /auth/authorize`: the consent page's answer. */
async function consent(request: Request, env: BordeauxEnv, team: Team): Promise<Response> {
  // From the consent page itself, in the browser it was shown in.
  if (request.headers.get('origin') !== new URL(team.url).origin) return failure(403, 'answer from the sign-in page itself')
  const form = await request.formData().catch(() => null)
  const id = String(form?.get('request') ?? '')
  if (!id || cookies(request)[CONSENT_COOKIE] !== id) return failure(400, 'this sign-in has expired or came from another browser: start again from your app')
  const asked = (await directory(env, team).takeGrant('consent', id)) as Asked | null
  if (!asked) return failure(400, 'this sign-in has expired: start again from your app')
  const headers = new Headers()
  headers.append('set-cookie', cookie(team, CONSENT_COOKIE, '', AUTHORIZE, 0))
  if (form?.get('decision') !== 'allow') return back(team, asked, { error: 'access_denied', error_description: 'the person said no' }, headers)

  if (devPeople(env)) {
    const person = String(form?.get('id') ?? '1')
    if (!/^\d+$/.test(person)) return failure(400, 'a GitHub user ID is a number')
    return finish(env, team, asked, { id: person, login: `dev${person}`, owner: false }, headers)
  }
  const github = await startSignIn(env, team, { flow: 'mcp', asked }, headers)
  return github ?? failure(501, 'this board has no GitHub App to sign in with: set GITHUB_CLIENT_ID and the GITHUB_CLIENT_SECRET secret')
}

/** The person signed in with GitHub for an MCP client, or didn't: the client hears which. */
export async function mcpSignedIn(env: BordeauxEnv, team: Team, asked: unknown, signed: SignedIn): Promise<Response> {
  const held = asked as Asked
  if ('error' in signed) return back(team, held, { error: signed.status === 403 ? 'access_denied' : 'server_error', error_description: signed.error }, signed.headers)
  return finish(env, team, held, signed.who, signed.headers)
}

/** The person signed in: the client gets a code for them, good once, for a minute. */
async function finish(env: BordeauxEnv, team: Team, asked: Asked, who: { id: string; login: string; owner: boolean }, headers: Headers): Promise<Response> {
  const code = `bxa_${randomHex(32)}`
  const session: Session = { ...who, checkedAt: Date.now(), expiresAt: Date.now() + REFRESH_TTL_MS, client: asked.client }
  await directory(env, team).holdGrant('code', code, { asked, session }, CODE_MS)
  return back(team, asked, { code }, headers)
}

/** The code grant at `/auth/token`: the sign-in it names, once its client, redirect, and verifier match. */
export async function redeem(env: BordeauxEnv, team: Team, body: Record<string, string | undefined>): Promise<Session | Response> {
  if (!body.code || !body.code_verifier || !body.redirect_uri || !body.client_id) return oauthError(400, 'invalid_request', 'code, code_verifier, redirect_uri, and client_id are required')
  if (body.resource !== undefined && body.resource !== mcpAudience(team)) return oauthError(400, 'invalid_target', `resource: this server signs in to ${mcpAudience(team)} only`)
  const held = (await directory(env, team).takeGrant('code', body.code)) as { asked: Asked; session: Session } | null
  if (!held) return oauthError(400, 'invalid_grant', 'that code is unknown, used, or expired: sign in again')
  if (held.asked.client !== body.client_id || held.asked.redirect !== body.redirect_uri) return oauthError(400, 'invalid_grant', "that code wasn't issued to this client and redirect_uri")
  if ((await sha256(body.code_verifier)) !== held.asked.challenge) return oauthError(400, 'invalid_grant', "code_verifier doesn't match the code_challenge")
  return held.session
}

/** The routes under `/auth/` that MCP's clients use, or null for the broker's own. */
export async function oauth(request: Request, env: BordeauxEnv, team: Team): Promise<Response | null> {
  const { pathname } = new URL(request.url)
  if (request.method === 'OPTIONS' && (pathname === TOKEN || pathname === REGISTER)) return preflight()
  if (pathname === REGISTER) return request.method === 'POST' ? register(request, env, team) : oauthError(405, 'invalid_request', 'POST only')
  if (pathname !== AUTHORIZE) return null
  if (request.method === 'GET') return authorize(request, env, team)
  if (request.method === 'POST') return consent(request, env, team)
  return failure(405, 'GET or POST only')
}
