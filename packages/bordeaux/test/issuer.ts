// A made-up Claude organization's issuer, for auto-connect's tests (spec 10): its key, and what
// vitest.config.ts's outboundService answers for it, as identity.anthropic.com would. Test values only.
export const ISSUER = 'https://identity.anthropic.com/issuers/iss_test'
/** Another organization's issuer, which the board doesn't trust. */
export const OTHER_ISSUER = 'https://identity.anthropic.com/issuers/iss_other'
/** An issuer whose discovery document names someone else. */
export const LIAR_ISSUER = 'https://identity.anthropic.com/issuers/iss_liar'
export const CLAUDE_CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata'

/** ISSUER's signing key (P-256). */
export const KEY = { kty: 'EC', crv: 'P-256', x: 'Lsus5lD-MszuyCEcc90d2mY0JoLY3K2O-OXxL7-XHlM', y: 'gacvcHKnp0L7DyapgOSN1q2-LvAbaZbLMQhrIQligfs', d: 'VPlvcBBW-A05U2lLifbtbZ0qdi40pmNxy2CqNLUcg-o' }
/** A key no issuer publishes. */
export const STRANGER_KEY = { kty: 'EC', crv: 'P-256', x: 'H3caU5-xfofN1KLjneN8LmPVKLYsuJp7x6G7F5dGWR4', y: 'rzintYvv3fnddQsJRZSTSKhfDTdm_Shh_tgrATi9WME', d: 'b_W4XgYdE2suo-0muEp0zbz3gYe994FyZgzRS_P1hPY' }

const publicOf = ({ d: _, ...key }: typeof KEY) => ({ ...key, kid: 'test', alg: 'ES256', use: 'sig' })

/** What identity.anthropic.com and claude.ai answer, or null for another URL. */
export function issuerAnswer(url: URL): Response | null {
  if (url.href === CLAUDE_CLIENT) return Response.json({ client_id: CLAUDE_CLIENT, client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'none' })
  if (url.hostname !== 'identity.anthropic.com') return null
  const found = /^(\/issuers\/[^/]+)\/(\.well-known\/openid-configuration|jwks)$/.exec(url.pathname)
  if (!found) return new Response(null, { status: 404 })
  const issuer = `${url.origin}${found[1]}`
  if (found[2] === 'jwks') return Response.json({ keys: [publicOf(issuer === OTHER_ISSUER ? STRANGER_KEY : KEY)] })
  return Response.json({ issuer: issuer === LIAR_ISSUER ? ISSUER : issuer, jwks_uri: `${issuer}/jwks` })
}
