// What the Worker's own pages and browser routes share: the hub's pages, the inspector's sign-in,
// and MCP's (spec 10). Headers, cookies, HTML, and random IDs, each written once.
import type { BordeauxEnv } from './env.ts'
import type { Team } from './team.ts'

/** Every answer a browser reads: never cached, never sniffed, never sent on as a Referer. */
export const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
/**
 * CORS for the routes a bearer token or nothing at all authorizes (`/mcp`, `/auth/token`,
 * registration, discovery): any page may call them, since no cookie rides with them (spec 10, "Origin").
 */
export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, x-board-profile',
  'access-control-expose-headers': 'www-authenticate',
  'access-control-max-age': '600',
}
/** A page of our own: inline style, nothing else, never framed. */
export const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"

export const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** A plain page of ours, with `headers` over the usual ones. */
export function page(title: string, body: string, status = 200, headers: Headers = new Headers()): Response {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem}pre{background:rgba(127,127,127,.12);padding:.5rem .75rem;overflow-x:auto}li{margin-bottom:.75rem}button{font:inherit;padding:.4em 1em;margin-right:.5em}</style>${body}`
  const out = new Headers({ ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP })
  headers.forEach((value, key) => (key === 'set-cookie' ? undefined : out.set(key, value)))
  for (const set of headers.getSetCookie()) out.append('set-cookie', set)
  return new Response(html, { status, headers: out })
}

/** A 302 to `location`, with `headers` (the cookies it sets) and the usual ones. */
export function redirect(location: string, headers: Headers = new Headers()): Response {
  for (const [key, value] of Object.entries(HEADERS)) headers.set(key, value)
  headers.set('location', location)
  return new Response(null, { status: 302, headers })
}

/** A request's cookies, by name. */
export const cookies = (request: Request) =>
  Object.fromEntries(
    (request.headers.get('cookie') ?? '')
      .split(';')
      .map((part) => part.trim().split('='))
      .filter((pair) => pair.length >= 2)
      .map(([name, ...value]) => [name!, decodeURIComponent(value.join('='))]),
  ) as Record<string, string | undefined>

/** A `Set-Cookie` for the team's origin: HttpOnly, Lax, and Secure over HTTPS. A `maxAge` of 0 clears it. */
export function cookie(team: Team, name: string, value: string, path: string, maxAge: number): string {
  const secure = team.url.startsWith('https:') ? '; Secure' : ''
  return `${name}=${encodeURIComponent(value)}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`
}

/** `bytes` random bytes, as hex. */
export const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('')

/** Whether a dev board signs people in as made-up people: one with no GitHub App to sign in with. */
export const devPeople = (env: BordeauxEnv) => env.BORDEAUX_DEV === '1' && (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET)

/** A request's or response's body, or null once it's more than `limit` bytes (upstream `readUpTo`). */
export async function readUpTo(request: Request | Response, limit: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get('content-length') ?? 0) > limit) {
    await request.body?.cancel().catch(() => {})
    return null
  }
  if (request.body === null) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}
