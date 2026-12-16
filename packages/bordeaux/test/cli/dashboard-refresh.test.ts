import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const BDX = join(import.meta.dirname, '../../src/cli/bdx.ts')

type SavedBoard = {
  url?: string
  login?: string
  refresh_token?: string
  tokens?: Record<string, { access_token: string; expires_at: string }>
}

function writeStore(config: string, store: { current?: string | null; boards: Record<string, SavedBoard> }) {
  mkdirSync(join(config, 'bordeaux'), { recursive: true })
  writeFileSync(join(config, 'bordeaux/credentials.json'), JSON.stringify(store))
}

function readStore(config: string): { current?: string | null; boards: Record<string, SavedBoard> } {
  return JSON.parse(readFileSync(join(config, 'bordeaux/credentials.json'), 'utf8'))
}

function runBdxToken(
  config: string,
  url: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: config, ...extraEnv }
  for (const name of ['BOARD_URL', 'BOARD_TOKEN', 'BOARD_NAME']) delete env[name]
  if (!('BORDEAUX_TOKEN_EXIT_CODES' in extraEnv)) delete env.BORDEAUX_TOKEN_EXIT_CODES
  return new Promise((resolve) => {
    execFile(process.execPath, [BDX, 'token', '--url', url], { env, timeout: 15_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    )
  })
}

async function readJsonBody(request: import('node:http').IncomingMessage): Promise<Record<string, unknown>> {
  let raw = ''
  for await (const chunk of request) raw += chunk
  return JSON.parse(raw || '{}') as Record<string, unknown>
}

