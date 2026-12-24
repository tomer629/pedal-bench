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
async function visit(query = '', options = {}, before, during) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 860 }, ...options })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', m => m.type() === 'error' && errors.push(m.text()))
  // Record every sound that starts, and measure what comes out of the speakers.
  await page.addInitScript(() => {
    window.started = []
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (at, offset) { window.started.push({ at, offset, buffer: this.buffer, from: this.loopStart, to: this.loopEnd }); return start.apply(this, arguments) }
    const connect = AudioNode.prototype.connect
    // Keep every output sample with its time, to look for gaps and clicks.
    window.tape = []
    const record = async node => {
      const code = `registerProcessor('tape', class extends AudioWorkletProcessor { process([[x]]) { if (x) this.port.postMessage([currentTime, x.slice()]); return true } })`
      await node.context.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })))
      const recorder = new AudioWorkletNode(node.context, 'tape', { numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' })
      recorder.port.onmessage = e => window.tape.push(e.data)
      connect.call(node, recorder)
    }
    // The recording as one array. The browser itself can skip a moment under load: holes lists those.
    window.recording = () => {
      const rate = ctx.sampleRate, first = tape[0][0], at = t => Math.round((t - first) * rate), holes = []
      const out = new Float32Array(at(tape.at(-1)[0]) + 128)
      tape.forEach(([t, x], i) => { if (i && at(t) - at(tape[i - 1][0]) !== 128) holes.push(t); out.set(x, at(t)) })
      return { out, rate, first, holes }
    }
    // How loud the newest sound comes out next to its own clip, over the last 0.3 s
    window.gainNow = () => {
      const { out, rate, first } = recording(), v = started.at(-1), end = tape.at(-1)[0], rms = x => Math.sqrt(x.reduce((s, y) => s + y * y, 0) / x.length)
      const got = out.subarray(Math.round((end - 0.3 - first) * rate), Math.round((end - first) * rate))
      const x = v.buffer.getChannelData(0), from = v.offset + end - 0.3 - v.at, r = v.buffer.sampleRate
      return rms(got) / rms(x.subarray(Math.round(from * r), Math.round((from + 0.3) * r)))
    }
    AudioNode.prototype.connect = function (to) {
      if (to instanceof AudioDestinationNode && !window.meter) { window.meter = this.context.createAnalyser(); window.meter.fftSize = 32768; connect.call(this, window.meter); record(this) }
      return connect.apply(this, arguments)
    }
  })
  if (before) await before(page)
  await page.goto(base + query)
  if (during) await during(page)
  await page.waitForFunction(() => document.querySelector('#presets button') && [...document.querySelectorAll('#wave rect')].some(r => r.getAttribute('height') > 20))
  return page
}
const level = page => page.evaluate(() => { const x = new Float32Array(32768); window.meter.getFloatTimeDomainData(x); return Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length) })
const text = (page, id) => page.locator('#' + id).textContent()
const pressed = (page, name) => page.getByRole('button', { name, exact: true }).getAttribute('aria-pressed')
const count = page => page.evaluate(() => window.started.length)
const shot = async (page, name) => { if (process.env.SHOTS) { mkdirSync(join(root, 'shots'), { recursive: true }); await page.screenshot({ path: join(root, 'shots', name + '.png'), fullPage: true }) } }
const settle = page => page.waitForTimeout(900)

