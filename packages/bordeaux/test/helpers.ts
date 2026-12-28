import { env, runInDurableObject, SELF } from 'cloudflare:test'
import { boardKey } from '../src/worker/backend.ts'

export const BASE = 'https://board.test'

/** A dev sign-in as `who` (an owner, a guest, a member) to the board at `base`. */
export async function devToken(who: Record<string, unknown>, base = BASE): Promise<string> {
  const response = await SELF.fetch(`${base}/__dev/token`, { method: 'POST', body: JSON.stringify(who) })
  return ((await response.json()) as { access_token: string }).access_token
}

export const tokenFor = (id: number, login: string, audience?: string) => devToken({ id, login, ...(audience ? { audience } : {}) })

/** A protocol request, as a client sends it. */
export async function api(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await SELF.fetch(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: response.status, body: (await response.json()) as any }
}

/** Long enough for a request sent just before to be waiting. */
export const soon = () => new Promise((resolve) => setTimeout(resolve, 200))

/** How many times the default board goes to its storage while `run` runs: each is CPU and rows its owner is billed for, which is what a test of a cost pins. */
export async function storageCalls(run: () => Promise<unknown>): Promise<number> {
  const board = env.BOARD.get(env.BOARD.idFromName(boardKey('default', null)))
  let calls = 0
  let restore = () => {}
  await runInDurableObject(board, async (_instance, state) => {
    const sql = Object.getPrototypeOf(state.storage.sql) as SqlStorage
    const { exec } = sql
    sql.exec = function (this: SqlStorage, ...args: Parameters<SqlStorage['exec']>) {
      calls++
      return exec.apply(this, args)
    } as SqlStorage['exec']
    restore = () => void (sql.exec = exec)
  })
  try {
    await run()
    return calls
  } finally {
    restore()
  }
}

/** An RSA key in PKCS#1, as GitHub hands out an App's. */
export async function appKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer)
  // PKCS#8 wraps PKCS#1 after a fixed 26-byte header for a 2048-bit RSA key.
  const pkcs1 = pkcs8.slice(26)
  return `-----BEGIN RSA PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs1))}\n-----END RSA PRIVATE KEY-----`
}

/** Gives a board's Durable Object these secrets on top of the test's, as a deployment with them has, and only these. */
export const withSecrets = (board: DurableObjectStub, secrets: Record<string, string>) =>
  runInDurableObject(board, (instance) => void Object.assign(instance, { env: { ...env, ...secrets } }))
