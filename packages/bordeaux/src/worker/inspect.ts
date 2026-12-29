// The hosted inspector (spec 07, "Inspector"): upstream's page at `<board>/inspect`, acting as the
// person signed in to it. Upstream's in-app `inspector()` reads its bundle with node:fs and acts as
// the app under a profile the visitor names; this handler serves the same page and proxy contract,
// with the bundle from Static Assets and the visitor signed in with GitHub (spec 03's web flow).
//
// Δ The page is upstream's in its local mode (`vb inspect`): who it acts as is "you", so it asks
// no one to name themselves before it loads.
import { ATTACHMENT_BYTES_MAX } from '../upstream/contract/schemas.ts'
import { CSP, relative, shell } from '../upstream/inspect/shell.ts'
import { directory } from './auth.ts'
import { renewed, tokensFor, REFRESH_TTL_MS } from './broker.ts'
import type { BordeauxEnv } from './env.ts'
import { startSignIn, type Flow, type SignedIn } from './signin.ts'
import type { Team } from './team.ts'
import { cookie, cookies, devPeople, HEADERS, readUpTo } from './web.ts'

/** The page's credential for its proxy: no secret, a header no other site's page can send without asking first (upstream's). */
const TOKEN = 'page'
/** A JSON body the inspector reads whole: everything but an upload. */
const BODY_MAX = 1024 * 1024
/** How long before its access token expires the proxy renews it. */
const RENEW_MS = 10 * 60 * 1000
const ACCESS_COOKIE = 'bx_inspect'
const REFRESH_COOKIE = 'bx_inspect_refresh'

const text = (status: number, body: string, headers: Headers = new Headers()) => {
  for (const [name, value] of Object.entries({ ...HEADERS, 'content-type': 'text/plain; charset=utf-8' })) headers.set(name, value)
  return new Response(body, { status, headers })
}
const json = (status: number, body: unknown) => Response.json(body, { status, headers: HEADERS })

/** A board as the inspector serves it: where its page is, the URL its tokens name, and what answers its API. */
export type InspectedBoard = { team: Team; name: string | null; url: string; base: string; fetch(request: Request): Promise<Response> }

export async function inspect(request: Request, env: BordeauxEnv, board: InspectedBoard): Promise<Response> {
  const url = new URL(request.url)
  const at = url.pathname.slice(board.base.length) || '/'
  if (at === '/board' || at.startsWith('/board/')) return proxy(request, env, board, at.slice('/board'.length) || '/', url.search)
  if (at === '/login') return login(request, env, board)
  if (at === '/logout') return logout(request, env, board)
  if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'method not allowed')
  if (at === '/app.js') {
    const script = await env.ASSETS?.fetch(new Request(new URL('/app.js', url)))
    if (!script?.ok) return text(503, "the inspector's UI isn't installed: bind @vercel/board's dist/inspect as ASSETS")
    return new Response(script.body, { headers: { ...HEADERS, 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'private, max-age=31536000, immutable' } })
  }

  // The page itself, at any other path as upstream serves it, since the page reads its own paths
  // (`/c/<channel>?thread=<id>`): for someone signed in to this board, otherwise to sign in, and back.
  const session = await signedIn(request, env, board)
  if (!session) {
    const signIn = new URL(`${board.base}/login`, url)
    if (at !== '/' || url.search) signIn.searchParams.set('to', `${at}${url.search}`)
    return Response.redirect(signIn.toString(), 302)
  }
  const headers = new Headers({ ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP })
  for (const set of new Headers(session.headers).getSetCookie()) headers.append('set-cookie', set)
  return new Response(shell({ token: TOKEN, profile: null, base: board.base }), { headers })
}

// --- Who's looking: a sign-in kept in two cookies on the board's /inspect path. ---

/** When a token expires, as its payload says: the board checks the rest. */
function expiryOf(token: string): number {
  try {
    const payload = JSON.parse(atob(token.split('.')[1]!.replaceAll('-', '+').replaceAll('_', '/'))) as { exp?: number }
    return (payload.exp ?? 0) * 1000
  } catch {
    return 0
  }
}

