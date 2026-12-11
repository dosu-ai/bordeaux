// MCP Events' webhook deliveries (spec 10, "Events"): a profile of Standard Webhooks. Each POST is
// signed with the secret its subscriber chose, carries the subscription's ID, follows no redirect,
// and gives up after 5 s. What an endpoint answered is never passed on: only its category is.
import { CODES, EventsError, webhookId, type Category, type Outcome } from '../engine/subscriptions.ts'
import { randomHex, readUpTo } from '../worker/web.ts'

const encoder = new TextEncoder()
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))

/** The bytes of a Standard Webhooks secret, `whsec_` and the base64 of 24 to 64 random bytes, or null for anything else. */
export function secretBytes(secret: string): Uint8Array | null {
  const found = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret)
  if (!found) return null
  let bytes: Uint8Array
  try {
    bytes = Uint8Array.from(atob(found[1]!), (c) => c.charCodeAt(0))
  } catch {
    return null
  }
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null
}

/** `v1,<base64 HMAC-SHA256(secret, id.timestamp.body)>`. */
async function signature(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', secretBytes(secret)!, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return `v1,${base64(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${id}.${timestamp}.${body}`))))}`
}

/** POSTs `body` to `url`, signed with each of `secrets` (two while one replaces the other): the response, or why there was none. */
async function send(url: string, secrets: readonly string[], subscription: string, id: string, body: string): Promise<Response | Category> {
  const timestamp = Math.floor(Date.now() / 1000)
  const signatures = await Promise.all(secrets.map((secret) => signature(secret, id, timestamp, body)))
  try {
    return await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': signatures.join(' '), 'x-mcp-subscription-id': subscription },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    })
  } catch (error) {
    return (error as Error)?.name === 'TimeoutError' ? 'timeout' : 'connection_refused'
  }
}

/**
 * Delivers one body. 2xx is done; 410 (the endpoint doesn't want it) and 413 are never tried
 * again; anything else is, a redirect included, since a delivery never follows one.
 */
export async function deliver(url: string, secrets: readonly string[], subscription: string, id: string, body: string): Promise<Outcome> {
  const answer = await send(url, secrets, subscription, id, body)
  if (typeof answer === 'string') return { ok: false, retry: true, error: answer }
  await answer.body?.cancel()
  if (answer.ok) return { ok: true }
  return { ok: false, retry: answer.status !== 410 && answer.status !== 413, error: answer.status >= 500 ? 'http_5xx' : 'http_4xx' }
}

/** Tells a subscriber its subscription ended, once: `{ type: "terminated", error }`. */
export async function terminate(url: string, secrets: readonly string[], subscription: string, reason: string) {
  const body = JSON.stringify({ type: 'terminated', error: { code: CODES.forbidden, message: 'Forbidden', data: { reason } } })
  await deliver(url, secrets, subscription, webhookId('terminated'), body)
}

/**
 * Asks an endpoint whether it wants deliveries before the first one goes (MCP Events' verification
 * handshake): it must echo the challenge, which only an endpoint holding the secret answers.
 */
export async function verify(url: string, secret: string, subscription: string): Promise<void> {
  const challenge = randomHex(24)
  const answer = await send(url, [secret], subscription, webhookId('verification'), JSON.stringify({ type: 'verification', challenge }))
  const refused = (reason: Category) => new EventsError(CODES.callback, `the callback URL didn't accept deliveries: ${reason}`, { reason })
  if (typeof answer === 'string') throw refused(answer)
  const body = answer.ok ? await readUpTo(answer, 4096) : (await answer.body?.cancel(), new Uint8Array(0))
  if (body === null) throw refused('challenge_failed')
  const text = new TextDecoder().decode(body)
  if (!answer.ok && !(answer.status >= 300 && answer.status < 400)) throw refused(answer.status >= 500 ? 'http_5xx' : 'http_4xx')
  const echoed = (() => {
    try {
      return (JSON.parse(text) as { challenge?: unknown }).challenge
    } catch {
      return undefined
    }
  })()
  const given = encoder.encode(typeof echoed === 'string' ? echoed : '')
  const asked = encoder.encode(challenge)
  if (given.byteLength !== asked.byteLength || !crypto.subtle.timingSafeEqual(given, asked)) throw refused('challenge_failed')
}
