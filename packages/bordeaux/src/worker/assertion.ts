// Auto-connect (spec 10, "Auto-connect"): Claude's Enterprise Managed Auth. An organization's
// Claude signs an identity assertion (ID-JAG) for one of its members, and trades it at
// `/auth/token` with the JWT bearer grant (RFC 7523) for an hour's token to the team's MCP
// server, with no sign-in page and no refresh token. The team trusts the issuers its owners add
// (`bdx auto-connect add`), and an assertion's `email` names a person only when GitHub verified
// that address for them at a sign-in to this team (`linkEmails`).
import { createRemoteJWKSet, decodeJwt, errors, jwtVerify, type JWTPayload } from 'jose'
import { readCapped } from '../upstream/server/routing.ts'
import { directory, personClaims, personId } from './auth.ts'
import { MCP_TTL, renewed } from './broker.ts'
import type { BordeauxEnv } from './env.ts'
import { Lru } from './lru.ts'
import { clientOf, oauthError } from './oauth.ts'
import { mcpAudience, type Team } from './team.ts'
import { CORS } from './web.ts'

/** A Claude organization's issuer: the exact host, and one path segment that names it. */
export const CLAUDE_ISSUER = /^https:\/\/identity\.anthropic\.com\/issuers\/[A-Za-z0-9._~-]{1,128}$/

/** The clock skew an assertion's times are allowed. */
const SKEW_S = 60
/** The most an issuer's discovery document may be. */
const DISCOVERY_MAX = 16 * 1024

type Fetch = typeof fetch

/** Each issuer's key set, as this isolate found it from the issuer's discovery document. */
const keySets = new Lru<string, { set: ReturnType<typeof createRemoteJWKSet>; until: number }>(200)

/** The issuer's key set, from `<iss>/.well-known/openid-configuration`, whose `issuer` must be `iss`. */
async function keysOf(iss: string, send: Fetch): Promise<ReturnType<typeof createRemoteJWKSet> | string> {
  const kept = keySets.get(iss)
  if (kept && kept.until > Date.now()) return kept.set
  let response: Response
  try {
    response = await send(`${iss}/.well-known/openid-configuration`, { headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(5000) })
  } catch {
    return `${iss} didn't answer for its discovery document`
  }
  if (response.status !== 200) return `${iss} answered ${response.status} for its discovery document`
  let doc: { issuer?: unknown; jwks_uri?: unknown }
  try {
    doc = JSON.parse(new TextDecoder().decode(await readCapped(response as unknown as Request, DISCOVERY_MAX)))
  } catch {
    return `${iss}'s discovery document isn't JSON of at most ${DISCOVERY_MAX} bytes`
  }
  if (doc?.issuer !== iss) return `${iss}'s discovery document names another issuer`
  const jwks = typeof doc.jwks_uri === 'string' ? URL.parse(doc.jwks_uri) : null
  if (!jwks || jwks.protocol !== 'https:') return `${iss}'s discovery document has no HTTPS jwks_uri`
  // jose fetches the keys again for an unknown kid, at most every 30 s.
  const set = createRemoteJWKSet(jwks, { timeoutDuration: 5000, cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 })
  keySets.set(iss, { set, until: Date.now() + 5 * 60_000 })
  return set
}

