import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '../../../..')
const BDX = join(import.meta.dirname, '../../src/cli/bdx.ts')

async function startFactory(base: string, config: string) {
  const child = spawn(process.execPath, ['scripts/factory/server.mjs', base], {
    cwd: ROOT,
    env: { ...process.env, XDG_CONFIG_HOME: config, FACTORY_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const lines = createInterface({ input: child.stdout })
  const [line] = await once(lines, 'line')
  return { child, url: line.split(/\s+/)[1] as string }
}

function writeCredentials(
  config: string,
  base: string,
  entry: { refresh_token?: string; tokens?: Record<string, { access_token: string; expires_at: string }> },
) {
  mkdirSync(join(config, 'bordeaux'), { recursive: true })
  writeFileSync(join(config, 'bordeaux/credentials.json'), JSON.stringify({ boards: { [base]: entry } }))
}

function runBdxToken(config: string, base: string): Promise<number> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BDX, 'token', '--url', base],
      { env: { ...process.env, XDG_CONFIG_HOME: config }, timeout: 15_000 },
      (error) => resolve(error ? Number(error.code ?? 1) : 0),
    )
  })
}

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
  const { child, url } = await startFactory(base, config)
  try {
    const headers = { 'x-factory': 'read' }
    expect((await fetch(url)).status).toBe(200)
    expect((await fetch(url + '/snapshot', { headers })).status).toBe(401)
    const tokens = {
      [base]: { access_token: 'preview-test-token', expires_at: new Date(Date.now() + 3600_000).toISOString() },
    }
    writeCredentials(config, base, { tokens })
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
    expect(requests).toContain('GET /events?after=7&wait=10')
    expect(await (await fetch(url + '/messages/2', { headers })).json()).toMatchObject({ replies: [{ text: 'Fixed' }] })
    expect(requests.every((request) => request.startsWith('GET '))).toBe(true)
  } finally {
    child.kill()
    board.close()
    rmSync(config, { recursive: true, force: true })
  }
})

