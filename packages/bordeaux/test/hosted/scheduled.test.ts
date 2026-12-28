import { env, runDurableObjectAlarm, SELF } from 'cloudflare:test'
import { afterEach, expect, it, vi } from 'vitest'
import { boardKey } from '../../src/worker/backend.ts'
import { registry } from '../../src/worker/registry.ts'
import { teamOfRecord } from '../../src/worker/team.ts'
import { appKey, devToken, withSecrets } from '../helpers.ts'

const HUB = new URL('https://board.test')

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it("sends a member's schedule after their token expired and their org was renamed, with no request to the board since", async () => {
  const { team: record } = await registry(env).register({ id: 8801, login: 'sched-old', type: 'Organization', installation: 8801 }, HUB.host)
  const { url } = teamOfRecord(record, HUB)
  const call = async (method: string, path: string, body?: unknown) =>
    (await (await SELF.fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${await devToken({ id: 911, login: 'jo' }, url)}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json()) as any
  await call('POST', '/schedules', { channel: 'general', text: 'later', in: '2h' })
  await registry(env).rename(8801, 'sched-new')

  const board = env.BOARD.get(env.BOARD.idFromName(boardKey(record.id, null)))
  await withSecrets(board, { GITHUB_APP_ID: '1', GITHUB_PRIVATE_KEY: await appKey() })
  const elsewhere = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const asked = String(input instanceof Request ? input.url : input)
    if (asked === 'https://api.github.com/user/911') return Response.json({ id: 911, login: 'jo' })
    // GitHub has no org by its old login.
    if (asked.startsWith('https://api.github.com/orgs/')) return asked.endsWith('/orgs/sched-new/memberships/jo') ? Response.json({ state: 'active', role: 'member' }) : Response.json({ message: 'Not Found' }, { status: 404 })
    return elsewhere(input, init)
  }) as typeof fetch)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 3_600_000 })
  await runDurableObjectAlarm(board)
  expect((await call('GET', '/schedules?channel=general&all=true')).schedules).toMatchObject([{ state: 'done', sent: 1 }])
})
