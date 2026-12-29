import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { directory, personId } from '../src/worker/auth.ts'
import { boardKey } from '../src/worker/backend.ts'
import { envTeam } from '../src/worker/team.ts'
import { inFlight } from './config.ts'
import { api, BASE, devToken, tokenFor } from './helpers.ts'

const board = () => env.BOARD.get(env.BOARD.idFromName(boardKey('default', null)))
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('schedules', () => {
  it("send as their creator when they're due, and then they're done", async () => {
    const token = await tokenFor(50, 'sam')
    const at = new Date(Date.now() + 1500).toISOString()
    const made = await api(token, 'POST', '/schedules', { channel: 'standup', text: 'standup in 5', at })
    expect(made.status).toBe(201)
    expect(made.body.schedule).toMatchObject({ channel: 'standup', state: 'pending', sent: 0 })
    expect((await api(token, 'GET', '/schedules')).body.schedules.map((s: { id: string }) => s.id)).toContain(made.body.schedule.id)

    // The alarm fires by itself once it's due; run it now in case it hasn't yet.
    let done: { state: string; last: string } | undefined
    for (const deadline = Date.now() + 5000; Date.now() < deadline && done?.state !== 'done'; ) {
      await later(300)
      await runDurableObjectAlarm(board())
      const { schedules } = (await api(token, 'GET', '/schedules?all=true')).body
      done = schedules.find((s: { id: string }) => s.id === made.body.schedule.id)
    }
    expect(done).toMatchObject({ state: 'done', sent: 1 })
    const { message } = (await api(token, 'GET', `/messages/${done!.last}`)).body
    expect(message).toMatchObject({ channel: 'standup', text: 'standup in 5', by: { principal: 'bordeaux:user:50' }, schedule: { id: made.body.schedule.id, n: 0 } })
  })

  it('is canceled by its creator, and then never sends', async () => {
    const token = await tokenFor(51, 'tia')
    const { schedule } = (await api(token, 'POST', '/schedules', { channel: 'standup', text: 'never', in: '1h' })).body
    const canceled = await api(token, 'POST', `/schedules/${schedule.id}/cancel`)
    expect(canceled.body).toMatchObject({ canceled: true, schedule: { state: 'canceled' } })
  })
})

describe("a renamed channel's schedules", () => {
  const HOUR = 3_600_000
  const T0 = Date.now()
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: T0 }))
  afterEach(() => void vi.useRealTimers())
  const goTo = async (ms: number, name: string | null = null) => {
    vi.setSystemTime(T0 + ms)
    await runDurableObjectAlarm(env.BOARD.get(env.BOARD.idFromName(boardKey('default', name))))
  }
  const rename = async (token: string, from: string, to: string, base = '') => expect((await api(token, 'POST', `${base}/channels/rename`, { from, to })).status).toBe(200)

  it('start their threads at the path it has now, however often it is renamed', async () => {
    const token = await tokenFor(56, 'uma')
    const texts = async (channel: string) => (await api(token, 'GET', `/messages?channel=${channel}`)).body.messages.map((message: { text: string }) => message.text)
    await api(token, 'POST', '/channels', { path: 'moves/standup' })
    await api(token, 'POST', '/schedules', { channel: 'moves/standup', text: 'daily', every: '10m' })
    await goTo(HOUR / 6)
    await rename(token, 'moves/standup', 'moves/team')
    await rename(token, 'moves/team', 'moves/daily')
    // What's scheduled at the path once it's free is for whatever is there, not for the channel that left it.
    await api(token, 'POST', '/schedules', { channel: 'moves/standup', text: 'the new standup', in: '10m' })
    await goTo(HOUR / 3)
    expect(await texts('moves/daily')).toEqual(['daily', 'daily'])
    expect(await texts('moves/standup')).toEqual(['the new standup'])
    expect((await api(token, 'GET', '/schedules?channel=moves/daily')).body.schedules).toMatchObject([{ channel: 'moves/daily', sent: 2, state: 'pending' }])
    expect((await api(token, 'GET', '/schedules?channel=moves/standup')).body.schedules).toEqual([])
  })

  it('stay as private as the channel: pending, done, and canceled ones', async () => {
    const name = 'schedule-moves'
    const base = `/b/${name}`
    const audience = `${BASE}${base}`
    const owner = await devToken({ id: 57, login: 'vera', owner: true, audience })
    const outsider = await tokenFor(58, 'wes', audience)
    await api(await devToken({ id: 57, login: 'vera', owner: true }), 'POST', '/admin/boards', { name })
    await api(owner, 'POST', `${base}/grants`, { principals: [{ kind: 'user', userId: '57' }], can: { 'security/': 'all' } })
    await api(owner, 'POST', `${base}/grants`, { principals: [{ kind: 'everyone' }], can: { 'security/': [] } })
    await api(owner, 'POST', `${base}/schedules`, { channel: 'security', text: 'rotated the key', in: '10m' })
    const { schedule } = (await api(owner, 'POST', `${base}/schedules`, { channel: 'security', text: 'the key is hunter2', in: '20m' })).body
    await api(owner, 'POST', `${base}/schedules`, { channel: 'security', text: 'rotate it again', in: '30m' })
    await goTo(HOUR / 6, name)
    await api(owner, 'POST', `${base}/schedules/${schedule.id}/cancel`)
    await rename(owner, 'security', 'vault', base)

    expect((await api(owner, 'GET', `${base}/schedules?all=true`)).body.schedules.map((each: { channel: string; state: string }) => [each.channel, each.state])).toEqual([
      ['vault', 'done'],
      ['vault', 'canceled'],
      ['vault', 'pending'],
    ])
    // The old path is open now, and says nothing of what was scheduled there.
    expect((await api(outsider, 'GET', `${base}/schedules?all=true`)).body.schedules).toEqual([])
    expect((await api(outsider, 'POST', `${base}/schedules/${schedule.id}/cancel`)).status).toBe(404)
    await goTo(HOUR / 2, name)
    expect((await api(owner, 'GET', `${base}/messages?channel=vault`)).body.messages.map((message: { text: string }) => message.text)).toEqual(['rotated the key', 'rotate it again'])
    expect((await api(outsider, 'GET', `${base}/threads`)).body.threads).toEqual([])
  })
})

