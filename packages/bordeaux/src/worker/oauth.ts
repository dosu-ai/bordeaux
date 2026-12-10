// MCP's sign-in (spec 10, "Signing in"): the team's Worker is its MCP server's OAuth 2.1
// authorization server, with the team's issuer. A client finds it from the server's metadata,
// names itself with a Client ID Metadata Document or registers (RFC 7591), and sends the person
// here; the person signs in with GitHub's web flow, as the inspector does, and the client trades
// the code for a token made out to `<team URL>/mcp` and a refresh token. No scopes: what the
// person may do is their grants on each board, which board() checks on every call.
import { readCapped } from '../upstream/server/routing.ts'
import { directory } from './auth.ts'
import { member, REFRESH_TTL_MS } from './broker.ts'
import type { Session } from './directory.ts'
import type { BordeauxEnv } from './env.ts'
import { CALLBACK, githubWebSignIn, returnOf } from './inspect.ts'
import { Lru } from './lru.ts'
import { mcpAudience, type Team } from './team.ts'

export const AUTHORIZE = '/auth/authorize'
export const REGISTER = '/auth/register'
const TOKEN = '/auth/token'
/** RFC 9728's path for `<team URL>/mcp`, and the bare one clients try next. */
export const RESOURCE_METADATA = '/.well-known/oauth-protected-resource/mcp'
const RESOURCE_METADATA_ROOT = '/.well-known/oauth-protected-resource'
const SERVER_METADATA = '/.well-known/oauth-authorization-server'

/** How long a person has to consent and sign in with GitHub. */
const CONSENT_MS = 10 * 60_000
/** How long a client has to trade its code. */
const CODE_MS = 60_000
/** A client's metadata document, and a registration's body. */
const METADATA_MAX = 5 * 1024
const REGISTRATION_MAX = 16 * 1024

const CONSENT_COOKIE = 'bx_mcp_consent'
const STATE_COOKIE = 'bx_mcp_state'

/** What every OAuth answer carries: no caching, and any page may read it, since no cookie rides with it. */
export const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version' }
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { ...HEADERS, ...CORS, ...headers } })
export const oauthError = (status: number, error: string, description: string) => json(status, { error, error_description: description })

const hex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('')

/** The discovery documents, or null for another path. */
export function metadata(request: Request, team: Team): Response | null {
  const { pathname } = new URL(request.url)
  if (pathname !== RESOURCE_METADATA && pathname !== RESOURCE_METADATA_ROOT && pathname !== SERVER_METADATA) return null
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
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
        grant_types_supported: ['authorization_code', 'refresh_token'],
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

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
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
  const url = URL.parse(id)
  if (!url || url.protocol !== 'https:' || url.pathname === '/' || url.hash || url.username || url.password) return 'a client_id URL is HTTPS, with a path'
  if (LOOPBACK.has(url.hostname) || /^[\d.]+$/.test(url.hostname) || url.hostname.startsWith('[')) return "a client_id URL names a host, not an address"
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
  if (doc.client_id !== id) return "the client metadata's client_id isn't its own URL"
  if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0 || !doc.redirect_uris.every(redirectable)) return 'the client metadata lists no redirect_uris this server takes'
  const client = { id, name: typeof doc.client_name === 'string' && doc.client_name ? doc.client_name.slice(0, 100) : url.host, redirects: doc.redirect_uris as string[], verified: true }
  const age = Number(/max-age=(\d+)/.exec(response.headers.get('cache-control') ?? '')?.[1] ?? 300)
  documents.set(id, { client, until: Date.now() + Math.min(age, 3600) * 1000 })
  return client
}

const REGISTERED = /^bxc_[0-9a-f]{32}$/

