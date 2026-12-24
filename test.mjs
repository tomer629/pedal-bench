// Drives the real page in a headless browser. ENGINE=webkit tests Safari's engine (macOS only: the
// Windows build has no Web Audio). CHANNEL picks the Chromium browser. SHOTS=1 saves screenshots.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import * as engines from 'playwright-core'

const root = import.meta.dirname
const pedals = JSON.parse(readFileSync(join(root, 'pedals.json')))

// Every sound the page can ask for exists, and nothing private is published.
for (const { id } of pedals) {
  const text = readFileSync(join(root, 'pedals', id, 'pedal.json'), 'utf8'), p = JSON.parse(text)
  for (const word of ['pair', 'netlist', 'MMBFJ', 'Vto']) assert(!text.includes(word), `${word} in ${id}/pedal.json`)
  let clips = 0
  for (const part of p.parts) for (const amp of p.amps) {
    assert(existsSync(join(root, 'off', `${part.id}-${amp.id}.mp3`)))
    for (const preset of p.presets) for (const build of p.builds) {
      const key = `${part.id}-${amp.id}-${preset.id}-${build.id}`
      assert(existsSync(join(root, 'pedals', id, key + '.mp3')), key)
      assert(Number.isFinite(p.offset_db[key]), key)
      clips++
    }
  }
  assert.equal(Object.keys(p.offset_db).length, clips)
  for (const x of p.presets) assert(x.knobs.length === p.knobs.length && x.knobs.every(v => v >= 0 && v <= 100))
  console.log(`${id}: ${clips} clips present`)
}

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.mp3': 'audio/mpeg' }
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^[\\/]+/, '') || 'index.html'
  const file = join(root, path)
  if (!file.startsWith(root) || !existsSync(file)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' }).end(readFileSync(file))
}).listen(0, '127.0.0.1')
await new Promise(r => server.once('listening', r))
const base = `http://127.0.0.1:${server.address().port}/`

const engine = process.env.ENGINE || 'chromium'
const browser = await engines[engine].launch(engine === 'chromium'
  ? { channel: process.env.CHANNEL || 'msedge', args: ['--autoplay-policy=no-user-gesture-required'] } : {})
const errors = []
async function visit(query = '', options = {}) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 860 }, ...options })
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', m => m.type() === 'error' && errors.push(m.text()))
  // Record every sound that starts, and measure what comes out of the speakers.
  await page.addInitScript(() => {
    window.started = []
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (at, offset) { window.started.push({ at, offset, now: performance.now() }); return start.apply(this, arguments) }
    const connect = AudioNode.prototype.connect
    AudioNode.prototype.connect = function (to) {
      if (to instanceof AudioDestinationNode && !window.meter) { window.meter = this.context.createAnalyser(); window.meter.fftSize = 32768; connect.call(this, window.meter) }
      return connect.apply(this, arguments)
    }
  })
  await page.goto(base + query)
  await page.waitForFunction(() => document.querySelector('#presets button') && [...document.querySelectorAll('#wave rect')].some(r => r.getAttribute('height') > 20))
  return page
}
const level = page => page.evaluate(() => { const x = new Float32Array(32768); window.meter.getFloatTimeDomainData(x); return Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length) })
const text = (page, id) => page.locator('#' + id).textContent()
const pressed = (page, name) => page.getByRole('button', { name, exact: true }).getAttribute('aria-pressed')
const count = page => page.evaluate(() => window.started.length)
const shot = async (page, name) => { if (process.env.SHOTS) { mkdirSync(join(root, 'shots'), { recursive: true }); await page.screenshot({ path: join(root, 'shots', name + '.png'), fullPage: true }) } }
const settle = page => page.waitForTimeout(900)

