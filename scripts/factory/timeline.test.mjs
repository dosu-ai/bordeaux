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
    ['blocked', 18],
    ['unblocked', 16],
    ['claimed', 14],
    ['released', 13],
    ['claimed', 12],
    ['expired', 11],
    ['claimed', 11],
    ['completed', 10],
  ])
  task('3', 'completed', [['completed', 8]])
  task('4', 'blocked', [['blocked', 115]], 'Needs an owner')
  task('5', 'ready', [
    ['claimed', 58],
    ['released', 50],
    ['claimed', 45],
    ['expired', 30],
  ])
  task('6', 'waiting', [['created', 15]])
  task('7', 'canceled', [['canceled', 10]])
  task('8', 'failed', [['failed', 10]])
  task('9', 'claimed', [['claimed', 5]])
  tasks.at(-1).message.task.claim = { actor: actor.id, until: ago(-30) }
  const latest = { id: '11', re: '1', text: 'Latest reply', by: { actor: actor.id }, author: actor, createdAt: ago(65) }
  const older = { ...latest, id: '10', text: 'Older reply', createdAt: ago(70) }
  tasks[0].last = latest
  tasks[0].replies = 2
  tasks.at(-1).last = { ...latest, id: '12', re: '9' }
  tasks.at(-1).replies = 1
  const threadReads = []
  const snapshot = Promise.withResolvers()
  const thread = Promise.withResolvers()
  await page.route('**/*', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/snapshot') {
      await snapshot.promise
      return route.fulfill({ json: { tasks, events, cursor: '10' } })
    }
    if (path.startsWith('/messages/')) {
      threadReads.push(path)
      if (path !== '/messages/1') return route.abort()
      await thread.promise
      return route.fulfill({ json: { message: tasks[0].message, replies: [older, latest] } })
    }
    if (path.startsWith('/changes/')) return route.abort()
    const file = path === '/' ? 'index.html' : path.slice(1)
    return route.fulfill({ path: fileURLToPath(new URL(file, import.meta.url)) })
  })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('https://factory.test/')
  assert.ok(await page.isVisible('#ruler'))
  const pour = page.locator('#pour')
  assert.ok(await pour.isVisible())
  assert.ok(await page.isVisible('#caption'))
  assert.ok(await pour.evaluate((el) => el.getAnimations({ subtree: true }).length > 0))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await pour.evaluate((el) => el.getAnimations({ subtree: true }).length), 0)
  assert.equal(await page.isVisible('.empty'), false)
  await page.click('[data-filter="closed"]')
  assert.equal(await page.getAttribute('[data-filter="closed"]', 'aria-pressed'), 'true')
  assert.equal(await page.isVisible('#scopes .count'), false)
  await page.click('[data-filter="open"]')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await pour.evaluate((el) => el.getAnimations({ subtree: true }).forEach((animation) => animation.pause()))
  snapshot.resolve()
  await page.waitForSelector('#task-1')
  assert.equal(await pour.count(), 0)
  const open = page.getByRole('button', { name: /^Open / })
  const closed = page.getByRole('button', { name: /^Closed / })
  const choices = page.locator('#statusChoices')
  const choose = async (status) => {
    await page.click('#statusButton')
    await choices.locator(`[data-filter="${status}"]`).click()
    assert.equal(await choices.isVisible(), false)
  }
  assert.equal(await open.getAttribute('aria-pressed'), 'true')
  assert.equal(await open.locator('.count').textContent(), '4')
  assert.equal(await closed.locator('.count').textContent(), '4')
  await closed.click()
  assert.deepEqual(await page.locator('.lane').evaluateAll((rows) => rows.map((r) => r.dataset.task).sort()), [
    '2',
    '3',
    '7',
    '8',
  ])
  await page.keyboard.press('f')
  await choices.locator('button:focus').waitFor()
  await page.keyboard.press('End')
  assert.equal(await choices.locator('button:focus').getAttribute('data-filter'), 'canceled')
  await page.keyboard.press('Escape')
  await page.waitForSelector('#statusButton:focus')
  assert.equal(await closed.getAttribute('aria-pressed'), 'true')
  await open.click()
  assert.deepEqual(await page.locator('.lane').evaluateAll((rows) => rows.map((r) => r.dataset.task).sort()), [
    '1',
    '5',
    '6',
    '9',
  ])
  await page.click('button[data-view="feed"]')
  assert.equal(await page.locator('.event[data-task="2"]').count(), 0)
  assert.equal(await page.locator('.event[data-task="9"]').count(), 1)
  await choose('completed')
  assert.equal(await page.locator('.event[data-task="2"]').count(), 11)
  await page.click('button[data-view="tasks"]')
  assert.equal(await page.locator('.lane').count(), 2)
  await choose('all')
  assert.equal(await page.locator('.lane').count(), 8)
  const lane = page.locator('#task-1')
  assert.equal(await lane.locator('.bar').count(), 2)
  const track = await lane.locator('.track').boundingBox()
  const wait = await lane.locator('.bar.blocked').boundingBox()
  assert.ok(Math.abs(wait.width / track.width - 0.25) < 0.01)
  const completed = page.locator('#task-2')
  const purple = await completed.locator('.state').evaluate((el) => getComputedStyle(el).color)
  const blocked = await lane.locator('.bar.blocked').evaluate((el) => getComputedStyle(el).backgroundColor)
  const colors = await completed
    .locator('.bar')
    .evaluateAll((bars) => bars.map((bar) => getComputedStyle(bar).backgroundColor))
  assert.deepEqual(colors, [purple, blocked, purple, purple, purple])
  const runs = await completed
    .locator('.run')
    .evaluateAll((groups) =>
      groups.map((group) => [...group.children].map((bar) => bar.getBoundingClientRect().toJSON())),
    )
  assert.deepEqual(
    runs.map((run) => run.length),
    [2, 1, 2],
  )
  assert.ok(runs[1][0].right < runs[2][0].left)
  assert.equal(runs[2][0].right, runs[2][1].left)
  assert.notEqual(await page.locator('#task-9 .bar').evaluate((bar) => getComputedStyle(bar).backgroundColor), purple)
  assert.equal(await page.locator('#task-3 .bar').count(), 0)
  assert.equal(await page.locator('#task-3 .point').count(), 1)
  assert.equal(await page.locator('#task-4').count(), 0)
  assert.equal(await page.locator('#older').count(), 0)
  assert.equal(await lane.locator('.bar.claimed .elapsed').textContent(), 'Claimed · 45m 0s')
  assert.match(await page.innerText('#task-5'), /Lease expired/)
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    assert.equal(await page.locator('#tasks').evaluate((el) => el.scrollWidth === el.clientWidth), true)
    assert.equal(await page.isVisible('#feed'), false)
    const [claim, block] = await lane.locator('.bar').evaluateAll((bars) =>
      bars.map((bar) => {
        const style = getComputedStyle(bar)
        const { left, right } = bar.getBoundingClientRect()
        return { left, right, start: style.borderTopLeftRadius, end: style.borderTopRightRadius }
      }),
    )
    assert.equal(claim.right, block.left)
    assert.equal(claim.end, '0px')
    assert.equal(block.start, '0px')
    const [first, second] = await page
      .locator('#task-5 .bar')
      .evaluateAll((bars) => bars.map((bar) => bar.getBoundingClientRect()))
    assert.ok(first.right < second.left)
  }
  for (const id of ['5', '9', '9']) {
    await page.click('#task-' + id)
    assert.equal(await pour.count(), 0)
    assert.equal(await page.innerText('.thread h3'), id === '5' ? '0 replies' : '1 reply')
    if (id === '9') assert.equal(await page.innerText('.thread article p'), 'Latest reply')
    await page.keyboard.press('Escape')
    await page.waitForSelector('#task-' + id + ':focus')
  }
  await lane.click()
  assert.match(await page.innerText('.thread'), /Waiting on review/)
  assert.deepEqual(await page.locator('.thread article p').allTextContents(), ['Latest reply'])
  assert.equal(await pour.count(), 0)
  const title = await page.locator('.thread h2').elementHandle()
  const top = (await title.boundingBox()).y
  const bounds = await page.locator('#thread').boundingBox()
  thread.resolve()
  await page.locator('.thread article').nth(1).waitFor()
  assert.equal(await title.evaluate((el) => el.isConnected), true)
  assert.equal((await title.boundingBox()).y, top)
  assert.deepEqual(await page.locator('#thread').boundingBox(), bounds)
  assert.deepEqual(await page.locator('.thread article p').allTextContents(), ['Latest reply', 'Older reply'])
  await page.keyboard.press('Escape')
  await page.waitForSelector('#task-1:focus')
  await lane.click()
  assert.equal(await page.locator('.thread article').count(), 2)
  await page.keyboard.press('Escape')
  await page.waitForSelector('#task-1:focus')
  assert.deepEqual(threadReads, ['/messages/1'])
  await choose('blocked')
  await page.click('#windowButton')
  await page.click('[data-minutes="360"]')
  assert.equal(await page.locator('.lane').count(), 2)
  assert.equal(await page.locator('#task-4 .bar.blocked').count(), 1)
  await page.click('button[data-view="feed"]')
  assert.equal(await page.isVisible('#tasks'), false)
  assert.equal(await page.locator('.event[data-task="2"]').count(), 0)
  assert.equal(await page.locator('.event[data-task="1"]').count(), 4)
  await page.click('#windowButton')
  await page.fill('#amount', '0')
  await page.click('#apply')
  assert.ok(await page.isVisible('#windowPicker'))
  await page.fill('#amount', '23')
  await page.selectOption('#unit', '1')
  await page.click('#apply')
  assert.equal(await page.locator('.event').count(), 1)
  assert.equal(await page.textContent('#selection .count'), '1')
  await page.click('#clearStatus')
  assert.equal(await open.getAttribute('aria-pressed'), 'true')
  await page.reload()
  await page.waitForSelector('#task-1')
  assert.equal(await page.textContent('#windowLabel'), 'Last 23 min')
  assert.equal(await page.locator('.lane').count(), 3)
  await page.click('#windowButton')
  await page.fill('#amount', '1')
  await page.click('#apply')
  assert.equal(await page.locator('.lane').count(), 1)
  assert.equal(await page.locator('#task-9 .bar.claimed .elapsed').textContent(), 'Claimed · 1m 0s')
  await page.click('button[data-view="feed"]')
  assert.equal(await open.locator('.count').textContent(), '0')
  assert.equal(await page.locator('.event').count(), 0)
  await page.click('button[data-view="tasks"]')
  await choose('blocked')
  assert.equal(await page.locator('.lane').count(), 0)
})
