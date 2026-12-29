import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { boardKey } from '../src/worker/backend.ts'
import { inFlight } from './config.ts'
import { api, appKey, BASE, devToken, tokenFor, withSecrets } from './helpers.ts'

// A schedule that comes due after the token it was made with has expired (spec 05, "Send-time
// check"): it sends while its creator is still on the team, as GitHub tells the board's App.

const HOUR = 3_600_000
/** When a test starts: a day after the one before, so nothing kept from that one still counts. */
let T0 = Date.now()
const stub = (name: string | null = null) => env.BOARD.get(env.BOARD.idFromName(boardKey('default', name)))

/** The org as GitHub has it: its members' logins now, by user ID. */
const org = new Map<string, string>()
let down = false
/** What happens while GitHub is being asked. */
let meanwhile: (() => Promise<unknown>) | undefined
let asked: string[] = []

/** GitHub, faked at the process boundary: a login that isn't in `org` belongs to no member. The rest goes where every test's does. */
const elsewhere = globalThis.fetch
const github = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (!url.startsWith('https://api.github.com/')) return elsewhere(input, init)
  asked.push(url)
  const run = meanwhile
  meanwhile = undefined
  await run?.()
  if (down) return new Response('unavailable', { status: 503 })
  if (url.endsWith('/access_tokens')) return Response.json({ token: 'ghs_app' })
  const id = /^https:\/\/api\.github\.com\/user\/(\d+)$/.exec(url)?.[1]
  if (id) return Response.json({ id: Number(id), login: org.get(id) ?? `left${id}` })
  const login = /^https:\/\/api\.github\.com\/orgs\/acme\/memberships\/(.+)$/.exec(url)?.[1]
  if (login) {
    const member = [...org].find(([, held]) => held === login)
    return member ? Response.json({ state: 'active', role: 'member', user: { id: Number(member[0]), login } }) : Response.json({ message: 'Not Found' }, { status: 404 })
  }
  return new Response('unexpected', { status: 500 })
}

