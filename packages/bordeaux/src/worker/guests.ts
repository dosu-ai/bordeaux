// Guests (spec 11): people outside the team's GitHub org, each let in to one named board. A guest
// is a person, so upstream's g1 (`all-users`, everything) names them as it names a member; what
// keeps them to reading, posting, reacting, and labeling is their invitation's `can`, which this
// Worker sends as `x-board-can` on every request a guest's token makes. That's the header upstream
// made for a proxy that holds the credential: board() can only narrow by it, and a guest's own
// x-board-can narrows it further, never wider.
import { compileAccess, parseCan, type Access } from '@vercel/board/access'
import { decodeJwt } from 'jose'
import { bearer, directory } from './auth.ts'
import type { BordeauxEnv } from './env.ts'
import type { Team } from './team.ts'

/** What a guest may do when their invitation doesn't say. */
export const GUEST_CAN = '*=read,post,react,label'

/** What a guest may never do, whatever their invitation says: run the board, or speak for a platform. */
const NEVER = ['all', 'manage', 'sync']

/** An invitation's `can`, checked: the text to keep, or why it can't be one. */
export function guestCan(text: string): { can: string } | { error: string } {
  let access: Access
  try {
    access = compileAccess(parseCan(text, 'can'))
  } catch (error) {
    return { error: (error as Error).message }
  }
  const given = Object.values(access.summary()).flat()
  // Widest first: `manage` brings `sync` with it, so name the one they asked for.
  const refused = NEVER.find((permission) => (given as string[]).includes(permission))
  if (refused) return { error: `a guest can't have ${refused}: give them read, post, react, or label` }
  return { can: canText(access) }
}

/** An access as `x-board-can` writes it: `dev/=read,post;*=read`, or `*=` for nothing (upstream access.ts `canText`). */
function canText(access: Access): string {
  const entries = Object.entries(access.summary()).map(([pattern, permissions]) => `${pattern}=${permissions.join(',')}`)
  return entries.length > 0 ? entries.join(';') : '*='
}

/** What a guest's token says: the board they were let in to ('' for any, an MCP token's), and their GitHub user ID. */
export function guestOf(request: Request, team: Team): { board: string; id: string; iat?: number } | null {
  const credential = bearer(request)
  if (!credential) return null
  let claims: ReturnType<typeof decodeJwt>
  try {
    claims = decodeJwt(credential)
  } catch {
    return null
  }
  if (claims.iss !== team.url || typeof claims.guest !== 'string') return null
  const id = /^user:(\d+)$/.exec(claims.sub ?? '')?.[1]
  return id ? { board: claims.guest, id, iat: claims.iat } : null
}

/**
 * Whether a token predates the invitation it would use: one from before a guest was removed and
 * let in again. Removal ends what the guest held, so it stays ended.
 */
export const predates = (iat: number | undefined, invited: { created_at: string }) => iat === undefined || iat < Math.floor(Date.parse(invited.created_at) / 1000)

const refused = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status })

/**
 * A request to the board `name` (null: the default board), as it goes to board(): a guest's with
 * their invitation's `can` as its x-board-can, anyone else's as it came, or the answer that refuses
 * it. Unverified, the token only narrows what it asks: board() verifies it after.
 */
export async function asGuest(request: Request, env: BordeauxEnv, team: Team, name: string | null): Promise<Request | Response> {
  const guest = guestOf(request, team)
  if (!guest) return request
  // Its audience keeps a guest's token to its board; a guest's token for no board, or another, goes nowhere.
  if (name === null || guest.board !== name) return refused(403, 'forbidden', 'a guest reaches only the board they were let in to')
  const invited = await directory(env, team).guest(name, guest.id)
  if (!invited || predates(guest.iat, invited)) return refused(401, 'guest_removed', "you're no longer a guest of this board")
  let can = compileAccess(parseCan(invited.can))
  const sent = request.headers.get('x-board-can')
  if (sent !== null) {
    try {
      can = can.narrow(parseCan(sent))
    } catch (error) {
      return refused(400, 'invalid_scope', (error as Error).message)
    }
  }
  const headers = new Headers(request.headers)
  headers.set('x-board-can', canText(can))
  return new Request(request, { headers })
}