/** A URL as `resource` compares it: no trailing slash; the URL parser already lowercases the host and drops a default port. */
const resourceOf = (value: string) => {
  const url = URL.parse(value)
  if (!url) return null
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}${url.search}`
}

const denied = (description: string) => oauthError(400, 'access_denied', description)
const invalid = (description: string) => oauthError(400, 'invalid_grant', description)

/**
 * The JWT bearer grant at `/auth/token`: an assertion's member, checked as Claude's docs list
 * (issuer, keys, signature, type, audience, client, subject, time, replay, resource), then
 * found by their verified address and checked against the org as a renewal is.
 */
export async function exchange(env: BordeauxEnv, team: Team, body: Record<string, string | undefined>, send: Fetch = fetch): Promise<Response> {
  if (!body.assertion || !body.client_id) return oauthError(400, 'invalid_request', 'assertion and client_id are required')
  const audience = mcpAudience(team)
  if (body.resource !== undefined && resourceOf(body.resource) !== resourceOf(audience)) return oauthError(400, 'invalid_target', `resource: this server signs in to ${audience} only`)

  let unverified: JWTPayload
  try {
    unverified = decodeJwt(body.assertion)
  } catch {
    return invalid("the assertion isn't a JWT")
  }
  // 1. Issuer: one this team trusts, matched in full, before any key is fetched.
  const iss = unverified.iss
  const dir = directory(env, team)
  const trusted = typeof iss === 'string' && (await dir.issuers()).some((found) => found.issuer === iss)
  if (!trusted) return invalid(`this board doesn't trust the issuer ${typeof iss === 'string' ? iss : '(none)'}: an owner adds it with bdx auto-connect add`)

  // 2-8. Keys from the issuer's discovery document; signature, type, audience, time.
  const keys = await keysOf(iss, send)
  if (typeof keys === 'string') return invalid(keys)
  let claims: JWTPayload
  try {
    ;({ payload: claims } = await jwtVerify(body.assertion, keys, {
      issuer: iss,
      audience: team.url,
      algorithms: ['ES256', 'RS256'],
      typ: 'oauth-id-jag+jwt',
      clockTolerance: SKEW_S,
      requiredClaims: ['sub', 'exp', 'jti'],
    }))
  } catch (error) {
    if (error instanceof errors.JOSEError) return invalid(`the assertion didn't verify: ${error.message}`)
    throw error
  }
  // jose checks `aud` against the issuer's whole list: the assertion is for this server alone.
  if (Array.isArray(claims.aud) && claims.aud.length !== 1) return invalid(`the assertion's aud is more than ${team.url}`)
  if (typeof claims.iat === 'number' && claims.iat > Date.now() / 1000 + SKEW_S) return invalid("the assertion's iat is in the future")
  // 6. Client: the one the assertion names, and one this server knows, by its metadata document.
  if (claims.client_id !== body.client_id) return invalid("the assertion's client_id isn't this request's")
  if (!body.client_id.startsWith('https://')) return oauthError(400, 'invalid_client', 'auto-connect takes a client named by its metadata document')
  const client = await clientOf(env, team, body.client_id)
  if (typeof client === 'string') return oauthError(400, 'invalid_client', client)
  // 10. Resource: each one the assertion names is this server.
  if (claims.resource !== undefined) {
    const named = Array.isArray(claims.resource) ? claims.resource : [claims.resource]
    if (named.length === 0 || !named.every((value) => typeof value === 'string' && resourceOf(value) === resourceOf(audience))) return oauthError(400, 'invalid_target', `the assertion is for another server than ${audience}`)
  }
  if (typeof claims.jti !== 'string' || !claims.jti) return invalid('the assertion has no jti')

  // The member: the person GitHub verified this address for, at a sign-in to this team.
  const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : ''
  if (!email) return denied('the assertion names no email: auto-connect finds people by the address GitHub verified for them')
  const link = await dir.linked(email)
  if (!link) return denied(`no one has signed in to ${team.url} with ${email} verified on GitHub: sign in once (bdx login, or connect from Claude), then try again`)
  const now = await renewed(env, team, { ...link, expiresAt: Date.now() }, send)
  if (now instanceof Response) {
    const { error, error_description } = (await now.json()) as { error: string; error_description: string }
    if (error === 'access_denied') await dir.unlink(link.id)
    return error === 'access_denied' ? denied(error_description) : invalid(error_description)
  }
  if (now.checkedAt !== link.checkedAt) await dir.checkedLink(link.id, now.owner, now.checkedAt)
  // 9. Replay: each jti once, until it can't verify any more. Last, so a refused one isn't spent.
  if (!(await dir.firstUse(`${iss} ${claims.jti}`, (Number(claims.exp) + SKEW_S) * 1000))) return invalid('that assertion was already used')

  const { token } = await dir.mint(personClaims(`user:${now.id}`, now.login, now.owner), MCP_TTL, team.url, audience)
  await dir.setOwner(personId(now.id), now.owner, Date.now() + MCP_TTL * 1000)
  return Response.json({ access_token: token, token_type: 'Bearer', expires_in: MCP_TTL }, { headers: { 'cache-control': 'no-store', ...CORS } })
}
