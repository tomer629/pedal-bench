'use strict'
const $ = id => document.getElementById(id)
const FADE = 0.015            // seconds of crossfade when switching sounds
const AHEAD = 0.05            // schedule switches slightly ahead so they land on the exact sample
const MP3_DELAY = 1105 / 48000 // start-up samples some browsers leave in a decoded MP3
const BARS = 110

let pedal, slug
// A sound is {preset, build, amp, on}. B is null until pinned, and then means A with the pedal off.
const state = { a: null, b: null, part: null, side: 'a', matched: true }
let blind = null              // {first: which side is Sound 1, now: 1 or 2, done, right, rounds}

const find = (list, id) => list.find(x => x.id === id)
const sounds = () => ({ a: state.a, b: state.b || { ...state.a, on: false } })
const currentSide = () => blind ? (blind.now === 1 ? blind.first : other(blind.first)) : state.side
const other = side => side === 'a' ? 'b' : 'a'
const current = () => sounds()[currentSide()]
const same = (x, y) => x.on === y.on && x.amp === y.amp && (!x.on || (x.preset === y.preset && x.build === y.build))
const clipKey = (s, part = state.part) => `${part}-${s.amp}-${s.preset}-${s.build}`
const clipURL = s => (s.on ? `pedals/${slug}/${clipKey(s)}.mp3` : `off/${state.part}-${s.amp}.mp3`) + `?v=${pedal.version}`

function describe(s, beside) {
  const amp = beside && beside.amp !== s.amp ? ` into ${find(pedal.amps, s.amp).name}` : ''
  if (!s.on) return 'pedal off' + amp
  const name = find(pedal.builds, s.build).name
  // Builds are part spreads of one circuit, or with a builds_title, different circuits that always need naming.
  const build = pedal.builds_title ? `, ${name}` : s.build === pedal.builds[0].id ? '' : `, ${name.toLowerCase()}`
  return find(pedal.presets, s.preset).name + build + amp
}

// ---- audio ----
const decoder = new OfflineAudioContext(1, 1, 48000)
const buffers = new Map()     // url -> promise of a decoded clip, oldest first
let ctx, master, voice, playing = false, ticket = 0, resumeAt = 0

function load(url) {
  let clip = buffers.get(url)
  if (clip) buffers.delete(url)
  else {
    clip = fetch(url).then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer() })
      .then(b => decoder.decodeAudioData(b))
    clip.catch(() => buffers.delete(url))
  }
  buffers.set(url, clip)
  while (buffers.size > 24) buffers.delete(buffers.keys().next().value)
  return clip
}

function loopOf(buffer, part) {
  const seconds = find(pedal.parts, part).seconds
  const start = buffer.duration > seconds + 0.01 ? MP3_DELAY : 0
  return { start, length: Math.min(seconds, buffer.duration - start) }
}

// With matching off, clips keep their natural level. The loudest one sets full volume.
function levelOf(s, part) {
  if (state.matched || blind) return 1
  const { a, b } = sounds(), db = pedal.offset_db
  const top = Math.max(0, ...Object.keys(db)
    .filter(k => [a, b, s].some(x => k.startsWith(`${part}-${x.amp}-`))).map(k => db[k]))
  return 10 ** (((s.on ? db[clipKey(s, part)] : 0) - top) / 20)
}

const relevel = () => { if (voice) voice.gain.gain.setTargetAtTime(levelOf(voice.sound, voice.part), ctx.currentTime, 0.02) }
const position = (t = ctx && ctx.currentTime) => voice ? (Math.max(0, t - voice.at) + voice.offset) % voice.length : resumeAt

// Where the selected part should carry on from. A newly picked part starts at its beginning.
const place = () => voice && voice.part !== state.part ? 0 : position()

function release(v, t = ctx.currentTime) {
  v.out.gain.setValueAtTime(1, t) // its own gain, so it cannot disturb a fade-in that is still running
  v.out.gain.linearRampToValueAtTime(0, t + FADE)
  v.source.stop(t + FADE + 0.01)
}

