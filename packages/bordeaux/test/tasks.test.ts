import { describe, expect, it } from 'vitest'
import { api, storageCalls, tokenFor } from './helpers.ts'

type Who = { actor: string; principal: string; profile: string | null } | null
type TaskOf = { task: { for: string | null; assignedBy: Who; needs: string[]; needsBy: Who } }

describe('a task', () => {
  it('says who set who it is for, for anyone included, and who set what it waits for, whoever did last', async () => {
    const owner = await tokenFor(240, 'ines')
    const asTriage = { 'x-board-profile': 'triage' }
    const me = { actor: 'bordeaux:user:240', principal: 'bordeaux:user:240', profile: null }
    const triage = { actor: 'bordeaux:user:240+triage', principal: 'bordeaux:user:240', profile: 'triage' }

    // For anyone, waiting for nothing: its maker made it for anyone, and no one had it wait.
    const first = (await api(owner, 'POST', '/tasks', { channel: 'task-authors', text: 'the first step' })).body.task as TaskOf & { id: string }
    expect([first.task.assignedBy, first.task.needsBy]).toEqual([me, null])

    // A profile makes one for a helper, waiting on the first: it did both.
    const made = (await api(owner, 'POST', '/tasks', { channel: 'task-authors', text: 'the second step', for: 'bordeaux:user:240+helper', needs: [first.id] }, asTriage)).body.task as TaskOf & { id: string }
    expect([made.task.assignedBy, made.task.needsBy]).toEqual([triage, triage])

    // Its principal replaces what it waits for: the needs are its word now, who it's for still the profile's.
    const other = (await api(owner, 'POST', '/tasks', { channel: 'task-authors', text: 'a step beside it' })).body.task as { id: string }
    const needed = (await api(owner, 'POST', `/tasks/${made.id}/needs`, { needs: [first.id, other.id] })).body.task as TaskOf
    expect([needed.task.assignedBy, needed.task.needsBy]).toEqual([triage, me])

    // A reply leaves who did, as read back from the board.
    await api(owner, 'POST', '/messages', { re: made.id, text: 'on it soon' })
    const read = (await api(owner, 'GET', `/messages/${made.id}`)).body.message as TaskOf
    expect([read.task.assignedBy, read.task.needsBy]).toEqual([triage, me])

    // Back in the pool it says who put it back, as read from the board too; waiting for nothing, no one had it wait.
    expect(((await api(owner, 'POST', `/tasks/${made.id}/assign`, { for: null })).body.task as TaskOf).task.assignedBy).toEqual(me)
    const pooled = (await api(owner, 'GET', `/messages/${made.id}`, undefined, asTriage)).body.message as TaskOf
    expect([pooled.task.for, pooled.task.assignedBy]).toEqual([null, me])
    expect(((await api(owner, 'POST', `/tasks/${made.id}/needs`, { needs: [] })).body.task as TaskOf).task.needsBy).toBeNull()
    // Assigned again, whoever did that did.
    expect(((await api(owner, 'POST', `/tasks/${made.id}/assign`, { for: 'bordeaux:user:240+helper' }, asTriage)).body.task as TaskOf).task.assignedBy).toEqual(triage)
  })
})

describe('a claim that waits', () => {
  const claim = (token: string, channel: string, more: object = {}) => api(token, 'POST', '/tasks/claim', { channel, ...more })
  const make = async (token: string, channel: string, more: object = {}) => (await api(token, 'POST', '/tasks', { channel, text: 'a step', ...more })).body.task as { id: string }
  const soon = () => new Promise((resolve) => setTimeout(resolve, 200))

  it('gets a task made while it waits, and each task goes to one claim', async () => {
    const token = await tokenFor(241, 'otto')
    await api(token, 'POST', '/messages', { channel: 'wait-made', text: 'ready when you are' })
    const waiting = [claim(token, 'wait-made', { wait: 10 }), claim(token, 'wait-made', { wait: 10 })]
    await soon()
    const made = [await make(token, 'wait-made'), await make(token, 'wait-made')]
    const got = (await Promise.all(waiting)).map(({ body }) => body.task.id as string)
    expect(got.sort()).toEqual(made.map(({ id }) => id).sort())
  })

  it('gets a task that turns claimable without a new one: unblocked, labeled as it asked, or let go', async () => {
    const token = await tokenFor(242, 'pia')
    const { id } = await make(token, 'wait-turned')
    await api(token, 'POST', `/tasks/${id}/block`, { reason: 'not yet' })
    const unblocked = claim(token, 'wait-turned', { wait: 10 })
    await soon()
    expect((await api(token, 'POST', `/tasks/${id}/unblock`, {})).status).toBe(200)
    const first = (await unblocked).body
    expect(first.task.id).toBe(id)

    const released = claim(token, 'wait-turned', { wait: 10 })
    await soon()
    expect((await api(token, 'POST', `/tasks/${id}/release`, { epoch: first.claim.epoch, token: first.claim.token })).status).toBe(200)
    expect((await released).body.task.id).toBe(id)

    const other = await make(token, 'wait-labeled')
    const labeled = claim(token, 'wait-labeled', { wait: 10, label: { size: 'small' } })
    await soon()
    expect((await api(token, 'POST', `/messages/${other.id}/labels`, { set: { size: 'small' } })).status).toBe(200)
    expect((await labeled).body.task.id).toBe(other.id)
  })

  it('leaves the board alone until something changes, and answers with none once its wait runs out', async () => {
    const token = await tokenFor(243, 'quin')
    // Someone else's open task: each look reads it, and passes over it.
    await make(await tokenFor(244, 'rae'), 'wait-idle')
    // The first call of a caller's costs more, so it isn't the one to measure by.
    await claim(token, 'wait-idle')
    const once = await storageCalls(() => claim(token, 'wait-idle'))
    const started = Date.now()
    // One look as it starts and one as it ends, however long it waits.
    const waited = await storageCalls(async () => expect((await claim(token, 'wait-idle', { wait: 3 })).body.task).toBeNull())
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900)
    expect(waited).toBeLessThanOrEqual(2 * once)
  })
})