function sessionCookies(team: Team, base: string, tokens: { access: string; expiresAt: number; refresh: string }): Headers {
  const headers = new Headers()
  headers.append('set-cookie', cookie(team, ACCESS_COOKIE, tokens.access, base, Math.floor((tokens.expiresAt - Date.now()) / 1000)))
  headers.append('set-cookie', cookie(team, REFRESH_COOKIE, tokens.refresh, base, Math.floor(REFRESH_TTL_MS / 1000)))
  return headers
}

/**
 * The visitor's access token for this board, renewed once it's close to expiring, and the cookies
 * that keep the renewal. A renewal that loses a race with another of the page's requests keeps the
 * token it has, while it lasts.
 */
async function signedIn(request: Request, env: BordeauxEnv, board: InspectedBoard): Promise<{ token: string; headers: Record<string, string> | Headers } | null> {
  const jar = cookies(request)
  const access = jar[ACCESS_COOKIE]
  const left = access ? expiryOf(access) - Date.now() : 0
  if (access && left > RENEW_MS) return { token: access, headers: {} }
  const refresh = jar[REFRESH_COOKIE]
  // A guest's sign-in renews only for their own board (spec 11).
  const taken = refresh ? await directory(env, board.team).takeSession(refresh, undefined, board.name) : null
  // An MCP client's sign-in is that client's: never the inspector's.
  const session = taken === 'other_client' || taken === 'other_board' ? null : taken
  const next = session && (await renewed(env, board.team, session, fetch))
  if (!next || next instanceof Response) return access && left > 0 ? { token: access, headers: {} } : null
  const tokens = await tokensFor(env, board.team, next, board.url)
  return { token: tokens.access, headers: sessionCookies(board.team, board.base, tokens) }
}

/** The paths under a board's /inspect that a handler answers, not the page: `/callback` is the web flow's (signin.ts). */
const HANDLED = /^\/(?:board(?:\/.*)?|login|logout|app\.js|callback)$/

/** Where a sign-in lands: `to`, a path of the board's own page as `login` was given it, or the page's start. */
function landing(base: string, to: string | null | undefined): string {
  const at = to?.startsWith('/') ? URL.parse(`${base}${to}`, 'https://board.invalid') : null
  // `..` may climb out of the page's paths: never follow it.
  if (!at?.pathname.startsWith(`${base}/`) || HANDLED.test(at.pathname.slice(base.length))) return `${base}/`
  return `${at.pathname}${at.search}`
}

async function login(request: Request, env: BordeauxEnv, board: InspectedBoard): Promise<Response> {
  const url = new URL(request.url)
  const to = url.searchParams.get('to')
  // A local board that can't run GitHub's web flow signs in as a made-up person, as `POST /__dev/token` does.
  if (devPeople(env)) {
    const id = /^\d+$/.test(url.searchParams.get('id') ?? '') ? url.searchParams.get('id')! : '1'
    // `&guest=1` signs in a guest of this named board, as someone outside the team invited to it (spec 11).
    const guest = url.searchParams.get('guest') === '1' && board.name !== null ? board.name : undefined
    if (guest !== undefined && !(await directory(env, board.team).guest(guest, id))) return text(403, `dev${id} isn't a guest of ${guest}: bdx guests add`)
    const tokens = await tokensFor(env, board.team, { id, login: url.searchParams.get('login') ?? `dev${id}`, owner: false, checkedAt: Date.now(), expiresAt: Date.now() + REFRESH_TTL_MS, ...(guest !== undefined ? { guest } : {}) }, board.url)
    const headers = sessionCookies(board.team, board.base, tokens)
    headers.set('location', new URL(landing(board.base, to), url).toString())
    return new Response(null, { status: 302, headers })
  }
  const github = await startSignIn(env, board.team, { flow: 'inspect', board: board.name, ...(to !== null ? { to } : {}) })
  return github ?? text(501, 'this board has no GitHub App to sign in to its inspector with: set GITHUB_CLIENT_ID and the GITHUB_CLIENT_SECRET secret')
}