function begin(buffer, s, from) {
  const { start, length } = loopOf(buffer, state.part)
  const at = ctx.currentTime + AHEAD
  const offset = (from ?? position(at)) % length
  const source = ctx.createBufferSource(), gain = ctx.createGain(), out = ctx.createGain()
  source.buffer = buffer
  source.loop = true
  source.loopStart = start
  source.loopEnd = start + length
  source.connect(gain).connect(out).connect(master)
  gain.gain.value = 0 // silent until the fade starts: rounding can let the source begin one sample early
  gain.gain.setValueAtTime(0, at)
  gain.gain.linearRampToValueAtTime(levelOf(s, state.part), at + FADE)
  if (voice) release(voice, at)
  source.start(at, start + offset)
  voice = { source, gain, out, at, offset, length, sound: s, part: state.part, url: clipURL(s) }
}

// Make what is heard and drawn match the state.
async function sync(from) {
  const mine = ++ticket, s = current(), url = clipURL(s), part = state.part
  const slow = setTimeout(() => { if (mine === ticket) say('Loading the clip...') }, 300)
  try {
    const buffer = await load(url)
    if (mine !== ticket) return
    say('')
    draw(blind ? null : buffer, part)
    if (playing && voice && voice.url === url && from === undefined) relevel()
    else if (playing) begin(buffer, s, from ?? (voice && voice.part !== part ? 0 : undefined))
    preload()
  } catch (e) {
    if (mine !== ticket) return
    stop()
    say('That clip did not load. Check your connection, then press Play.')
  } finally { clearTimeout(slow) }
}

function preload() {
  if (navigator.connection && navigator.connection.saveData) return
  const { a, b } = sounds()
  const circuits = pedal.builds_title ? pedal.builds.map(x => ({ ...a, on: true, build: x.id })) : []
  for (const s of [a, b, ...circuits, ...pedal.presets.map(p => ({ ...a, on: true, preset: p.id }))]) load(clipURL(s)).catch(() => {})
}

// Call straight from a click: phones only allow sound that a tap started.
function wake() {
  if (!ctx) {
    if (navigator.audioSession) navigator.audioSession.type = 'playback' // plays with the iPhone mute switch on
    ctx = new AudioContext()
    master = ctx.createGain()
    master.gain.value = volume()
    master.connect(ctx.destination)
  }
  return ctx.resume()
}

async function start() {
  playing = true
  $('play').textContent = 'Stop'
  await wake()
  if (playing && !voice) sync(resumeAt)
}

function stop() {
  resumeAt = place()
  if (voice) release(voice)
  voice = null
  playing = false
  $('play').textContent = 'Play'
}

const volume = () => $('volume').value ** 2

// ---- drawing ----
const NS = 'http://www.w3.org/2000/svg'
function el(tag, attrs, parent, text) {
  const e = document.createElementNS(NS, tag)
  for (const k in attrs) e.setAttribute(k, attrs[k])
  if (text !== undefined) e.textContent = text
  if (parent) parent.append(e)
  return e
}