async function clientOf(env: BordeauxEnv, team: Team, id: string): Promise<Client | string> {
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
  const id = `bxc_${hex(16)}`
  await directory(env, team).registerClient(id, { name, redirect_uris: redirects })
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
  headers.set('location', url.toString())
  for (const [key, value] of Object.entries(HEADERS)) headers.set(key, value)
  return new Response(null, { status: 302, headers })
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function page(status: number, title: string, body: string, headers: Headers = new Headers()): Response {
  for (const [key, value] of Object.entries(HEADERS)) headers.set(key, value)
  headers.set('content-type', 'text/html; charset=utf-8')
  headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
  headers.set('x-frame-options', 'DENY')
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>🍷 ${escape(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34em;margin:4em auto;padding:0 1em}button{font:inherit;padding:.4em 1em;margin-right:.5em}.note{color:#555}</style>
${body}`
  return new Response(html, { status, headers })
}

const failure = (status: number, message: string) => page(status, 'sign-in failed', `<h1>🍷 sign-in failed</h1><p>${escape(message)}</p>`)

function cookie(team: Team, name: string, value: string, path: string, maxAge: number): string {
  const secure = team.url.startsWith('https:') ? '; Secure' : ''
  return `${name}=${encodeURIComponent(value)}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`
}

const cookieOf = (request: Request, name: string) =>
  (request.headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1)

/** Whether a dev board signs people in as made-up people, as its inspector does. */
const devSignIn = (env: BordeauxEnv) => env.BORDEAUX_DEV === '1' && (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET)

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
  const refuse = (error: string, description: string) => back(team, { redirect, state }, { error, error_description: description })
  if (params.get('response_type') !== 'code') return refuse('unsupported_response_type', 'response_type: code')
  const challenge = params.get('code_challenge') ?? ''
  if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9._~-]{43,128}$/.test(challenge)) return refuse('invalid_request', 'PKCE with code_challenge_method S256 is required')
  const resource = params.get('resource')
  if (resource !== null && resource !== mcpAudience(team)) return refuse('invalid_target', `resource: this server signs in to ${mcpAudience(team)} only`)

  const id = hex(16)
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
  const dev = devSignIn(env) ? '<p class="note">A local board: sign in as a made-up person. <label>GitHub user ID <input name="id" value="1" inputmode="numeric"></label></p>' : ''
  return page(
    200,
    'sign in',
    `<h1>🍷 ${escape(client.name)} wants your board</h1>
<p><b>${escape(client.name)}</b> asks to read and write the boards at <b>${escape(new URL(team.url).host)}</b> as you, with what you can do there.</p>
<p>It will get you back at <b>${escape(to.host || to.protocol)}</b>. ${notes.join(' ')}</p>
<form method="post" action="${AUTHORIZE}"><input type="hidden" name="request" value="${id}">${dev}
<button type="submit" name="decision" value="allow">Continue${devSignIn(env) ? '' : ' with GitHub'}</button><button type="submit" name="decision" value="deny">Cancel</button></form>`,
    headers,
  )
}

/** `POST /auth/authorize`: the consent page's answer. */
async function consent(request: Request, env: BordeauxEnv, team: Team): Promise<Response> {
  // From the consent page itself, in the browser it was shown in.
  if (request.headers.get('origin') !== new URL(team.url).origin) return failure(403, 'answer from the sign-in page itself')
  const form = await request.formData().catch(() => null)
  const id = String(form?.get('request') ?? '')
  if (!id || cookieOf(request, CONSENT_COOKIE) !== id) return failure(400, 'this sign-in has expired or came from another browser: start again from your app')
  const asked = (await directory(env, team).takeGrant('consent', id)) as Asked | null
  if (!asked) return failure(400, 'this sign-in has expired: start again from your app')
  const headers = new Headers()
  headers.append('set-cookie', cookie(team, CONSENT_COOKIE, '', AUTHORIZE, 0))
  if (form?.get('decision') !== 'allow') return back(team, asked, { error: 'access_denied', error_description: 'the person said no' }, headers)

  if (devSignIn(env)) {
    const person = String(form?.get('id') ?? '1')
    if (!/^\d+$/.test(person)) return failure(400, 'a GitHub user ID is a number')
    return finish(env, team, asked, { id: person, login: `dev${person}`, owner: false }, headers)
  }
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return failure(501, 'this board has no GitHub App to sign in with: set GITHUB_CLIENT_ID and the GITHUB_CLIENT_SECRET secret')
  // GitHub's web flow, back through the inspector's callback: an App lists at most 10.
  const state = hex(16)
  await directory(env, team).holdGrant('github', state, asked, CONSENT_MS)
  const github = returnOf(env, team, state)
  const url = new URL('https://github.com/login/oauth/authorize')
  url.searchParams.set('client_id', env.GITHUB_CLIENT_ID)
  url.searchParams.set('redirect_uri', github.redirect)
  url.searchParams.set('state', github.state)
  headers.append('set-cookie', cookie(team, STATE_COOKIE, state, CALLBACK, CONSENT_MS / 1000))
  headers.set('location', url.toString())
  for (const [key, value] of Object.entries(HEADERS)) headers.set(key, value)
  return new Response(null, { status: 302, headers })
}

/**
 * GitHub's redirect back to `/inspect/callback`, when it's for an MCP sign-in this browser
 * started: null when it isn't, for the inspector's own.
 */
export async function mcpCallback(request: Request, env: BordeauxEnv, team: Team): Promise<Response | null> {
  const url = new URL(request.url)
  const state = cookieOf(request, STATE_COOKIE)
  if (!state || returnOf(env, team, state).state !== url.searchParams.get('state')) return null
  const headers = new Headers()
  headers.append('set-cookie', cookie(team, STATE_COOKIE, '', CALLBACK, 0))
  const asked = (await directory(env, team).takeGrant('github', state)) as Asked | null
  if (!asked) return failure(400, 'this sign-in has expired: start again from your app')
  const code = url.searchParams.get('code')
  if (!code) return back(team, asked, { error: 'access_denied', error_description: `GitHub didn't sign you in: ${url.searchParams.get('error') ?? 'no code'}` }, headers)
  const signed = await githubWebSignIn(env, team, code)
  if ('error' in signed) return failure(400, signed.error)
  const who = await member(fetch, team, signed.token)
  if (who instanceof Response) {
    const { error, error_description } = (await who.json()) as { error: string; error_description: string }
    return back(team, asked, { error: error === 'access_denied' ? 'access_denied' : 'server_error', error_description }, headers)
  }
  return finish(env, team, asked, who, headers)
}

/** The person signed in: the client gets a code for them, good once, for a minute. */
async function finish(env: BordeauxEnv, team: Team, asked: Asked, who: { id: string; login: string; owner: boolean }, headers: Headers): Promise<Response> {
  const code = `bxa_${hex(32)}`
  const redirect = new URL(asked.redirect)
  const origin = redirect.protocol === 'https:' ? { origin: redirect.origin } : {}
  const session: Session = { ...who, checkedAt: Date.now(), expiresAt: Date.now() + REFRESH_TTL_MS, client: asked.client, ...origin }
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
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.code_verifier)))
  const computed = btoa(String.fromCharCode(...digest)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  if (computed !== held.asked.challenge) return oauthError(400, 'invalid_grant', "code_verifier doesn't match the code_challenge")
  return held.session
}

/** The routes under `/auth/` that MCP's clients use, or null for the broker's own. */
export async function oauth(request: Request, env: BordeauxEnv, team: Team): Promise<Response | null> {
  const { pathname } = new URL(request.url)
  if (request.method === 'OPTIONS' && (pathname === TOKEN || pathname === REGISTER)) return new Response(null, { status: 204, headers: CORS })
  if (pathname === REGISTER) return request.method === 'POST' ? register(request, env, team) : oauthError(405, 'invalid_request', 'POST only')
  if (pathname !== AUTHORIZE) return null
  if (request.method === 'GET') return authorize(request, env, team)
  if (request.method === 'POST') return consent(request, env, team)
  return failure(405, 'GET or POST only')
}