describe("a repeating schedule's interval", () => {
  const MINUTE = 60_000
  const T0 = Date.now()
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: T0 }))
  afterEach(() => {
    delete inFlight.run
    vi.useRealTimers()
  })

  const at = (ms: number) => new Date(T0 + ms).toISOString()
  /** Moves the clock to `ms` after the start and runs what the board has due. */
  const goTo = async (ms: number) => {
    vi.setSystemTime(T0 + ms)
    await runDurableObjectAlarm(board())
  }
  const make = async (token: string, input: Record<string, unknown>) => (await api(token, 'POST', '/schedules', { text: 'check in', ...input })).body.schedule as { id: string; next: string }
  const update = (token: string, id: string, body: unknown, headers?: Record<string, string>) => api(token, 'POST', `/schedules/${id}/update`, body, headers)
  /** Updates it once, while the next send is on its way. */
  const updateInFlight = (token: string, id: string, every: string) => {
    inFlight.run = async () => {
      delete inFlight.run
      expect((await update(token, id, { every })).status).toBe(200)
    }
  }
  const posted = async (token: string, channel: string) => (await api(token, 'GET', `/messages?channel=${channel}`)).body.messages.length
  const refusal = ({ status, body }: { status: number; body: { error?: { code: string; message: string } } }) => [status, body.error?.code, body.error?.message]

  it('changes in place: the next send moves to now plus the new one, and the old time sends nothing', async () => {
    const token = await tokenFor(52, 'uma')
    const { id } = await make(token, { channel: 'cadence', labels: { kind: 'checkin' }, every: '30m' })
    await goTo(5 * MINUTE)
    const faster = await update(token, id, { every: '10m' })
    expect(faster.status).toBe(200)
    expect(faster.body.schedule).toMatchObject({ id, text: 'check in', labels: { kind: 'checkin' }, every: 10 * MINUTE, next: at(15 * MINUTE), sent: 0, state: 'pending' })
    await goTo(15 * MINUTE)
    expect(await posted(token, 'cadence')).toBe(1)
    await goTo(25 * MINUTE)
    expect(await posted(token, 'cadence')).toBe(2)
    // When the first interval would have sent.
    await goTo(30 * MINUTE)
    expect(await posted(token, 'cadence')).toBe(2)

    // The same interval again changes nothing.
    expect((await update(token, id, { every: '10m' })).body.schedule).toMatchObject({ next: at(35 * MINUTE), sent: 2 })
    // Slower: the send that was waiting doesn't go out.
    expect((await update(token, id, { every: '20m' })).body.schedule).toMatchObject({ every: 20 * MINUTE, next: at(50 * MINUTE), sent: 2 })
    await goTo(35 * MINUTE)
    expect(await posted(token, 'cadence')).toBe(2)
    await goTo(50 * MINUTE)
    expect(await posted(token, 'cadence')).toBe(3)
    const { schedules } = (await api(token, 'GET', '/schedules?channel=cadence')).body
    expect(schedules).toMatchObject([{ id, every: 20 * MINUTE, next: at(70 * MINUTE), sent: 3 }])
  })

  it('keeps a change made while a send is on its way', async () => {
    const token = await tokenFor(53, 'vic')
    const { id } = await make(token, { channel: 'in-flight', every: '20m' })
    updateInFlight(token, id, '10m')
    // The send runs 3 minutes late: the next is 10 minutes after the change, not after when this one was due.
    await goTo(23 * MINUTE)
    expect((await api(token, 'GET', '/schedules?channel=in-flight')).body.schedules).toMatchObject([{ id, every: 10 * MINUTE, next: at(33 * MINUTE), sent: 1 }])
    await goTo(33 * MINUTE)
    expect(await posted(token, 'in-flight')).toBe(2)

    await api(token, 'POST', `/schedules/${id}/cancel`)

    // The last send of `times` still ends it.
    const last = await make(token, { channel: 'last-send', every: '20m', times: 1 })
    updateInFlight(token, last.id, '10m')
    await goTo(53 * MINUTE)
    expect((await api(token, 'GET', '/schedules?channel=last-send&all=true')).body.schedules).toMatchObject([{ id: last.id, next: null, sent: 1, state: 'done' }])
  })

  it('keeps a change made while a send reads its thread', async () => {
    const token = await tokenFor(56, 'yas')
    const root = (await api(token, 'POST', '/messages', { channel: 'reading', text: 'the thread' })).body.message
    const { id } = await make(token, { re: root.id, every: '20m' })
    let ran = 0
    // The alarm's first read of the thread waits for the change.
    await runInDurableObject(board(), (instance) => {
      const { tables } = (instance as unknown as { engine: { tables: { message: (id: number) => Promise<unknown> } } }).engine
      const read = tables.message
      tables.message = async (asked) => {
        tables.message = read
        ran++
        expect((await update(token, id, { every: '10m' })).status).toBe(200)
        return read(asked)
      }
    })
    await goTo(23 * MINUTE)
    expect(ran).toBe(1)
    expect((await api(token, 'GET', `/schedules?re=${root.id}`)).body.schedules).toMatchObject([{ id, every: 10 * MINUTE, next: at(33 * MINUTE), sent: 1 }])
    await api(token, 'POST', `/schedules/${id}/cancel`)
  })

  it("is refused as upstream refuses it, and a refused change moves nothing", async () => {
    const creator = await tokenFor(54, 'wyn')
    const owner = await tokenFor(55, 'xan')
    await directory(env, envTeam(env)).setOwner(personId(55), true, Date.now() + 60 * MINUTE)
    const { id, next } = await make(creator, { channel: 'refusals', labels: { kind: 'checkin' }, every: '30m', until: at(60 * MINUTE) })
    const once = await make(creator, { channel: 'refusals', in: '30m' })
    const every = { every: '15m' }

    expect(refusal(await update(creator, 's999999', every))).toEqual([404, 'schedule_not_found', 'schedule not found: s999999'])
    for (const body of [{}, { every: '10s' }, { every: '367d' }, { every: '15m', text: 'more' }]) expect(refusal(await update(creator, id, body)).slice(0, 2)).toEqual([400, 'invalid_request'])
    expect(refusal(await update(creator, id, { every: '2h' }))).toEqual([400, 'invalid_request', 'the schedule stops before its next send'])
    expect(refusal(await update(creator, once.id, every))).toEqual([400, 'invalid_request', 'only repeating schedules have an `every` interval to update'])
    // Another member's isn't theirs to change, an owner's `manage` included; where they can't read, it isn't there.
    expect(refusal(await update(owner, id, every))).toEqual([403, 'forbidden', 'only its creator may update a schedule'])
    expect(refusal(await update(owner, id, every, { 'x-board-can': 'elsewhere=read,post' }))).toEqual([404, 'schedule_not_found', `schedule not found: ${id}`])
    // Its creator needs `post` there still, and `label` for one with labels.
    expect(refusal(await update(creator, id, every, { 'x-board-can': 'refusals=read' }))).toEqual([403, 'forbidden', 'only its creator may update a schedule'])
    expect(refusal(await update(creator, id, every, { 'x-board-can': 'refusals=read,post' })).slice(0, 2)).toEqual([403, 'forbidden'])
    expect((await api(creator, 'GET', '/schedules?channel=refusals')).body.schedules[0]).toMatchObject({ id, every: 30 * MINUTE, next })

    await api(creator, 'POST', `/schedules/${id}/cancel`)
    expect(refusal(await update(creator, id, every))).toEqual([409, 'schedule_ended', 'this schedule is already done or canceled'])
  })
})