let knobs = []
function buildFace() {
  const f = pedal.face, [w, h] = f.size, ink = f.ink
  const svg = el('svg', { viewBox: `-1 -5 ${w + 2} ${h + 6}`, role: 'group', 'aria-label': `${pedal.name} front` })
  const defs = el('defs', {}, svg)
  const paint = el('linearGradient', { id: 'paint', x1: 0, y1: 0, x2: 1, y2: 1 }, defs)
  f.colors.forEach((c, i) => el('stop', { offset: i, 'stop-color': c }, paint))
  const metal = el('radialGradient', { id: 'metal', cx: 0.4, cy: 0.35 }, defs)
  el('stop', { offset: 0, 'stop-color': '#f4f4f4' }, metal)
  el('stop', { offset: 1, 'stop-color': '#8b8b8b' }, metal)
  for (const [, x] of f.jacks) el('rect', { x: x - 4, y: -4.5, width: 8, height: 6, rx: 1, fill: '#8b8b8b' }, svg)
  el('rect', { width: w, height: h, rx: 5, fill: 'url(#paint)' }, svg)
  el('rect', { x: 1.2, y: 1.2, width: w - 2.4, height: h - 2.4, rx: 4.2, fill: 'none', stroke: '#fff', 'stroke-opacity': 0.14, 'stroke-width': 0.4 }, svg)
  const text = el('g', { fill: ink, 'text-anchor': 'middle', 'font-family': 'Georgia,serif' }, svg)
  for (const [name, x] of f.jacks) el('text', { x, y: 6, 'font-size': 2.5, opacity: 0.75 }, text, name)
  f.title.forEach((line, i) => el('text', { x: w / 2, y: f.title_y + 7 * i, 'font-size': 6, 'font-style': 'italic' }, text, line))
  knobs = pedal.knobs.map(({ name, at: [x, y] }) => {
    const g = el('g', { class: 'knob', role: 'img' }, svg)
    for (let i = 0; i <= 10; i++) {
      const a = (-150 + 30 * i) * Math.PI / 180
      el('line', { x1: x + 7.3 * Math.sin(a), y1: y - 7.3 * Math.cos(a), x2: x + 8.1 * Math.sin(a), y2: y - 8.1 * Math.cos(a), stroke: ink, 'stroke-width': 0.3, opacity: 0.7 }, g)
    }
    const turn = el('g', { class: 'turn' }, g)
    turn.style.transformOrigin = `${x}px ${y}px`
    el('circle', { cx: x, cy: y, r: 6.6, fill: '#17130f' }, turn)
    el('circle', { cx: x, cy: y, r: 5.2, fill: '#2b241d' }, turn)
    el('line', { x1: x, y1: y - 1.5, x2: x, y2: y - 6.2, stroke: '#fff', 'stroke-width': 0.9, 'stroke-linecap': 'round' }, turn)
    const label = el('text', { x, y: y + 11, 'text-anchor': 'middle', 'font-size': 2.7, fill: ink, 'font-family': 'system-ui' }, g)
    return { name, g, turn, label }
  })
  el('circle', { id: 'led', cx: f.led[0], cy: f.led[1], r: 2.1 }, svg)
  const [x, y] = f.footswitch
  const foot = el('g', { id: 'foot', role: 'switch', tabindex: 0, 'aria-label': 'Footswitch' }, svg)
  el('circle', { class: 'ring', cx: x, cy: y, r: 8.2, fill: '#6d6d6d' }, foot)
  el('circle', { cx: x, cy: y, r: 6.1, fill: 'url(#metal)' }, foot)
  foot.onclick = () => {
    if (blind) return
    if (state.b) change(current(), { on: !current().on })
    else { state.side = other(state.side); update() }
  }
  foot.onkeydown = e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); foot.onclick() } }
  $('face').replaceChildren(svg)
}

const bars = Array.from({ length: BARS }, (_, i) => el('rect', { x: 5 * i, width: 3, rx: 1.5 }, $('wave')))
function draw(buffer, part) {
  let loud = new Array(BARS).fill(0)
  if (buffer) {
    const x = buffer.getChannelData(0), { start, length } = loopOf(buffer, part), rate = buffer.sampleRate
    loud = loud.map((_, i) => {
      const from = Math.floor((start + length * i / BARS) * rate), to = Math.floor((start + length * (i + 1) / BARS) * rate)
      let sum = 0
      for (let j = from; j < to; j += 4) sum += x[j] * x[j]
      return Math.sqrt(4 * sum / (to - from))
    })
    const top = Math.max(...loud)
    loud = loud.map(v => v / top)
  }
  bars.forEach((b, i) => { const h = 3 + 33 * loud[i]; b.setAttribute('height', h); b.setAttribute('y', 20 - h / 2) })
}

