import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

let browser
before(async () => {
  browser = await chromium.launch({ channel: 'chrome' })
})
after(async () => {
  await browser?.close()
})

// Keep both the simulated board and its clock in the page. Each clock advance
// finishes the board's response before the test advances to the next retry.
async function openPage(t, status, failure) {
  const context = await browser.newContext()
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const now = Date.parse('2026-01-01T12:00:00Z')
  await page.clock.install({ time: now - 1000 })
  await page.clock.pauseAt(now)
  await page.route('https://dashboard.test/**', (route) => {
    const path = new URL(route.request().url()).pathname
    const file = path === '/' ? 'index.html' : path.slice(1)
    return route.fulfill({ path: fileURLToPath(new URL(file, import.meta.url)) })
  })
  await page.addInitScript(
    ({ status, failure }) => {
      const author = { id: '1', handle: 'dev/agent' }
      const createdAt = new Date(Date.now() - 60000).toISOString()
      const message = {
        id: '1',
        text: 'Check the build',
        channel: 'dev',
        by: { actor: author.id },
        author,
        createdAt,
        task: { state: 'ready' },
      }
      const last = { id: '11', re: '1', text: 'Latest', by: { actor: author.id }, author, createdAt }
      const tasks = [{ message, replies: 2, last }]
      const board = (window.board = { failure, snapshots: 0, polls: 0 })
      window.fetch = async (url) => {
        const path = new URL(url).pathname
        if (path === '/snapshot') board.snapshots++
        if (path.startsWith('/changes/')) board.polls++
        if (path.startsWith(board.failure)) {
          board.failure = '/snapshot'
          return new Response('Read failed', { status })
        }
        if (path === '/snapshot') return Response.json({ tasks, events: [], cursor: '1' })
        if (path === '/changes/1') return Response.json({ changed: false, cursor: '2' })
        return new Promise(() => {})
      }
    },
    { status, failure },
  )
  await page.goto('https://dashboard.test/')
  return page
}

const reads = (page) => page.evaluate(() => window.board.snapshots)
async function expectRetry(page, delay) {
  const before = await reads(page)
  await page.clock.runFor(delay - 1)
  assert.equal(await reads(page), before)
  await page.clock.runFor(1)
  assert.equal(await reads(page), before + 1)
}

for (const status of [401, 403]) {
  test(`A ${status} on a snapshot or event wait backs off to 60s and resets after recovery`, async (t) => {
    const page = await openPage(t, status, '/snapshot')
    await page.waitForSelector('#error:not([hidden])')
    assert.equal(await reads(page), 1)
    for (const delay of [3000, 6000, 12000, 24000, 48000, 60000, 60000]) await expectRetry(page, delay)
    await page.evaluate(() => {
      window.board.failure = '/changes/'
    })
    await expectRetry(page, 60000)
    assert.equal(await page.evaluate(() => window.board.polls), 1)
    assert.equal(await page.locator('#lanes .lane').count(), 0)
    await expectRetry(page, 3000)
  })

  test(`A ${status} in an open thread clears task data and backs off until recovery`, async (t) => {
    const page = await openPage(t, status, '/messages/')
    await page.click('#task-1')
    await page.waitForSelector('#error:not([hidden])')
    assert.equal(await page.locator('#thread').isVisible(), false)
    assert.equal(await page.locator('#lanes .lane').count(), 0)
    assert.equal(await reads(page), 1)
    await expectRetry(page, 3000)
    await expectRetry(page, 6000)
    await page.evaluate(() => {
      window.board.failure = '/messages/'
    })
    await expectRetry(page, 12000)
    await page.waitForSelector('#task-1')
    assert.equal(await page.locator('#error').isVisible(), false)
    await page.click('#task-1')
    await page.waitForSelector('#error:not([hidden])')
    await expectRetry(page, 3000)
  })
}

test('Transient failures retry every 3s, warn after 30s and resume polling immediately', async (t) => {
  const page = await openPage(t, 502, '/snapshot')
  assert.equal(await reads(page), 1)
  for (let i = 0; i < 9; i++) await expectRetry(page, 3000)
  await page.clock.runFor(2999)
  assert.equal(await page.locator('#error').isVisible(), false)
  await page.clock.runFor(1)
  assert.equal(await page.textContent('#error'), 'Board disconnected. Retrying…')
  assert.equal(await reads(page), 11)
  await page.evaluate(() => {
    window.board.failure = '/none'
  })
  await expectRetry(page, 3000)
  await page.waitForSelector('#task-1')
  assert.equal(await page.locator('#error').isVisible(), false)
  assert.equal(await page.evaluate(() => window.board.polls), 2)
})
