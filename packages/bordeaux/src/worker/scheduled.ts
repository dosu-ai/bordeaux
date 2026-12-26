// Who a scheduled send posts as (spec 05, "Send-time check"). A schedule outlives the token that
// made it, and that token's expiry was the last thing that said its creator is still on the team.
// So once it has passed, the board asks again: GitHub for a member, the invitation for a guest.
import { compileAccess, parseCan, type Access } from '@vercel/board/access'
import type { Schedule } from '../engine/schedules.ts'
import { canText } from '../upstream/server/access.ts'
import { directory, githubIdOf } from './auth.ts'
import { RECHECK_MS } from './broker.ts'
import type { BordeauxEnv } from './env.ts'
import { membershipOfId } from './github-app.ts'
import { Lru } from './lru.ts'
import { registry } from './registry.ts'
import { hubOf, teamOfRecord, type Team } from './team.ts'

type Creator = Schedule['as']['principal']

/** Why a creator couldn't be checked: the send waits, rather than count as a try. */
export class Unanswered extends Error {
  /** `asked` is false when the team's last check, moments ago, already got no answer. */
  constructor(message: string, readonly asked: boolean) {
    super(message)
  }
}

/** How long GitHub gets to answer for one creator, and how long a team isn't asked about again after it doesn't: the board's other timers wait on this. */
const ANSWER_MS = 10_000
const QUIET_MS = 60_000

/**
 * Until when each member found in their org isn't asked about again, as a sign-in's renewal isn't.
 * Only a yes is kept: a no ends the schedule, and someone let back in may make another at once.
 */
const members = new Lru<string, number>(1000)
/** Teams whose last check got no answer: until when they aren't asked again, and why. */
const quiet = new Lru<string, { until: number; why: string }>(1000)

/**
 * Whether the person with GitHub user ID `id` is on the team now. False on a board that can't ask
 * (no org, or no GitHub App), whose people sign in again instead. Throws `Unanswered` when GitHub
 * doesn't say.
 */
async function onTeam(env: BordeauxEnv, team: Team, id: string): Promise<boolean> {
  if (team.person !== undefined) return id === team.person
  const key = `${team.id} ${id}`
  if ((members.get(key) ?? 0) > Date.now()) return true
  const silent = quiet.get(team.id)
  if (silent && silent.until > Date.now()) throw new Unanswered(silent.why, false)
  try {
    // A hosted board keeps its team as its last request found it: the org may have a new login since.
    const hub = hubOf(env)
    const record = hub && (await registry(env).byId(team.id))
    const now = hub && record ? teamOfRecord(record, hub) : team
    if (!now.org) return false
    const signal = AbortSignal.timeout(ANSWER_MS)
    const found = await membershipOfId(env, now, now.org, id, (input, init) => fetch(input, { ...init, signal }))
    if (found === null || found === 'unknown') return false
  } catch (error) {
    const why = `couldn't check that a schedule's creator is still in the org: ${(error as Error).message}`
    quiet.set(team.id, { until: Date.now() + QUIET_MS, why })
    throw new Unanswered(why, true)
  }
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
 * `accessNow` is board()'s policy. Throws `Unanswered` when GitHub has to say and doesn't.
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
  const id = githubIdOf(principal.id)
  if (!id) {
    const access = await accessNow(principal)
    return access && { ...principal, access }
  }
  const { guest, removed } = board !== null && principal.scope !== undefined ? await directory(env, team).standing(board, id) : { guest: null, removed: null }
  if (removed !== null && (!guest || Date.parse(schedule.createdAt) <= removed)) return null
  const exp = principal.facts?.claims.exp
  if (!guest && typeof exp === 'number' && exp * 1000 <= Date.now() && !(await onTeam(env, team, id))) return null
  // The invitation goes in its scope, not around the answer: the board asks again from the scope when a channel is renamed as the send lands.
  const scope = guest ? canText(compileAccess(parseCan(guest.can)).narrow(parseCan(principal.scope!))) : principal.scope
  const creator = { ...lasting(principal), ...(scope !== undefined ? { scope } : {}) }
  const access = await accessNow(creator)
  return access && { ...creator, access }
}