function tick() {
  if (pedal) {
    const part = pedal.parts.find(p => p.id === (voice ? voice.part : state.part))
    const at = position() / (voice ? voice.length : part.seconds)
    const n = Math.floor(at * BARS)
    bars.forEach((b, i) => b.classList.toggle('past', i <= n && (playing || resumeAt > 0)))
    $('wave').setAttribute('aria-valuenow', Math.round(at * 100))
  }
  requestAnimationFrame(tick)
}

const say = text => { $('status').textContent = text }
const press = (button, on) => button.setAttribute('aria-pressed', on)

function render() {
  const { a, b } = sounds(), s = blind ? a : current()
  const preset = find(pedal.presets, s.preset)
  knobs.forEach((k, i) => {
    const v = preset.knobs[i]
    k.turn.style.transform = `rotate(${-150 + 3 * v}deg)`
    k.label.textContent = `${k.name} ${v}`
    k.g.setAttribute('aria-label', `${k.name} ${v} percent`)
  })
  const lit = !blind && s.on
  $('led').setAttribute('fill', lit ? '#ff3b2e' : '#3a1512')
  $('foot').setAttribute('aria-checked', lit)
  $('foot').setAttribute('aria-disabled', !!blind)
  $('face').classList.toggle('hide', !!blind)
  for (const x of $('presets').children) press(x, x.value === s.preset)
  for (const x of $('builds').children) press(x, x.value === s.build)
  $('about').textContent = preset.about
  $('builds-about').hidden = !pedal.builds_title && s.build === pedal.builds[0].id
  $('part').value = state.part
  $('amp').value = s.amp
  $('side-a').textContent = `A: ${describe(a, b)}`
  $('side-b').textContent = `B: ${describe(b, a)}`
  press($('side-a'), state.side === 'a')
  press($('side-b'), state.side === 'b')
  $('pin').textContent = state.b ? 'Set B back to pedal off' : 'Keep this sound as B, then change A'
  $('blind').disabled = same(a, b)
  $('blind').title = same(a, b) ? 'A and B are the same sound' : ''
  press($('matched'), state.matched || !!blind)
  $('matched').disabled = !!blind
  $('controls').disabled = !!blind
  $('compare').hidden = !!blind
  $('test').hidden = !blind
  if (blind) {
    $('question').textContent = `A is ${describe(a, b)}. B is ${describe(b, a)}. The order is shuffled. Which sound is A?`
    press($('hear-1'), blind.now === 1)
    press($('hear-2'), blind.now === 2)
    $('hear-1').disabled = $('hear-2').disabled = !blind.ready
    $('say-1').disabled = $('say-2').disabled = !blind.ready || blind.done
    $('next').hidden = !blind.done
  }
  const q = new URLSearchParams({ pedal: slug, preset: a.preset, part: state.part, amp: a.amp, build: a.build })
  if (!a.on) q.set('off', 1)
  if (state.side === 'b') q.set('side', 'b')
  if (!state.matched) q.set('level', 'natural')
  if (state.b) q.set('b', [b.preset, b.build, b.amp, b.on ? 1 : 0].join('.'))
  history.replaceState(null, '', '?' + q)
}

const update = () => { render(); sync() }
// Edits go to the sound you are hearing. The automatic B follows A, so its edits go to A.
function change(s, edit) {
  if (state.side === 'b' && state.b) state.b = { ...s, ...edit }
  else {
    state.a = { ...state.a, ...edit }
    if (edit.on) state.side = 'a'
  }
  update()
}
function unpin() {
  state.b = null
  state.side = state.a.on ? 'a' : 'b'
  state.a = { ...state.a, on: true }
}