let key: string
beforeAll(async () => void (key = await appKey()))
beforeEach(() => {
  T0 += 24 * HOUR
  vi.useFakeTimers({ toFake: ['Date'], now: T0 })
  vi.spyOn(globalThis, 'fetch').mockImplementation(github as typeof fetch)
  down = false
  meanwhile = undefined
  asked = []
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** Gives a board's Durable Object the App's secrets, as a deployment with them has, or takes them away. */
const withApp = (installed: boolean, name: string | null = null) =>
  withSecrets(stub(name), installed ? { GITHUB_APP_ID: '1', GITHUB_INSTALLATION_ID: '7', GITHUB_PRIVATE_KEY: key } : {})

/** Moves the clock to `ms` after the start and runs what the board has due. */
const goTo = async (ms: number, name: string | null = null) => {
  vi.setSystemTime(T0 + ms)
  await runDurableObjectAlarm(stub(name))
}

/** A person's schedule, made with a token good for an hour, and how it stands whenever it's read. */
async function scheduled(id: number, login: string, input: Record<string, unknown>) {
  const channel = `expiry-${id}`
  const made = await api(await tokenFor(id, login), 'POST', '/schedules', { channel, text: 'check in', ...input })
  expect(made.status).toBe(201)
  return async () => (await api(await tokenFor(id, login), 'GET', `/schedules?channel=${channel}&all=true`)).body.schedules[0]
}

describe('a schedule due after its token expired', () => {
  it('keeps sending while its creator is in the org, and asks GitHub at most every 12 hours', async () => {
    await withApp(true)
    org.set('901', 'ada')
    const now = await scheduled(901, 'ada', { every: '6h' })
    await goTo(6 * HOUR)
    expect(await now()).toMatchObject({ state: 'pending', sent: 1 })
    const first = asked.length
    await goTo(12 * HOUR)
    expect(await now()).toMatchObject({ state: 'pending', sent: 2 })
    expect(asked).toHaveLength(first)

    // They leave. What GitHub said 12 hours ago no longer counts.
    org.delete('901')
    await goTo(18 * HOUR)
    expect(await now()).toMatchObject({ state: 'canceled', sent: 2, canceled: { reason: 'revoked' } })
  })

  it('asks nothing while the token is good', async () => {
    await withApp(true)
    const now = await scheduled(902, 'bo', { in: '30m' })
    await goTo(HOUR / 2)
    expect(await now()).toMatchObject({ state: 'done', sent: 1 })
    expect(asked).toEqual([])
  })

  it('finds a member by their GitHub user ID, whatever their login is now', async () => {
    await withApp(true)
    // `cy` was renamed, and someone else in the org has a login a former member had.
    org.set('903', 'cy-renamed').set('999', 'dee')
    const renamed = await scheduled(903, 'cy', { in: '2h' })
    const former = await scheduled(904, 'dee', { in: '2h' })
    await goTo(2 * HOUR)
    expect(await renamed()).toMatchObject({ state: 'done', sent: 1 })
    expect(await former()).toMatchObject({ state: 'canceled', sent: 0, canceled: { reason: 'revoked' } })
  })

  it("waits while GitHub doesn't answer, however long that takes", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await withApp(true)
    org.set('905', 'eve')
    const now = await scheduled(905, 'eve', { in: '2h' })
    down = true
    // More tries than a failing send gets.
    for (let tries = 0; tries < 12; tries++) await goTo(2 * HOUR + tries * 5 * 60_000)
    expect(await now()).toMatchObject({ state: 'pending', sent: 0 })
    // An operator sees why.
    const owner = await devToken({ id: 909, login: 'hal', owner: true })
    expect((await api(owner, 'GET', '/admin/health')).body.failures.latest).toMatchObject({ queue: '(schedules)', error: expect.stringContaining('still in the org') })
    down = false
    await goTo(3 * HOUR)
    expect(await now()).toMatchObject({ state: 'done', sent: 1 })
  })

  it("doesn't send what's canceled while GitHub is asked", async () => {
    await withApp(true)
    org.set('910', 'ivy')
    const now = await scheduled(910, 'ivy', { every: '2h' })
    const { id } = await now()
    vi.setSystemTime(T0 + 2 * HOUR)
    const token = await tokenFor(910, 'ivy')
    meanwhile = async () => expect((await api(token, 'POST', `/schedules/${id}/cancel`)).body).toMatchObject({ canceled: true })
    await goTo(2 * HOUR)
    expect(await now()).toMatchObject({ state: 'canceled', sent: 0, last: null, canceled: { reason: 'canceled' } })
    expect((await api(token, 'GET', '/messages?channel=expiry-910')).body.messages ?? []).toEqual([])
  })

  it('sends where its channel went when that is renamed while GitHub is asked', async () => {
    await withApp(true)
    org.set('914', 'lea')
    await scheduled(914, 'lea', { in: '2h' })
    vi.setSystemTime(T0 + 2 * HOUR)
    const token = await tokenFor(914, 'lea')
    // Something's there to rename.
    await api(token, 'POST', '/channels', { path: 'expiry-914' })
    meanwhile = async () => expect((await api(token, 'POST', '/channels/rename', { from: 'expiry-914', to: 'expiry-moved' })).status).toBe(200)
    await goTo(2 * HOUR)
    expect((await api(token, 'GET', '/schedules?channel=expiry-moved&all=true')).body.schedules).toMatchObject([{ state: 'done', sent: 1 }])
    expect((await api(token, 'GET', '/channels?prefix=expiry-914')).body.channels).toEqual([])
  })

  it("doesn't take the membership of whoever got a former member's login while GitHub is asked", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await withApp(true)
    const now = await scheduled(911, 'ivy', { in: '2h' })
    // GitHub says 911 is `left911`, and by the next question a member has that login.
    org.set('912', 'left911')
    await goTo(2 * HOUR)
    expect(await now()).toMatchObject({ state: 'pending', sent: 0 })
    org.set('912', 'jun')
    await goTo(3 * HOUR)
    expect(await now()).toMatchObject({ state: 'canceled', sent: 0, canceled: { reason: 'revoked' } })
  })

  it("ends on a board with no GitHub App, which can't ask", async () => {
    await withApp(false)
    org.set('906', 'flo')
    const now = await scheduled(906, 'flo', { in: '2h' })
    await goTo(2 * HOUR)
    expect(await now()).toMatchObject({ state: 'canceled', sent: 0, canceled: { reason: 'revoked' } })
  })

  it("sends a guest's while they're invited, and asks GitHub nothing about them", async () => {
    const ada = await tokenFor(907, 'ada')
    await api(ada, 'POST', '/admin/boards', { name: 'expiry-guests' })
    expect((await api(ada, 'POST', '/admin/guests?board=expiry-guests', { id: 908, login: 'gus' })).status).toBe(201)
    const guest = await devToken({ id: 908, login: 'gus', guest: 'expiry-guests' })
    await api(guest, 'POST', '/b/expiry-guests/schedules', { channel: 'support', text: 'later', in: '2h' })
    await withApp(true, 'expiry-guests')
    await goTo(2 * HOUR, 'expiry-guests')
    const here = await tokenFor(907, 'ada', `${BASE}/b/expiry-guests`)
    expect((await api(here, 'GET', '/b/expiry-guests/schedules?all=true')).body.schedules).toMatchObject([{ state: 'done', sent: 1 }])
    expect(asked).toEqual([])
  })
  it("keeps a guest's to their invitation as it is now, also when the channel is renamed while it sends", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const board = '/b/expiry-renames'
    await api(await tokenFor(907, 'ada'), 'POST', '/admin/boards', { name: 'expiry-renames' })
    const owner = await devToken({ id: 909, login: 'hal', owner: true })
    const here = await devToken({ id: 909, login: 'hal', owner: true, audience: `${BASE}${board}` })
    const invite = async (can: string) => expect((await api(owner, 'POST', '/admin/guests?board=expiry-renames', { id: 913, login: 'kit', can })).status).toBeLessThan(300)
    await api(here, 'POST', `${board}/grants`, { principals: [{ kind: 'user', userId: '909' }], can: { '*': 'all' } })
    const root = (await api(here, 'POST', `${board}/messages`, { channel: 'old', text: 'here' })).body.message
    await invite('*=read,post')
    const guest = await devToken({ id: 913, login: 'kit', guest: 'expiry-renames' })
    await api(guest, 'POST', `${board}/schedules`, { re: root.id, text: 'later', in: '2h' })
    await invite('old=read,post')

    let renamed = 0
    vi.setSystemTime(T0 + 2 * HOUR)
    // The clock moved past `here`'s expiry, so the owner signs in again.
    const now = await devToken({ id: 909, login: 'hal', owner: true, audience: `${BASE}${board}` })
    inFlight.run = async () => {
      inFlight.run = undefined
      renamed = (await api(now, 'POST', `${board}/channels/rename`, { from: 'old', to: 'new' })).status
    }
    await runDurableObjectAlarm(stub('expiry-renames'))
    expect(renamed).toBe(200)
    expect((await api(now, 'GET', `${board}/schedules?all=true`)).body.schedules).toMatchObject([{ state: 'canceled', sent: 0, canceled: { reason: 'revoked' } }])
  })
})