// Each scenario has its own page, so they run side by side.
const scenarios = {
async 'playback and switching'() {
const page = await visit()
assert.equal(await pressed(page, 'Tight Liquid Lead'), 'true')
assert.match(await text(page, 'face'), /SHO 60DRIVE 75LEVEL 34SAG 30BLOOM 15/)
await shot(page, 'desktop')
// Some browsers keep the silence an MP3 starts with. The loop has to skip it.
const lead = await page.evaluate(async () => {
  const b = await load(clipURL(current())), x = b.getChannelData(0), { start } = loopOf(b, state.part)
  return { ms: 1000 * (x.findIndex(v => Math.abs(v) > 0.002) / b.sampleRate - start), decoded: b.duration, start }
})
console.log(`${engine}: clip decodes to ${lead.decoded.toFixed(4)} s, loop skips ${lead.start.toFixed(4)} s, sound starts ${lead.ms.toFixed(1)} ms in`)
assert(lead.ms >= 0 && lead.ms < 15, 'loop start is off')
await page.click('#play')
await settle(page)
assert.equal(await text(page, 'play'), 'Stop')
assert(await level(page) > 0.005, 'silent')
assert.equal(await count(page), 1)

// Switching keeps the place in the music
for (const name of ['Syrupy Bloom', 'Edge Crunch', 'Hot parts']) {
  await page.getByRole('button', { name, exact: true }).click()
  await settle(page)
}
const s = await page.evaluate(() => window.started)
assert.equal(s.length, 4)
for (let i = 1; i < s.length; i++) {
  const drift = Math.abs((s[i].offset - s[i - 1].offset) - (s[i].at - s[i - 1].at))
  assert(drift < 0.002, `lost its place by ${drift}s`)
}
assert.match(await text(page, 'face'), /SHO 15DRIVE 25LEVEL 77SAG 0BLOOM 0/)
assert.equal(await text(page, 'side-a'), 'A: Edge Crunch, hot parts')
assert(await level(page) > 0.005, 'silent after switching')
// Seek and stop
await page.locator('#wave').click({ position: { x: 10, y: 20 } })
await settle(page)
assert(Number(await page.getAttribute('#wave', 'aria-valuenow')) < 25)
await page.click('#play')
assert.equal(await text(page, 'play'), 'Play')
const stopped = await count(page)
await settle(page)
assert.equal(await count(page), stopped)
assert(await level(page) < 0.0005, 'still sounding after Stop')
},
async 'footswitch and compare'() {
const page = await visit()
await page.click('#play')
await page.locator('#foot').click()
assert.equal(await page.getAttribute('#foot', 'aria-checked'), 'false')
assert.equal(await page.getAttribute('#side-b', 'aria-pressed'), 'true')
await settle(page)
await page.selectOption('#amp', 'jc120')
assert.equal(await page.getAttribute('#side-b', 'aria-pressed'), 'true', 'changing the amp keeps pedal off')
await page.locator('#foot').press('Enter')
assert.equal(await page.getAttribute('#foot', 'aria-checked'), 'true')

},
async 'volume matching'() {
const page = await visit('?preset=edge-crunch&amp=jc120')
await page.click('#play')
// Measure both sides over the same stretch of music.
const heard = async side => {
  await page.click('#side-' + side)
  await page.locator('#wave').click({ position: { x: 40, y: 20 } })
  await settle(page)
  return level(page)
}
const balance = async () => 20 * Math.log10(await heard('a') / await heard('b'))
const matched = await balance()
await page.click('#matched')
const natural = await balance()
const { offset_db } = JSON.parse(readFileSync(join(root, 'pedals/harmonic-sag-lead/pedal.json')))
const expected = offset_db['mayer-jc120-edge-crunch-typical']
assert(Math.abs(natural - matched - expected) < 0.7, `matched ${matched.toFixed(1)} dB, natural ${natural.toFixed(1)} dB, expected ${expected} dB apart`)
},
async 'pinned B, blind test and share link'() {
let page = await visit('?preset=edge-crunch&build=hot&amp=jc120&part=honky')
await page.click('#pin')
await page.getByRole('button', { name: 'Big Room Lead', exact: true }).click()
assert.equal(await text(page, 'side-b'), 'B: Edge Crunch, hot parts')
assert.equal(await text(page, 'side-a'), 'A: Big Room Lead, hot parts')
const link = await page.evaluate(() => location.search)

// Blind test gives nothing away, then scores
await page.click('#blind')
await page.waitForSelector('#test:not([hidden])')
await settle(page)
assert(await page.locator('#presets button').first().isDisabled())
for (const n of [2, 1, 2]) {
  await page.click('#hear-' + n)
  await settle(page)
  assert.equal(await page.evaluate(() => new Set([...document.querySelectorAll('#wave rect')].map(r => r.getAttribute('height'))).size), 1, 'waveform shows during the test')
  assert.match(await text(page, 'face'), /SHO 70/)
}
await shot(page, 'blind')
await page.click('#say-1')
assert.match(await text(page, 'verdict'), /^(Right|No): Sound [12] is A\. Score [01] of 1\./)
await page.click('#next')
await page.waitForFunction(() => !document.querySelector('#say-1').disabled)
await page.click('#end')
assert(await page.locator('#test').isHidden())
await page.waitForFunction(() => [...document.querySelectorAll('#wave rect')].some(r => r.getAttribute('height') > 20))

// The link restores everything, in dark mode on a phone
page = await visit(link, { viewport: { width: 390, height: 844 }, colorScheme: 'dark', deviceScaleFactor: 2 })
assert.equal(await text(page, 'side-a'), 'A: Big Room Lead, hot parts')
assert.equal(await text(page, 'side-b'), 'B: Edge Crunch, hot parts')
assert.equal(await page.inputValue('#part'), 'honky')
assert.equal(await page.inputValue('#amp'), 'jc120')
assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'scrolls sideways')
await page.locator('summary').click()
await shot(page, 'phone')

},
async 'bad link and failed download'() {
// A bad link falls back to the defaults
const page = await visit('?preset=nope&part=%3Cb%3E&amp=x&b=a.b.c.d&pedal=zzz')
assert.equal(await pressed(page, 'Tight Liquid Lead'), 'true')
assert.equal(await text(page, 'side-b'), 'B: pedal off')
// A failed download says so and recovers
await page.route('**/*.mp3*', r => r.abort())
await page.selectOption('#part', 'slide')
await page.waitForFunction(() => /did not load/.test(document.querySelector('#status').textContent))
await page.unroute('**/*.mp3*')
await page.click('#play')
await settle(page)
assert(await level(page) > 0.005, 'no recovery after a failed download')
}
}

const results = await Promise.allSettled(Object.values(scenarios).map(run => run()))
await browser.close()
server.close()
Object.keys(scenarios).forEach((name, i) => console.log(results[i].status === 'fulfilled' ? 'pass' : 'FAIL', name, results[i].reason?.stack || ''))
const unexpected = errors.filter(e => !/ERR_FAILED/.test(e)) // the blocked downloads above
if (unexpected.length) console.log('Page errors:', unexpected)
process.exit(unexpected.length || results.some(r => r.status === 'rejected') ? 1 : 0)
