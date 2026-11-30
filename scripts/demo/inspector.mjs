// The inspector half of the README demo: bea, in the inspector, watching what ada does in a
// terminal, then replying. It writes timed frames, since Playwright's video stays at 1x.
//
// usage: node inspector.mjs <board url> <out dir> <incident id> <task id>
// out: frames/*.jpg, frames.json ({ file, t } per frame), marks.json, ready (when it's
// signed in and waiting), error.png (when a click target never showed).
import { chromium } from 'playwright-core'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [url, out, incident, task] = process.argv.slice(2)
const W = 1040, H = 680, SCALE = 1.5 // at 1040 CSS px the inspector keeps its three panes
const T = { timeout: 120_000 }

const browser = await chromium.launch({ channel: 'chrome', headless: true })
const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: SCALE, colorScheme: 'dark' })

// Headless Chrome draws no cursor: draw one that follows the mouse.
await context.addInitScript(() => {
  const add = () => {
    const c = document.createElement('div')
    c.innerHTML = '<svg width="18" height="24" viewBox="0 0 18 24"><path d="M1 1 L1 19 L6 14.5 L9.5 22 L12.5 20.7 L9 13.3 L16 13.3 Z" fill="#fff" stroke="#000" stroke-width="1.4" stroke-linejoin="round"/></svg>'
    Object.assign(c.style, { position: 'fixed', left: '0', top: '0', zIndex: 2147483647, pointerEvents: 'none', transform: 'translate(100px, 440px)', transition: 'scale 120ms' })
    document.documentElement.appendChild(c)
    addEventListener('mousemove', (e) => { c.style.transform = `translate(${e.clientX - 1}px, ${e.clientY - 1}px)` }, true)
    addEventListener('mousedown', () => { c.style.scale = '0.85' }, true)
    addEventListener('mouseup', () => { c.style.scale = '1' }, true)
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', add)
  else add()
})

const page = await context.newPage()
const t0 = Date.now()
const marks = {}
const mark = (k) => { marks[k] = Date.now() - t0 }
const sleep = (ms) => page.waitForTimeout(ms)

// A screenshot loop, about 30 fps at 1.5x. Playwright's video and Chrome's screencast both stay
// at 1x in headless Chrome, and a second CDP session's metrics override breaks mouse input.
mkdirSync(join(out, 'frames'), { recursive: true })
const frames = []
let recording = true
const recorder = (async () => {
  while (recording) {
    const t = Date.now()
    const data = await page.screenshot({ type: 'jpeg', quality: 93, caret: 'initial' }).catch(() => null)
    if (!data) continue
    const file = `frames/${String(frames.length).padStart(5, '0')}.jpg`
    writeFileSync(join(out, file), data)
    frames.push({ file, t })
  }
})()

let mouse = { x: 100, y: 440 }
async function click(locator) {
  await locator.waitFor({ state: 'visible', timeout: 15_000 }).catch(async (e) => {
    await page.screenshot({ path: join(out, 'error.png') })
    throw e
  })
  await locator.scrollIntoViewIfNeeded()
  const b = await locator.boundingBox()
  const to = { x: b.x + Math.min(b.width / 2, 40), y: b.y + b.height / 2 }
  for (let i = 1; i <= 22; i++) {
    const t = i / 22, e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2
    await page.mouse.move(mouse.x + (to.x - mouse.x) * e, mouse.y + (to.y - mouse.y) * e)
    await sleep(14)
  }
  mouse = to
  await sleep(180)
  await page.mouse.down(); await sleep(70); await page.mouse.up()
}
const text = (s) => page.getByText(s).first()
const visible = (locator) => locator.locator('visible=true')
const shows = (re) => page.waitForFunction((src) => new RegExp(src).test(document.body.innerText), re.source, T)

await page.goto(`${url}/inspect/login?id=2&login=bea`)
await text('the latest across every channel').waitFor()
await page.mouse.move(mouse.x, mouse.y)
await sleep(1500)
mark('ready')
writeFileSync(join(out, 'ready'), '')

// What ada does in terminal.tape, in order. Each step waits for the board, not the clock.
await text('web 1.43.0 is live in prod').waitFor(T); mark('deploy')
await sleep(1200)
await text('fixed: retries keep the key now').waitFor(T); mark('fix')
await sleep(900)
await click(visible(page.locator(`a[href="/inspect/c/errors-www?thread=${incident}"]`)).last())
await sleep(1700)
await click(visible(page.locator('a[href="/inspect/tasks"]')).first())
await sleep(700)
await click(visible(page.getByText('all', { exact: true })).first())
await shows(new RegExp(`(claimed|completed)\\s*#${task}\\b`)); mark('claimed')
await shows(new RegExp(`completed\\s*#${task}\\b`)); mark('completed')
await sleep(1300)
await click(visible(page.locator('a[href="/inspect/c/errors-www"]')).first())
await sleep(900)
await click(visible(page.getByText(/\d+ replies/)).first())
await sleep(900)
await click(page.getByPlaceholder('reply to thread…'))
await sleep(300)
await page.keyboard.type('nice work, closing this out', { delay: 55 })
await sleep(500)
await page.keyboard.press('Enter'); mark('reply')
await sleep(4500)
mark('end')

recording = false
await recorder
await browser.close()
writeFileSync(join(out, 'frames.json'), JSON.stringify(frames))
writeFileSync(join(out, 'marks.json'), JSON.stringify({ t0, ...marks }, null, 2))
