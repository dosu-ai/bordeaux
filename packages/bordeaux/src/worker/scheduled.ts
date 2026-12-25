// Who a scheduled send posts as (spec 05, "Send-time check"). A schedule outlives the token that
// made it, and that token's expiry was the last thing that said its creator is still on the team.
// So once it has passed, the board asks again: GitHub for a member, the invitation for a guest.
import { parseCan, type Access } from '@vercel/board/access'
import type { Schedule } from '../engine/schedules.ts'
import { directory } from './auth.ts'
import { RECHECK_MS } from './broker.ts'
import type { BordeauxEnv } from './env.ts'
import { membershipOfId } from './github-app.ts'
import { Lru } from './lru.ts'
import type { Team } from './team.ts'

type Creator = Schedule['as']['principal']

/** How long GitHub gets to answer: the board's other timers wait on this one. */
const ANSWER_MS = 10_000

/**
 * Until when each member found in their org isn't asked about again, as a sign-in's renewal isn't.
 * Only a yes is kept: a no ends the schedule, and someone let back in may make another at once.
 */
const members = new Lru<string, number>(1000)

/**
 * Whether the person with GitHub user ID `id` is on the team now. False on a board that can't ask
 * (no org, or no GitHub App), whose people sign in again instead. Throws when GitHub doesn't answer.
 */
async function onTeam(env: BordeauxEnv, team: Team, id: string): Promise<boolean> {
  if (team.person !== undefined) return id === team.person
  if (!team.org) return false
  const key = `${team.id} ${team.org} ${id}`
  if ((members.get(key) ?? 0) > Date.now()) return true
  const found = await membershipOfId(env, team, team.org, id, (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(ANSWER_MS) }))
  if (found === null || found === 'unknown') return false
  members.set(key, Date.now() + RECHECK_MS)
  return true
}

/** A stored person without their token's expiry, which board() would refuse them by. */
function lasting(principal: Creator): Creator {
  if (!principal.facts) return principal
  const { exp: _exp, ...claims } = principal.facts.claims
  return { ...principal, facts: { ...principal.facts, claims } }
}

/**
 * A schedule's creator and what they may do on `board` now, or null once that's nothing.
 * `accessNow` is board()'s policy.
 *
 * A guest (a person whose access was narrowed, as a guest's always is) is capped by their
 * invitation as it stands, and a schedule made before their last removal ends, even once they're
 * let in again. Any other person has to be on the team still once their token has expired. What
 * isn't a person, such as a service token, is board()'s alone to decide.
 */
export async function scheduledCreator(
  env: BordeauxEnv,
  team: Team,
  board: string | null,
  schedule: Pick<Schedule, 'createdAt' | 'as'>,
  accessNow: (principal: Creator) => Promise<Access | null>,
): Promise<(Creator & { access: Access }) | null> {
  const { principal } = schedule.as
  const id = /^bordeaux:user:(\d+)$/.exec(principal.id)?.[1]
  if (!id) {
    const access = await accessNow(principal)
    return access && { ...principal, access }
  }
  const { guest, removed } = board !== null && principal.scope !== undefined ? await directory(env, team).standing(board, id) : { guest: null, removed: null }
  if (removed !== null && (!guest || Date.parse(schedule.createdAt) <= removed)) return null
  const exp = principal.facts?.claims.exp
  if (!guest && typeof exp === 'number' && exp * 1000 <= Date.now() && !(await onTeam(env, team, id))) return null
  const creator = lasting(principal)
  const access = await accessNow(creator)
  return access && { ...creator, access: guest ? access.narrow(parseCan(guest.can)) : access }
}