/** The person signed in with GitHub for the inspector of `board` (null: the default board's): its tokens, and the page they came for. */
export async function inspectSignedIn(env: BordeauxEnv, team: Team, { board, to }: Extract<Flow, { flow: 'inspect' }>, signed: SignedIn): Promise<Response> {
  if ('error' in signed) return text(signed.status, signed.error, signed.headers)
  const base = board ? `/b/${board}/inspect` : '/inspect'
  const tokens = await tokensFor(env, team, { ...signed.who, checkedAt: Date.now(), expiresAt: Date.now() + REFRESH_TTL_MS }, board ? `${team.url}/b/${board}` : team.url)
  const headers = sessionCookies(team, base, tokens)
  for (const set of signed.headers.getSetCookie()) headers.append('set-cookie', set)
  headers.set('location', landing(base, to))
  return new Response(null, { status: 302, headers })
}

/** Signing out: a POST from this page only, so another site can't sign anyone out. A GET shows the button. */
async function logout(request: Request, env: BordeauxEnv, board: InspectedBoard): Promise<Response> {
  if (request.method === 'GET' || request.method === 'HEAD') {
    const page = `<!doctype html><meta charset="utf-8"><title>🍷 sign out</title><form method="post"><button type="submit">sign out of ${board.base}</button></form>`
    // Not `no-referrer`, whose form would post `Origin: null`, refused below.
    return new Response(page, { headers: { ...HEADERS, 'referrer-policy': 'same-origin', 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'" } })
  }
  if (request.method !== 'POST' || !sameOrigin(request)) return text(403, 'sign out from the board\'s own page')
  const refresh = cookies(request)[REFRESH_COOKIE]
  if (refresh) await directory(env, board.team).takeSession(refresh)
  const headers = new Headers({ ...HEADERS, 'content-type': 'text/plain; charset=utf-8' })
  headers.append('set-cookie', cookie(board.team, ACCESS_COOKIE, '', board.base, 0))
  headers.append('set-cookie', cookie(board.team, REFRESH_COOKIE, '', board.base, 0))
  return new Response('signed out', { headers })
}

// --- The page's proxy: upstream's rules, acting as the person signed in. ---

async function proxy(request: Request, env: BordeauxEnv, board: InspectedBoard, path: string, search: string): Promise<Response> {
  const reading = request.method === 'GET' || request.method === 'HEAD'
  const site = request.headers.get('sec-fetch-site')
  if (request.headers.get('x-inspect-token') !== TOKEN || (site !== null && site !== 'same-origin') || (!reading && !sameOrigin(request)))
    return json(403, { error: { code: 'forbidden', message: "the board is reachable only from the inspector's own page" } })
  if (relative(path)) return json(400, { error: { code: 'bad_path', message: 'no relative paths' } })
  const session = await signedIn(request, env, board)
  if (!session) return json(401, { error: { code: 'unauthorized', message: `you're signed out: open ${board.base}/ to sign in again` } })

  let body: Uint8Array | undefined
  if (!reading) {
    const limit = path === '/attachments' ? ATTACHMENT_BYTES_MAX : BODY_MAX
    const read = await readUpTo(request, limit)
    if (read === null) return json(413, { error: { code: 'too_large', message: `a request to the inspector is at most ${limit} bytes` } })
    body = read
  }
  const headers = new Headers({ authorization: `Bearer ${session.token}` })
  for (const name of ['content-type', 'accept', 'range', 'x-board-filename', 'x-board-profile']) {
    const value = request.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  const answer = await board.fetch(new Request(`${board.url}${path}${search}`, { method: request.method, headers, ...(body ? { body } : {}), signal: request.signal }))
  const out = new Headers({ ...HEADERS, 'content-type': answer.headers.get('content-type') ?? 'application/json' })
  // Δ A file's part says which it is, as the board's own answer does: upstream's proxy leaves these out.
  for (const name of ['accept-ranges', 'content-range', 'content-length']) {
    const value = answer.headers.get(name)
    if (value !== null) out.set(name, value)
  }
  for (const set of new Headers(session.headers).getSetCookie()) out.append('set-cookie', set)
  return new Response(answer.body, { status: answer.status, headers: out })
}


/** A write's `Origin` is this server's, as the request reached it. */
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin')
  if (origin === null) return false
  const host = URL.parse(origin)?.host
  return host !== undefined && (host === new URL(request.url).host || host === request.headers.get('host'))
}