// ---- blind test ----
async function newRound() {
  const old = blind || { right: 0, rounds: 0 }
  const wasPlaying = playing
  wake()
  // Fall silent first. Fading straight from a known sound into Sound 1 would give the answer away.
  ticket++
  resumeAt = place()
  if (voice) release(voice)
  voice = null
  const round = blind = { ...old, first: Math.random() < 0.5 ? 'a' : 'b', now: 1, done: false, ready: false }
  $('verdict').textContent = 'Loading both sounds...'
  render()
  draw(null)
  const { a, b } = sounds()
  try { await Promise.all([load(clipURL(a)), load(clipURL(b))]) } // so load time gives nothing away
  catch {
    if (blind !== round) return
    blind = null
    render()
    await sync() // redraws the waveform, and may leave a message of its own
    return say('The blind test needs both clips and one did not load. Check your connection and try again.')
  }
  if (blind !== round) return
  round.ready = true
  $('verdict').textContent = ''
  render()
  if (playing) sync()
  else if (!wasPlaying) start() // unless Stop was pressed while loading
}
function hear(n) { blind.now = n; render(); playing ? sync() : start() }
function answer(n) {
  const right = (n === 1) === (blind.first === 'a')
  blind.rounds++
  if (right) blind.right++
  blind.done = true
  $('verdict').textContent = `${right ? 'Right' : 'No'}: Sound ${blind.first === 'a' ? 1 : 2} is A. Score ${blind.right} of ${blind.rounds}. Guessing gets about half.`
  render()
}
function endTest() {
  if (blind.ready) state.side = currentSide()
  blind = null
  update()
}

// ---- setup ----
function options(select, list, group) {
  select.replaceChildren()
  let into = select, last
  for (const x of list) {
    if (group && x[group] !== last) { into = document.createElement('optgroup'); into.label = last = x[group]; select.append(into) }
    into.append(new Option(x.label || x.name, x.id))
  }
}
function buttons(box, list, pick) {
  box.replaceChildren(...list.map(x => {
    const b = document.createElement('button')
    b.type = 'button'; b.value = x.id; b.textContent = x.name; b.onclick = () => pick(x.id)
    return b
  }))
}

function readLink(q) {
  const ok = (list, id, fallback) => find(list, id) ? id : fallback
  const d = pedal.default
  state.part = ok(pedal.parts, q.get('part'), d.part)
  state.a = { preset: ok(pedal.presets, q.get('preset'), d.preset), build: ok(pedal.builds, q.get('build'), pedal.builds[0].id), amp: ok(pedal.amps, q.get('amp'), d.amp), on: q.get('off') !== '1' }
  const [preset, build, amp, on] = (q.get('b') || '').split('.')
  state.b = find(pedal.presets, preset) && find(pedal.builds, build) && find(pedal.amps, amp) ? { preset, build, amp, on: on !== '0' } : null
  state.side = q.get('side') === 'b' ? 'b' : 'a'
  if (!state.b && !state.a.on) unpin()
  state.matched = q.get('level') !== 'natural'
}

let opening = 0
async function open(id, q) {
  const mine = ++opening
  const r = await fetch(`pedals/${id}/pedal.json`, { cache: 'no-cache' })
  if (!r.ok) throw new Error(r.status)
  const next = await r.json()
  if (mine !== opening) return
  blind = null
  if (playing) stop()
  pedal = next
  slug = id
  resumeAt = 0
  document.title = `${pedal.name}: pedal test bench`
  readLink(q)
  buildFace()
  buttons($('presets'), pedal.presets, id => change(current(), { preset: id, on: true }))
  buttons($('builds'), pedal.builds, id => change(current(), { build: id, on: true }))
  options($('part'), pedal.parts)
  options($('amp'), pedal.amps, 'group')
  $('builds-about').textContent = pedal.builds_about
  $('h-build').textContent = pedal.builds_title || 'Real parts vary'
  $('limits').replaceChildren(...[
    `The pedal is a detailed circuit simulation at ${pedal.supply_v} V, not a recording of a built pedal. It adds no noise of its own, so any hiss comes from the guitar recording.`,
    'The knobs show each setting. Turning them is not possible yet.',
    'Amps are open captures of real amps, taken without a speaker. We added these speaker cabs: ' + pedal.amps.map(a => `${a.name}: ${a.cab_name}`).join('; ') + '.',
    'The captures do not say how hard the amp was driven, so we assumed a typical level. A real amp could break up earlier or later.',
    'The guitar is played back at one typical pickup strength. Hotter or weaker pickups push the pedal differently.',
    '"Volume matched" sets every clip to the same loudness. Turn it off to hear how much louder or quieter the pedal makes things.',
    pedal.builds_about,
    'Amp names say which gear was captured. No maker is connected with this page.'
  ].map(t => { const li = document.createElement('li'); li.textContent = t; return li }))
  $('credits').replaceChildren(...pedal.credits.map(c => {
    const li = document.createElement('li'), a = document.createElement('a')
    a.href = c.url; a.textContent = 'Source'; a.rel = 'noopener'
    li.append(c.text + ' ', a)
    return li
  }))
  update()
}