describe('bdx concurrent refresh rotation', () => {
  it('leaves a busy credential store alone and lets logout retry once the writer exits', async () => {
    const config = mkdtempSync(join(tmpdir(), 'bdx-busy-'))
    const url = 'https://board.example'
    const lock = join(config, 'bordeaux', 'credentials.json.lock')
    const logout = () =>
      promisify(execFile)(process.execPath, [BDX, 'logout', url], {
        env: { ...process.env, XDG_CONFIG_HOME: config },
      })
    try {
      writeStore(config, { current: url, boards: { [url]: { login: 'ada' } } })
      mkdirSync(lock)
      await expect(logout()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('credentials busy') })
      expect(readStore(config).boards[url]?.login).toBe('ada')
      rmSync(lock, { recursive: true })
      await logout()
      expect(readStore(config)).toEqual({ current: null, boards: {} })
    } finally {
      rmSync(config, { recursive: true, force: true })
    }
  })

  it('reuses a newly saved kept token when another process wins the refresh after invalid_grant', async () => {
    const config = mkdtempSync(join(tmpdir(), 'bdx-race-same-'))
    const seenRefreshTokens: string[] = []
    const arrivals: Array<{
      body: Record<string, unknown>
      response: import('node:http').ServerResponse
    }> = []

    const board = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/auth/token') {
        response.writeHead(404).end()
        return
      }
      const body = await readJsonBody(request)
      seenRefreshTokens.push(String(body.refresh_token))
      response.setHeader('content-type', 'application/json')
      arrivals.push({ body, response })
      if (arrivals.length < 2) return

      // Reject the losing request first while the winning response is still in flight.
      const [winner, loser] = arrivals as [(typeof arrivals)[0], (typeof arrivals)[0]]
      loser.response.writeHead(401)
      loser.response.end(
        JSON.stringify({ error: 'invalid_grant', error_description: 'that sign-in has ended: sign in again' }),
      )

      setTimeout(() => {
        winner.response.writeHead(200)
        winner.response.end(
          JSON.stringify({
            access_token: 'rotated-access-1',
            refresh_token: 'R1',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
        )
      }, 100)
    })

    board.listen(0, '127.0.0.1')
    await once(board, 'listening')
    const base = `http://127.0.0.1:${(board.address() as AddressInfo).port}`
    const expired = new Date(Date.now() - 60_000).toISOString()
    writeStore(config, {
      current: base,
      boards: {
        [base]: {
          url: base,
          login: 'ada',
          refresh_token: 'R0',
          tokens: { [base]: { access_token: 'expired-access', expires_at: expired } },
        },
      },
    })

    try {
      const [first, second] = await Promise.all([
        runBdxToken(config, base, { BORDEAUX_TOKEN_EXIT_CODES: '1' }),
        runBdxToken(config, base, { BORDEAUX_TOKEN_EXIT_CODES: '1' }),
      ])
      expect(first).toEqual({ code: 0, stdout: 'rotated-access-1\n', stderr: '' })
      expect(second).toEqual({ code: 0, stdout: 'rotated-access-1\n', stderr: '' })
      // The losing client accepted the winner's saved token and never retried R0 or called /auth/token again.
      expect(seenRefreshTokens).toEqual(['R0', 'R0'])
      const saved = readStore(config)
      expect(saved.boards[base]?.refresh_token).toBe('R1')
      expect(saved.boards[base]?.tokens?.[base]?.access_token).toBe('rotated-access-1')
    } finally {
      board.close()
      rmSync(config, { recursive: true, force: true })
    }
  })

  it('retries once with the rotated refresh token when another process refreshed a different board on the same deployment', async () => {
    const config = mkdtempSync(join(tmpdir(), 'bdx-race-aud-'))
    const seen: Array<{ refresh_token: string; audience?: string }> = []
    const initial: Array<{
      audience?: string
      response: import('node:http').ServerResponse
    }> = []

    const board = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/auth/token') {
        response.writeHead(404).end()
        return
      }
      const body = await readJsonBody(request)
      const refresh_token = String(body.refresh_token)
      const audience = typeof body.audience === 'string' ? body.audience : undefined
      seen.push({ refresh_token, audience })
      response.setHeader('content-type', 'application/json')

      if (refresh_token === 'R0') {
        initial.push({ audience, response })
        if (initial.length < 2) return
        const winner = initial.find((entry) => entry.audience === undefined)!
        const loser = initial.find((entry) => entry.audience !== undefined)!
        loser.response.writeHead(401)
        loser.response.end(
          JSON.stringify({ error: 'invalid_grant', error_description: 'that sign-in has ended: sign in again' }),
        )
        setTimeout(() => {
          winner.response.writeHead(200)
          winner.response.end(
            JSON.stringify({
              access_token: 'access-default',
              refresh_token: 'R1',
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            }),
          )
        }, 80)
        return
      }

      if (refresh_token === 'R1') {
        response.writeHead(200)
        response.end(
          JSON.stringify({
            access_token: 'access-ops',
            refresh_token: 'R2',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
        )
        return
      }

      response.writeHead(401)
      response.end(JSON.stringify({ error: 'invalid_grant', error_description: 'unexpected token' }))
    })

    board.listen(0, '127.0.0.1')
    await once(board, 'listening')
    const base = `http://127.0.0.1:${(board.address() as AddressInfo).port}`
    const ops = `${base}/b/ops`
    const expired = new Date(Date.now() - 60_000).toISOString()
    writeStore(config, {
      current: base,
      boards: {
        [base]: {
          url: base,
          login: 'ada',
          refresh_token: 'R0',
          tokens: {
            [base]: { access_token: 'expired-default', expires_at: expired },
            [ops]: { access_token: 'expired-ops', expires_at: expired },
          },
        },
      },
    })

    try {
      const [defaultRun, opsRun] = await Promise.all([
        runBdxToken(config, base, { BORDEAUX_TOKEN_EXIT_CODES: '1' }),
        runBdxToken(config, ops, { BORDEAUX_TOKEN_EXIT_CODES: '1' }),
      ])
      expect(defaultRun).toEqual({ code: 0, stdout: 'access-default\n', stderr: '' })
      expect(opsRun).toEqual({ code: 0, stdout: 'access-ops\n', stderr: '' })
      expect(seen.map((entry) => entry.refresh_token)).toEqual(['R0', 'R0', 'R1'])
      expect(seen[2]?.audience).toBe(ops)
      const saved = readStore(config)
      expect(saved.boards[base]?.refresh_token).toBe('R2')
      expect(saved.boards[base]?.tokens?.[base]?.access_token).toBe('access-default')
      expect(saved.boards[base]?.tokens?.[ops]?.access_token).toBe('access-ops')
    } finally {
      board.close()
      rmSync(config, { recursive: true, force: true })
    }
  })

  it('rejects a genuine sign-out without retrying unchanged revoked tokens or returning expired access', async () => {
    const config = mkdtempSync(join(tmpdir(), 'bdx-race-revoked-'))
    let authStatus = 401
    let authBody: Record<string, unknown> = {
      error: 'invalid_grant',
      error_description: 'that sign-in has ended: sign in again',
    }
    const calls: string[] = []

    const board = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/auth/token') {
        response.writeHead(404).end()
        return
      }
      const body = await readJsonBody(request)
      calls.push(String(body.refresh_token))
      response.writeHead(authStatus, { 'content-type': 'application/json' })
      response.end(JSON.stringify(authBody))
    })

    board.listen(0, '127.0.0.1')
    await once(board, 'listening')
    const base = `http://127.0.0.1:${(board.address() as AddressInfo).port}`
    const expired = new Date(Date.now() - 60_000).toISOString()
    writeStore(config, {
      current: base,
      boards: {
        [base]: {
          url: base,
          login: 'ada',
          refresh_token: 'revoked-R0',
          tokens: { [base]: { access_token: 'expired-access', expires_at: expired } },
        },
      },
    })

    try {
      // Dashboard mode gets distinct exit code 10 and makes only one network request.
      const dashboardAuth = await runBdxToken(config, base, { BORDEAUX_TOKEN_EXIT_CODES: '1' })
      expect(dashboardAuth.code).toBe(10)
      expect(dashboardAuth.stdout).toBe('')
      expect(dashboardAuth.stderr).toContain('that sign-in has ended')
      expect(calls).toEqual(['revoked-R0'])

      // Ordinary CLI mode preserves exit code 1 and still never retries unchanged revoked token.
      const ordinary = await runBdxToken(config, base)
      expect(ordinary.code).toBe(1)
      expect(ordinary.stdout).toBe('')
      expect(ordinary.stderr).toContain('that sign-in has ended')
      expect(calls).toEqual(['revoked-R0', 'revoked-R0'])

      // Distinct Dashboard exit codes for forbidden (11) and transient (12) remain intact with one call each.
      authStatus = 403
      authBody = { error: 'access_denied', error_description: 'not allowed' }
      const forbidden = await runBdxToken(config, base, { BORDEAUX_TOKEN_EXIT_CODES: '1' })
      expect(forbidden.code).toBe(11)
      expect(calls).toHaveLength(3)

      authStatus = 503
      authBody = { error: 'server_error', error_description: 'unavailable' }
      const transient = await runBdxToken(config, base, { BORDEAUX_TOKEN_EXIT_CODES: '1' })
      expect(transient.code).toBe(12)
      expect(calls).toHaveLength(4)
    } finally {
      board.close()
      rmSync(config, { recursive: true, force: true })
    }
  })

  it('does not overwrite newer or different signed-in credentials written while a refresh is in flight', async () => {
    const config = mkdtempSync(join(tmpdir(), 'bdx-race-overwrite-'))
    const expired = new Date(Date.now() - 60_000).toISOString()
    const fresh = new Date(Date.now() + 3_600_000).toISOString()

    let base = ''
    const board = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/auth/token') {
        response.writeHead(404).end()
        return
      }
      await readJsonBody(request)
      // Simulate another sign-in completing while this refresh is in flight.
      writeStore(config, {
        current: base,
        boards: {
          [base]: {
            url: base,
            login: 'bob',
            refresh_token: 'bob-R0',
            tokens: { [base]: { access_token: 'bob-access', expires_at: fresh } },
          },
          'https://other.example': {
            url: 'https://other.example',
            login: 'bob',
            refresh_token: 'other-R0',
          },
        },
      })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ access_token: 'alice-access-1', refresh_token: 'alice-R1', expires_at: fresh }))
    })

    board.listen(0, '127.0.0.1')
    await once(board, 'listening')
    base = `http://127.0.0.1:${(board.address() as AddressInfo).port}`
    writeStore(config, {
      current: base,
      boards: {
        [base]: {
          url: base,
          login: 'ada',
          refresh_token: 'alice-R0',
          tokens: { [base]: { access_token: 'expired-alice', expires_at: expired } },
        },
      },
    })

    try {
      const result = await runBdxToken(config, base, { BORDEAUX_TOKEN_EXIT_CODES: '1' })
      expect(result.code).toBe(10)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('sign-in changed during refresh')
      const saved = readStore(config)
      expect(saved.boards[base]?.login).toBe('bob')
      expect(saved.boards[base]?.refresh_token).toBe('bob-R0')
      expect(saved.boards[base]?.tokens?.[base]?.access_token).toBe('bob-access')
      expect(saved.boards['https://other.example']?.refresh_token).toBe('other-R0')
    } finally {
      board.close()
      rmSync(config, { recursive: true, force: true })
    }
  })
})