it('distinguishes transient token refresh failures from sign-in and access errors while preserving rotation', async () => {
  const config = mkdtempSync(join(tmpdir(), 'factory-refresh-'))
  let authStatus = 503
  let authBody: Record<string, unknown> = {}
  const board = createServer((request, response) => {
    const route = new URL(request.url!, 'http://localhost')
    response.setHeader('content-type', 'application/json')
    if (request.method === 'POST' && route.pathname === '/auth/token') {
      response.writeHead(authStatus)
      return response.end(JSON.stringify(authBody))
    }
    if (request.headers.authorization !== 'Bearer rotated-access-token') return response.writeHead(401).end()
    if (route.pathname === '/events') return response.end(JSON.stringify({ cursor: '1', events: [] }))
    response.end(JSON.stringify({ tasks: [] }))
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  const base = 'http://127.0.0.1:' + (board.address() as AddressInfo).port
  const { child, url } = await startFactory(base, config)
  const headers = { 'x-factory': 'read' }
  const expired = new Date(Date.now() - 60_000).toISOString()
  try {
    expect((await fetch(url + '/snapshot', { headers })).status).toBe(401)

    writeCredentials(config, base, { tokens: { [base]: { access_token: 'stale-token', expires_at: expired } } })
    expect((await fetch(url + '/snapshot', { headers })).status).toBe(401)

    writeCredentials(config, base, {
      refresh_token: 'secret-refresh-token',
      tokens: { [base]: { access_token: 'stale-token', expires_at: expired } },
    })
    for (const [status, expected] of [
      [503, 502],
      [429, 502],
      [401, 401],
      [400, 401],
      [403, 403],
    ] as const) {
      authStatus = status
      authBody = {
        error: status === 400 || status === 401 ? 'invalid_grant' : 'error',
        error_description: 'raw-upstream-detail',
      }
      const response = await fetch(url + '/snapshot', { headers })
      expect(response.status).toBe(expected)
      expect(await response.text()).not.toMatch(/raw-upstream-detail|secret-refresh-token|stale-token/)
      if (status === 503) expect(await runBdxToken(config, base)).toBe(1)
    }

    authStatus = 200
    authBody = {
      access_token: 'rotated-access-token',
      refresh_token: 'rotated-refresh-token',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    }
    const ok = await fetch(url + '/snapshot', { headers })
    expect(ok.status).toBe(200)
    const saved = JSON.parse(readFileSync(join(config, 'bordeaux/credentials.json'), 'utf8'))
    expect(saved.boards[base].refresh_token).toBe('rotated-refresh-token')
    expect(saved.boards[base].tokens[base].access_token).toBe('rotated-access-token')

    writeCredentials(config, base, {
      refresh_token: 'rotated-refresh-token',
      tokens: { [base]: { access_token: 'stale-token', expires_at: expired } },
    })
    board.closeAllConnections()
    await new Promise<void>((resolve) => board.close(() => resolve()))
    const refused = await fetch(url + '/snapshot', { headers })
    expect(refused.status).toBe(502)
    expect(await refused.text()).not.toMatch(/ECONNREFUSED|rotated-refresh-token/)
  } finally {
    child.kill()
    board.close()
    rmSync(config, { recursive: true, force: true })
  }
})

it('preserves 404 with a generic body for missing threads on /messages/:id', async () => {
  const config = mkdtempSync(join(tmpdir(), 'factory-404-'))
  let eventsStatus = 200
  const board = createServer((request, response) => {
    if (request.headers.authorization !== 'Bearer preview-test-token') return response.writeHead(401).end()
    const route = new URL(request.url!, 'http://localhost')
    response.setHeader('content-type', 'application/json')
    if (route.pathname === '/messages/99') {
      response.writeHead(404)
      return response.end(JSON.stringify({ error: { message: 'secret-missing-thread-detail' } }))
    }
    if (route.pathname === '/events') {
      response.writeHead(eventsStatus)
      return response.end(
        JSON.stringify(
          eventsStatus === 200 ? { cursor: '1', events: [] } : { error: { message: 'secret-events-404' } },
        ),
      )
    }
    response.end(JSON.stringify({ tasks: [] }))
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  const base = 'http://127.0.0.1:' + (board.address() as AddressInfo).port
  writeCredentials(config, base, {
    tokens: {
      [base]: { access_token: 'preview-test-token', expires_at: new Date(Date.now() + 3600_000).toISOString() },
    },
  })
  const { child, url } = await startFactory(base, config)
  const headers = { 'x-factory': 'read' }
  try {
    const missing = await fetch(url + '/messages/99', { headers })
    expect(missing.status).toBe(404)
    expect(missing.headers.get('cache-control')).toBe('no-store')
    const body = await missing.text()
    expect(body).toBe('Message not found.')
    expect(body).not.toContain('secret-missing-thread-detail')

    eventsStatus = 404
    const snapshot = await fetch(url + '/snapshot', { headers })
    expect(snapshot.status).toBe(502)
    expect(await snapshot.text()).not.toContain('secret-events-404')
  } finally {
    child.kill()
    board.close()
    rmSync(config, { recursive: true, force: true })
  }
})

it('filters /changes to relevant task and message events, advances cursor on irrelevant pages, and hints on localhost', async () => {
  const config = mkdtempSync(join(tmpdir(), 'factory-'))
  const requests: string[] = []
  const pages: Record<string, { cursor: string; events: { type: string }[] }> = {
    '10': {
      cursor: '11',
      events: [
        { type: 'task.renewed' },
        { type: 'message.synced' },
        { type: 'message.linked' },
        { type: 'message.files_synced' },
        { type: 'message.sync_failed' },
        { type: 'reaction.added' },
      ],
    },
    '11': { cursor: '12', events: [{ type: 'task.claimed' }] },
    '12': { cursor: '13', events: [{ type: 'message.edited' }] },
    '13': { cursor: '14', events: [{ type: 'message.deleted' }] },
    '14': { cursor: '15', events: [{ type: 'message.posted' }] },
  }
  const board = createServer((request, response) => {
    requests.push(request.method + ' ' + request.url)
    if (request.headers.authorization !== 'Bearer preview-test-token') return response.writeHead(401).end()
    const route = new URL(request.url!, 'http://localhost')
    const after = route.searchParams.get('after')
    response.setHeader('content-type', 'application/json')
    if (route.pathname === '/events' && after && pages[after]) {
      return response.end(JSON.stringify(pages[after]))
    }
    response.writeHead(404).end()
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  const base = 'http://127.0.0.1:' + (board.address() as AddressInfo).port
  const tokens = {
    [base]: { access_token: 'preview-test-token', expires_at: new Date(Date.now() + 3600_000).toISOString() },
  }
  writeCredentials(config, base, { tokens })
  const { child, url } = await startFactory(base, config)
  try {
    const port = Number(new URL(url).port)
    const headers = { 'x-factory': 'read' }

    const rawGet = (hostHeader: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({ hostname: '127.0.0.1', port, path: '/', headers: { host: hostHeader } }, (res) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => (body += chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
        })
        req.on('error', reject)
        req.end()
      })
    expect(await rawGet('localhost:' + port)).toEqual({
      status: 403,
      body: 'Open Factory at http://127.0.0.1:' + port + '.',
    })
    expect(await rawGet('evil.example:' + port)).toEqual({ status: 403, body: 'Forbidden' })

    for (const [after, page] of Object.entries(pages)) {
      const response = await fetch(url + '/changes/' + after, { headers })
      expect(await response.json()).toEqual({ cursor: page.cursor, changed: after !== '10' })
      expect(requests.at(-1)).toBe('GET /events?after=' + after + '&wait=10')
    }
  } finally {
    child.kill()
    board.close()
    rmSync(config, { recursive: true, force: true })
  }
})

it('requires an explicit valid board URL, validates FACTORY_PORT, and reports busy ports safely', async () => {
  const config = mkdtempSync(join(tmpdir(), 'factory-'))
  const blockerHits: string[] = []
  const blocker = createServer((req, res) => {
    blockerHits.push(req.method + ' ' + req.url)
    res.writeHead(500).end()
  })
  blocker.listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  const busyPort = (blocker.address() as AddressInfo).port
  const savedBoard = 'http://127.0.0.1:' + busyPort
  const tokens = {
    [savedBoard]: { access_token: 'saved-secret-token', expires_at: new Date(Date.now() + 3600_000).toISOString() },
  }
  writeCredentials(config, savedBoard, { tokens })

  const run = (args: string[], extraEnv: Record<string, string> = {}) => {
    const env = { ...process.env, XDG_CONFIG_HOME: config, BOARD_URL: savedBoard, ...extraEnv }
    if (!('FACTORY_PORT' in extraEnv)) delete env.FACTORY_PORT
    return spawnSync(process.execPath, ['scripts/factory/server.mjs', ...args], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: 5000,
    })
  }

  try {
    for (const args of [
      [],
      ['login'],
      ['https://board.acme.dev', 'extra'],
      ['login', 'https://board.acme.dev', 'extra'],
    ]) {
      const result = run(args)
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr.trim()).toBe('Usage: pnpm factory [login] <board-url>')
    }

    for (const args of [
      ['not-a-url'],
      ['http://board.acme.dev'],
      ['login', 'http://board.acme.dev'],
      ['https://user:secret-pass@board.acme.dev'],
      ['https://board.acme.dev/?token=secret-query'],
      ['https://board.acme.dev/admin'],
    ]) {
      const result = run(args)
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr.trim()).toBe('Pass an HTTPS board URL or a local dev board.')
      expect(result.stderr).not.toMatch(/secret-|at |TypeError|Error:/)
    }

    for (const badPort of ['', 'abc', '-1', '65536', '8791.5', 'secret-port']) {
      const result = run(['https://board.acme.dev'], { FACTORY_PORT: badPort })
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr.trim()).toBe('FACTORY_PORT must be a port number between 0 and 65535.')
      expect(result.stderr).not.toMatch(/secret-port|at |Error:/)
    }

    const busy = run(['https://board.acme.dev'], { FACTORY_PORT: String(busyPort) })
    expect(busy.status).toBe(1)
    expect(busy.stdout).toBe('')
    expect(busy.stderr.trim()).toBe(`Port ${busyPort} is already in use. Set FACTORY_PORT to another port.`)
    expect(busy.stderr).not.toMatch(/\n.+|at |EADDRINUSE/)
    expect(blockerHits).toEqual([])
  } finally {
    blocker.close()
    rmSync(config, { recursive: true, force: true })
  }
})