describe('a send the board is interrupted in', () => {
  /** Resets the board's Durable Object where it stands, as a crash or a host going away does: nothing after it runs. */
  const interrupt = async () => {
    await runInDurableObject(stub(), (_, state) => state.abort('interrupted')).catch(() => {})
    await new Promise(() => {})
  }
  afterEach(() => {
    inFlight.run = undefined
    inFlight.landed = undefined
  })

  for (const [when, hook] of [['before its post lands', 'run'], ['after its post lands', 'landed']] as const)
    it(`goes out once, and the schedule goes on: ${when}`, async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const id = hook === 'run' ? 920 : 921
      const now = await scheduled(id, 'lou', { every: '10m' })
      // Another post, due with it: the interruption doesn't take that one either.
      const other = await scheduled(id + 10, 'mo', { in: '10m' })
      let interrupted = 0
      inFlight[hook] = async () => {
        inFlight[hook] = undefined
        interrupted++
        await interrupt()
      }
      await goTo(HOUR / 6).catch(() => {})
      expect(interrupted).toBe(1)
      expect(await now()).toMatchObject({ state: 'pending', sent: 0 })

      await goTo(HOUR / 6 + 5000)
      expect(await now()).toMatchObject({ state: 'pending', sent: 1 })
      expect(await other()).toMatchObject({ state: 'done', sent: 1 })
      await goTo(HOUR / 3 + 5000)
      expect(await now()).toMatchObject({ state: 'pending', sent: 2 })
      const { threads } = (await api(await tokenFor(id, 'lou'), 'GET', `/threads?channel=expiry-${id}`)).body
      expect(threads).toHaveLength(2)
    })

  it('is given up on after 10 tries, so one that keeps interrupting the board stops', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const now = await scheduled(922, 'nic', { in: '10m' })
    let tries = 0
    inFlight.run = async () => {
      tries++
      await interrupt()
    }
    // Each try waits twice as long as the last, and all of them come before the token expires.
    for (let at = 0; at <= 10; at++) await goTo(HOUR / 6 + 2000 * 2 ** at).catch(() => {})
    expect(tries).toBe(10)
    expect(await now()).toMatchObject({ state: 'pending', sent: 0 })
    // An operator sees it.
    const owner = await devToken({ id: 909, login: 'hal', owner: true })
    expect((await api(owner, 'GET', '/admin/health')).body.failures.latest).toMatchObject({ queue: '(schedules)', error: 'gave up after 10 tries' })
  })
})
