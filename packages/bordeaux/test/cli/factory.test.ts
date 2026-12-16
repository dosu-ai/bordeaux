import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'

it('shows the newest copy of a task and its thread without forwarding other board requests', async () => {
  const config = mkdtempSync(join(tmpdir(), 'factory-'))
  const requests: string[] = []
  const board = createServer((request, response) => {
    requests.push(request.method + ' ' + request.url)
    if (request.headers.authorization !== 'Bearer preview-test-token') return response.writeHead(401).end()
    const route = new URL(request.url!, 'http://localhost')
    const message = { id: '2', version: 3, task: { state: 'claimed' } }
    const reply = { id: '4', re: '2', text: 'Fixed' }
    response.setHeader('content-type', 'application/json')
    if (route.pathname === '/events' && route.searchParams.has('after')) {
      return response.end(JSON.stringify({ cursor: '8', events: [{ type: 'message.posted', message: reply }] }))
    }
    if (route.pathname === '/events')
      return response.end(
        JSON.stringify({
          cursor: '7',
          events: [
            { message: reply, payload: {} },
            { message: { id: '7', text: 'unrelated' }, payload: {} },
          ],
        }),
      )
    if (route.pathname === '/messages/2') return response.end(JSON.stringify({ message, replies: [reply] }))
    const state = route.searchParams.get('state')
    const older = { ...message, version: 2, task: { state: 'ready' } }
    const tasks = state === 'blocked' ? [] : [{ message: state === 'claimed' ? message : older }]
    response.end(JSON.stringify({ tasks }))
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  const base = 'http://127.0.0.1:' + (board.address() as AddressInfo).port
  const child = spawn(process.execPath, ['scripts/factory/server.mjs', base], {
    cwd: join(import.meta.dirname, '../../../..'),
    env: { ...process.env, XDG_CONFIG_HOME: config, FACTORY_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  try {
    const lines = createInterface({ input: child.stdout })
    const [line] = await once(lines, 'line')
    const url = line.split(/\s+/)[1]
    const headers = { 'x-factory': 'read' }
    expect((await fetch(url)).status).toBe(200)
    expect((await fetch(url + '/snapshot', { headers })).status).toBe(401)
    mkdirSync(join(config, 'bordeaux'))
    const tokens = { [base]: { access_token: 'preview-test-token', expires_at: new Date(Date.now() + 3600_000) } }
    writeFileSync(join(config, 'bordeaux/credentials.json'), JSON.stringify({ boards: { [base]: { tokens } } }))
    expect((await fetch(url + '/snapshot')).status).toBe(403)
    expect((await fetch(url + '/snapshot', { headers: { ...headers, origin: 'https://example.com' } })).status).toBe(
      403,
    )
    expect((await fetch(url + '/messages/2', { headers, method: 'POST' })).status).toBe(405)
    expect((await fetch(url + '/admin', { headers })).status).toBe(404)
    expect(requests).toEqual([])
    const response = await fetch(url + '/snapshot', { headers })
    expect(response.headers.get('cache-control')).toBe('no-store')
    const snapshot = await response.text()
    expect(snapshot).not.toMatch(/preview-test-token|unrelated/)
    expect(JSON.parse(snapshot)).toMatchObject({
      cursor: '7',
      tasks: [{ message: { id: '2', version: 3 } }],
      events: [{ message: { id: '4' } }],
    })
    expect((await fetch(url + '/changes/7')).status).toBe(403)
    expect((await fetch(url + '/changes/7?wait=300', { headers })).status).toBe(404)
    const changes = await fetch(url + '/changes/7', { headers })
    expect(changes.status).toBe(200)
    expect(await changes.json()).toEqual({ cursor: '8', changed: true })
    expect(requests).toContain('GET /events?after=7&wait=10&all=true')
    expect(await (await fetch(url + '/messages/2', { headers })).json()).toMatchObject({ replies: [{ text: 'Fixed' }] })
    expect(requests.every((request) => request.startsWith('GET '))).toBe(true)
  } finally {
    child.kill()
    board.close()
    rmSync(config, { recursive: true, force: true })
  }
})