// Around every switch so far, the output never drops out or jumps, compared with the two clips themselves
// Different amps are out of step with each other, so their crossfade may dip briefly. Same-amp switches may not.
const smooth = async (page, what, span, floor) => {
const seams = await page.evaluate(SPAN => {
  const { out, rate, first, holes } = recording()
  const rms = x => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length)
  const jump = (x, r) => { let m = 0; for (let i = 1; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1])); return m * r }
  const heard = t => out.subarray(Math.round((t - first) * rate), Math.round((t - first + SPAN) * rate))
  // What a clip holds at time t, following its loop
  const clip = (v, t) => {
    const x = v.buffer.getChannelData(0), r = v.buffer.sampleRate, lo = Math.round(v.from * r), n = Math.round(v.to * r) - lo
    const at = Math.round((v.offset + t - v.at) * r) - lo
    return Float32Array.from({ length: Math.round(SPAN * r) }, (_, i) => x[lo + (((at + i) % n) + n) % n])
  }
  return started.slice(1).map((now, i) => {
    const was = started[i], gain = master.gain.value, r = now.buffer.sampleRate
    let quietest = 9, biggest = 0, natural = 0
    const audible = started.filter((v, j) => v.at < now.at + 0.07 && (j >= i || started[j + 1].at > now.at - 0.05)) // more than two in rapid switching
    for (let d = -0.02; d < 0.05; d += 0.0025) {
      if (now.at + d < was.at + 0.02) continue // the sound before this one was still starting
      const got = heard(now.at + d), parts = [clip(was, now.at + d), clip(now, now.at + d)]
      quietest = Math.min(quietest, rms(got) / (gain * Math.min(...parts.map(rms))))
      biggest = Math.max(biggest, jump(got, rate))
      natural = Math.max(natural, gain * Math.max(...audible.map(v => jump(clip(v, now.at + d), r))))
    }
    return { dip: quietest, click: biggest / natural, skipped: holes.some(t => Math.abs(t - now.at) < 0.1) }
  }).filter(x => !x.skipped)
}, span)
assert(seams.length > 0, 'the browser skipped audio at every switch')
console.log(`${engine}: ${what} switches, quietest ${span * 1000} ms ${seams.map(x => x.dip.toFixed(2)).join(', ')} of the clips, sharpest step ${seams.map(x => x.click.toFixed(2)).join(', ')}`)
for (const { dip, click } of seams) assert(dip > floor && click < 1.5, `gap or click: ${what}`)
}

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
const s = await page.evaluate(() => window.started.map(({ at, offset }) => ({ at, offset })))
assert.equal(s.length, 4)
for (let i = 1; i < s.length; i++) {
  const drift = Math.abs((s[i].offset - s[i - 1].offset) - (s[i].at - s[i - 1].at))
  assert(drift < 0.0001, `lost its place by ${drift}s`)
}
assert.match(await text(page, 'face'), /SHO 15DRIVE 25LEVEL 77SAG 0BLOOM 0/)
assert.equal(await text(page, 'side-a'), 'A: Edge Crunch, hot parts')
assert(await level(page) > 0.005, 'silent after switching')
await smooth(page, 'preset and build', 0.005, 0.7)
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
await settle(page)
// A against a pinned sound through another amp
await page.click('#pin')
await page.selectOption('#amp', 'deluxe')
await settle(page)
assert.equal(await text(page, 'side-b'), 'B: Tight Liquid Lead into Roland JC-120')
await page.click('#side-b')
await settle(page)
await page.click('#side-a')
await settle(page)
// Someone running through the list as fast as the page allows
await page.evaluate(async () => { for (const b of [...document.querySelectorAll('#presets button')]) { b.click(); await new Promise(r => setTimeout(r, 5)) } })
await settle(page)
await smooth(page, 'footswitch, amp, A/B and rapid', 0.01, 0.25)

},
async 'volume matching'() {
const page = await visit('?preset=edge-crunch&amp=jc120')
await page.click('#play')
// Seek away from the loop point first, then measure each side.
const heard = async side => {
  await page.click('#side-' + side)
  await page.locator('#wave').click({ position: { x: 40, y: 20 } })
  await settle(page)
  return page.evaluate(() => gainNow())
}
const balance = async () => 20 * Math.log10(await heard('a') / await heard('b'))
const matched = await balance()
await page.click('#matched')
const natural = await balance()
const { offset_db } = JSON.parse(readFileSync(join(root, 'pedals/harmonic-sag-lead/pedal.json')))
const expected = offset_db['mayer-jc120-edge-crunch-typical']
assert(Math.abs(matched) < 0.1 && Math.abs(natural - expected) < 0.1, `matched ${matched.toFixed(1)} dB, natural ${natural.toFixed(1)} dB, should be 0 and ${expected} dB`)
},
async 'pinned B, blind test and share link'() {
let page = await visit('?preset=edge-crunch&build=hot&amp=jc120&part=honky')
await page.click('#pin')
await page.getByRole('button', { name: 'Big Room Lead', exact: true }).click()
assert.equal(await text(page, 'side-b'), 'B: Edge Crunch, hot parts')
assert.equal(await text(page, 'side-a'), 'A: Big Room Lead, hot parts')
await page.click('#matched')
const link = await page.evaluate(() => location.search)

// Blind test waits for both clips, gives nothing away, then scores
await page.evaluate(() => buffers.clear())
let release
const held = new Promise(r => { release = r })
await page.route('**/*.mp3*', async r => { await held; await r.continue() })
await page.click('#blind')
await page.waitForSelector('#test:not([hidden])')
for (const id of ['hear-1', 'hear-2', 'say-1', 'say-2']) assert(await page.locator('#' + id).isDisabled(), id + ' ready before the clips')
await page.click('#play')
await page.locator('#wave').click({ position: { x: 200, y: 20 } })
await page.waitForTimeout(200)
assert.equal(await count(page), 0, 'the blind test can be started before it is ready')
release()
await page.waitForFunction(() => !document.querySelector('#say-1').disabled)
await page.unrouteAll({ behavior: 'wait' })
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
// While music plays, every round starts out of silence at the same place, whichever sound comes first
for (const [chance, sound] of [[0.1, 'big-room-lead'], [0.9, 'edge-crunch'], [0.1, 'big-room-lead']]) {
  await page.evaluate(x => { Math.random = () => x }, chance)
  const before = await count(page), from = await page.evaluate(() => position())
  await page.click('#next')
  await page.waitForFunction(() => !document.querySelector('#say-1').disabled)
  await settle(page)
  assert.equal(await count(page), before + 1)
  const round = await page.evaluate(() => {
    const { out, rate, first } = recording(), at = started.at(-1).at
    return { sound: voice.sound.preset, kept: voice.offset, length: voice.length, before: Math.max(...out.subarray(Math.round((at - 0.015 - first) * rate), Math.round((at - 0.001 - first) * rate)).map(Math.abs)) }
  })
  assert.equal(round.sound, sound)
  const moved = (round.kept - from + round.length) % round.length
  assert(moved < 0.5, `the round moved ${moved.toFixed(2)} s from where the music was`)
  assert(round.before < 1e-4, `Sound 1 fades in from another sound (${round.before})`)
  await page.click('#say-2')
}
await page.click('#end')
assert(await page.locator('#test').isHidden())
await page.waitForFunction(() => [...document.querySelectorAll('#wave rect')].some(r => r.getAttribute('height') > 20))

// The link restores everything, in dark mode on a phone
page = await visit(link, { viewport: { width: 390, height: 844 }, colorScheme: 'dark', deviceScaleFactor: 2 })
assert.equal(await text(page, 'side-a'), 'A: Big Room Lead, hot parts')
assert.equal(await text(page, 'side-b'), 'B: Edge Crunch, hot parts')
assert.equal(await pressed(page, 'Volume matched'), 'false')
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
await page.click('#blind')
await page.waitForFunction(() => /needs both clips/.test(document.querySelector('#status').textContent))
assert(await page.locator('#test').isHidden())
await page.unrouteAll({ behavior: 'wait' })
await page.click('#play')
await settle(page)
assert(await level(page) > 0.005, 'no recovery after a failed download')
// Stop while a new guitar part loads: Play then starts that part at its beginning
await page.route('**/*.mp3*', async r => { await new Promise(x => setTimeout(x, 500)); await r.continue() })
await page.selectOption('#part', 'cream')
await page.click('#play')
await page.waitForTimeout(700)
await page.click('#play')
await settle(page)
assert.equal(await page.evaluate(() => started.at(-1).offset - loopOf(started.at(-1).buffer, 'cream').start), 0, 'the new part did not start at its beginning')
await page.unrouteAll({ behavior: 'wait' })
// The same when a blind test starts before the new part has loaded
await page.route('**/*.mp3*', async r => { await new Promise(x => setTimeout(x, 500)); await r.continue() })
await page.selectOption('#part', 'slow-solo')
await page.click('#blind')
await page.waitForFunction(() => !document.querySelector('#say-1').disabled)
await settle(page)
assert.deepEqual(await page.evaluate(() => [voice.part, voice.offset]), ['slow-solo', 0])
await page.click('#end')
await page.unrouteAll({ behavior: 'wait' })
await page.selectOption('#part', 'cream')
await settle(page)
// Changing the volume setting while a new part loads leaves the old sound at its own level
await page.route('**/*.mp3*', async r => { await new Promise(x => setTimeout(x, 1500)); await r.continue() })
await page.click('#matched')
await page.waitForTimeout(500)
const own = () => page.evaluate(() => gainNow() / master.gain.value / levelOf(voice.sound, voice.part))
await page.selectOption('#part', 'hammer')
await page.click('#matched')
await page.click('#matched')
await page.waitForTimeout(600)
assert.equal(await page.evaluate(() => voice.part), 'cream')
assert(Math.abs(await own() - 1) < 0.02, 'the old sound took the new sound\'s level')
await page.unrouteAll({ behavior: 'wait' })
// When two pedals are picked quickly, the last one wins
let calls = 0
await page.route('**/pedal.json', async r => { if (++calls === 1) await new Promise(x => setTimeout(x, 600)); await r.continue() })
await page.evaluate(() => { const go = p => open('harmonic-sag-lead', new URLSearchParams({ preset: p })); return Promise.all([go('texas-push'), go('edge-crunch')]) })
assert.equal(await pressed(page, 'Edge Crunch'), 'true')
},
async 'circuits side by side'() {
const page = await visit('?pedal=touch-overdrive')
assert.equal(await text(page, 'h-build'), 'Circuit')
assert.equal(await text(page, 'side-a'), 'A: Big Chords, Ladder')
assert(await page.locator('#builds-about').isVisible())
await shot(page, 'circuits')
await page.click('#play')
await settle(page)
await page.click('#pin')
await page.getByRole('button', { name: 'Tube Screamer', exact: true }).click()
await settle(page)
assert.equal(await text(page, 'side-a'), 'A: Big Chords, Tube Screamer')
assert.equal(await text(page, 'side-b'), 'B: Big Chords, Ladder')
assert(await level(page) > 0.005, 'silent')
await page.getByRole('button', { name: 'State-variable', exact: true }).click()
await settle(page)
await smooth(page, 'circuit', 0.005, 0.5)
// Going back to a pedal whose builds are part spreads
await page.selectOption('#pedal', 'harmonic-sag-lead')
await page.waitForFunction(() => slug === 'harmonic-sag-lead')
assert.equal(await text(page, 'h-build'), 'Real parts vary')
assert.equal(await text(page, 'side-a'), 'A: Tight Liquid Lead')
},
async 'slow first load'() {
const page = await visit('', {}, async page => {
  await page.route('**/pedal.json', async r => { await new Promise(x => setTimeout(x, 700)); await r.continue() })
}, async page => {
  // Poke everything before the pedal has loaded
  await page.evaluate(() => { for (const x of document.querySelectorAll('header, main, .play')) if (!x.inert) throw new Error('usable too early') })
  await page.keyboard.press('Space')
  await page.mouse.click(400, 500)
})
await page.click('#play')
await settle(page)
assert(await level(page) > 0.005)
}
}

const results = await Promise.allSettled(Object.values(scenarios).map(run => run()))
await browser.close()
server.close()
Object.keys(scenarios).forEach((name, i) => console.log(results[i].status === 'fulfilled' ? 'pass' : 'FAIL', name, results[i].reason?.stack || ''))
const unexpected = errors.filter(e => !/ERR_FAILED/.test(e)) // the blocked downloads above
if (unexpected.length) console.log('Page errors:', unexpected)
process.exit(unexpected.length || results.some(r => r.status === 'rejected') ? 1 : 0)
