import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

test('Factory distinguishes claims, waits and missing history on one time scale', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const now = Date.parse('2026-01-01T12:00:00Z')
  await page.clock.setFixedTime(now)
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString()
  const actor = { id: '1', handle: 'dev/agent' }
  const tasks = []
  const events = []
  function task(id, state, changes, reason) {
    const message = {
      id,
      text: 'Check the build',
      by: { actor: actor.id },
      author: actor,
      channel: 'dev',
      createdAt: ago(120),
      task: { state, blocked: reason && { reason } },
    }
    tasks.push({ message, replies: 0 })
    for (const [action, minutes] of changes) {
      events.push({
        type: 'task.' + action,
        createdAt: ago(minutes),
        message,
        actor,
        cursor: String(events.length + 1),
      })
    }
  }
  task(
    '1',
    'blocked',
    [
      ['claimed', 75],
      ['blocked', 15],
    ],
    'Waiting on review',
  )
  task('2', 'completed', [
    ['claimed', 50],
    ['unblocked', 25],
    ['claimed', 20],
    ['completed', 10],
  ])
  task('3', 'completed', [['completed', 8]])
  task('4', 'blocked', [['blocked', 115]], 'Needs an owner')
  task('5', 'ready', [
    ['claimed', 45],
    ['expired', 30],
  ])
  task('6', 'waiting', [['created', 15]])
  task('7', 'canceled', [['canceled', 10]])
  task('8', 'failed', [['failed', 10]])
  task('9', 'claimed', [['claimed', 5]])
  tasks.at(-1).message.task.claim = { actor: actor.id, until: ago(-30) }
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/snapshot') return route.fulfill({ json: { tasks, events, cursor: '10' } })
    if (path === '/messages/1') return route.fulfill({ json: { message: tasks[0].message, replies: [] } })
    if (path.startsWith('/changes/')) return route.abort()
    const file = path === '/' ? 'index.html' : path.slice(1)
    return route.fulfill({ path: fileURLToPath(new URL(file, import.meta.url)) })
  })
  await page.goto('https://factory.test/')
  await page.waitForSelector('#task-1')
  assert.equal(await page.getAttribute('#filter-open', 'aria-pressed'), 'true')
  assert.equal(await page.innerText('#filter-open span'), '5')
  assert.deepEqual(await page.locator('.lane').evaluateAll((rows) => rows.map((r) => r.dataset.task).sort()), [
    '1',
    '4',
    '5',
    '6',
    '9',
  ])
  await page.click('button[data-view="feed"]')
  assert.equal(await page.locator('.event[data-task="2"]').count(), 0)
  assert.equal(await page.locator('.event[data-task="9"]').count(), 1)
  await page.click('#filter-completed')
  assert.equal(await page.locator('.event[data-task="2"]').count(), 4)
  await page.click('button[data-view="tasks"]')
  assert.equal(await page.locator('.lane').count(), 2)
  await page.click('#filter-all')
  assert.equal(await page.locator('.lane').count(), 9)
  const lane = page.locator('#task-1')
  assert.equal(await lane.locator('.bar').count(), 2)
  const track = await lane.locator('.track').boundingBox()
  const wait = await lane.locator('.bar.blocked').boundingBox()
  assert.ok(Math.abs(wait.width / track.width - 0.25) < 0.01)
  assert.equal(await page.locator('#task-2 .bar').count(), 1)
  assert.equal(await page.locator('#task-3 .bar').count(), 0)
  assert.equal(await page.locator('#task-3 .point').count(), 1)
  assert.match(await page.innerText('#task-4'), /Needs an owner/)
  assert.match(await page.innerText('#task-5'), /Lease expired/)
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    assert.equal(await page.locator('#tasks').evaluate((el) => el.scrollWidth === el.clientWidth), true)
    assert.equal(await page.isVisible('#feed'), false)
  }
  await lane.click()
  await page.waitForSelector('.thread')
  assert.match(await page.innerText('.thread'), /Waiting on review/)
  await page.keyboard.press('Escape')
  await page.waitForSelector('#task-1:focus')
  await page.click('#filter-blocked')
  await page.click('[data-hours="6"]')
  assert.equal(await page.locator('.lane').count(), 2)
  assert.equal(await page.locator('#task-4 .bar.blocked').count(), 1)
  await page.click('button[data-view="feed"]')
  assert.equal(await page.isVisible('#tasks'), false)
  assert.equal(await page.locator('.event[data-task="2"]').count(), 0)
  assert.equal(await page.locator('.event[data-task="1"]').count(), 3)
})