$('part').onchange = e => { state.part = e.target.value; resumeAt = 0; update() }
$('amp').onchange = e => change(current(), { amp: e.target.value })
$('side-a').onclick = () => { state.side = 'a'; update() }
$('side-b').onclick = () => { state.side = 'b'; update() }
$('pin').onclick = () => {
  if (state.b) unpin()
  else { state.b = { ...current() }; state.side = 'a' }
  update()
}
$('blind').onclick = newRound
$('hear-1').onclick = () => hear(1)
$('hear-2').onclick = () => hear(2)
$('say-1').onclick = () => answer(1)
$('say-2').onclick = () => answer(2)
$('next').onclick = newRound
$('end').onclick = endTest
const ready = () => pedal && (!blind || blind.ready)
$('play').onclick = () => { if (playing) stop(); else if (ready()) start() }
$('matched').onclick = () => { state.matched = !state.matched; render(); relevel() }
$('volume').value = 0.9
$('volume').oninput = () => { if (master) master.gain.setTargetAtTime(volume(), ctx.currentTime, 0.02) }

const wave = $('wave')
function seek(fraction) {
  if (!ready()) return
  const at = Math.min(0.999, Math.max(0, fraction)) * find(pedal.parts, state.part).seconds
  if (playing) sync(at); else resumeAt = at
}
const pointer = e => { const r = wave.getBoundingClientRect(); seek((e.clientX - r.left) / r.width) }
wave.onpointerdown = pointer
wave.onkeydown = e => {
  const step = { ArrowLeft: -0.05, ArrowRight: 0.05 }[e.key]
  if (step && pedal) { e.preventDefault(); seek((place() / find(pedal.parts, state.part).seconds + step + 1) % 1) }
}
document.addEventListener('keydown', e => {
  if (e.key === ' ' && e.target === document.body) { e.preventDefault(); $('play').click() }
})
$('share').onclick = async () => {
  try { await navigator.clipboard.writeText(location.href); say('Link copied. It opens with these exact settings.') }
  catch { say('Copy the address from the address bar. It opens with these exact settings.') }
}

async function main() {
  try {
    const list = await (await fetch('pedals.json', { cache: 'no-cache' })).json()
    const q = new URLSearchParams(location.search)
    options($('pedal'), list)
    const id = (find(list, q.get('pedal')) || list[0]).id
    $('pedal').value = id
    $('pedal').onchange = async e => {
      const id = e.target.value
      try { await open(id, new URLSearchParams()) }
      catch {
        if ($('pedal').value !== id) return // another pedal was picked meanwhile
        $('pedal').value = slug
        say('That pedal did not load. Check your connection and pick it again.')
      }
    }
    await open(id, q)
    for (const x of document.querySelectorAll('[inert]')) x.inert = false
  } catch (e) { say('The page could not load its pedal list. Reload to try again.'); console.error(e) }
}
draw(null)
tick()
main()
