// Bedrock-Accounts im Dashboard: eigenes Inventar und Formulare vom Server.
//
// Auf Servern mit Geyser (Bedrock-Spieler auf einem Java-Server) kommt das Inventar als
// Bedrock-Pakete (inventory_content / inventory_slot). Java-Dialoge (z.B. /rules) und Menüs von
// Plugins kommen als Bedrock-Formular (modal_form_request: ein kleiner JSON-Text mit Titel,
// Knöpfen und Eingabefeldern). Diese Datei merkt sich beides pro Verbindung und liefert es in
// derselben Form wie bei Java-Accounts (ingame.js / dialoge.js) - das Dashboard zeigt es mit
// denselben Bausteinen an. Items lassen sich hier nur ansehen, nicht verschieben.
'use strict'

const ingame = require('./ingame')

let NAMES = {}
try { NAMES = require('./bedrock-namen') } catch (e) { NAMES = {} }

// Pakete, die dafür gelesen werden müssen. Alle kommen selten (beim Einloggen, wenn sich das
// Inventar ändert, wenn ein Formular aufgeht) - kein Vergleich zu Bewegungen oder Chunks.
const PACKETS = ['item_registry', 'inventory_content', 'inventory_slot', 'player_hotbar', 'modal_form_request', 'clientbound_close_form']

const SLOT_COUNT = 46 // wie bei Java: 0 Ergebnis, 1-4 Crafting, 5-8 Rüstung, 9-35 Inventar, 36-44 Schnellleiste, 45 Zweithand
const MAX_FORM_JSON = 64 * 1024
const MAX_BUTTONS = 100
const MAX_ELEMENTS = 64
const MAX_LORE_LINES = 12
const MAX_CONTENTS = 64

// ---------- Java-Daten (Stapelgröße, Haltbarkeit, Stufen der Verzauberungen) ----------
let javaData = null
function java () {
  if (javaData !== null) return javaData
  try {
    const mc = require('minecraft-data')
    const versions = mc.supportedVersions && mc.supportedVersions.pc
    javaData = (versions && versions.length && mc(versions[versions.length - 1])) || false
  } catch (e) {
    javaData = false
  }
  return javaData
}

// Bedrock-Itemnummer -> Name, falls der Server keine Item-Liste schickt (ältere Versionen) oder
// sie nicht lesbar war: Vanilla-Items haben pro Version feste Nummern
const fallbackCache = new Map()
function fallbackNames (version) {
  if (!version) return null
  if (fallbackCache.has(version)) return fallbackCache.get(version)
  let map = null
  try {
    const d = require('minecraft-data')('bedrock_' + version)
    if (d && Array.isArray(d.itemsArray)) {
      map = new Map()
      for (const it of d.itemsArray) if (Number.isInteger(it.id) && typeof it.name === 'string') map.set(it.id, it.name)
    }
  } catch (e) {
    map = null
  }
  fallbackCache.set(version, map)
  return map
}

const ITEM_NAME_RE = /^[a-z0-9_.\-/]{1,64}$/
// Bedrock-Name (+ Datenwert) -> Java-Name, damit Bild und deutscher Name passen
function javaName (bedrockName, data) {
  const raw = String(bedrockName || '')
  const ns = raw.includes(':') ? raw.slice(0, raw.indexOf(':')) : 'minecraft'
  const name = raw.replace(/^[a-z0-9_.-]+:/, '')
  if (ns !== 'minecraft') return ITEM_NAME_RE.test(name) ? name : 'unknown'
  const d = Number.isInteger(data) && data > 0 ? data : 0
  const mapped = NAMES[`${name}:${d}`] || NAMES[`${name}:0`]
  const out = mapped || name
  return ITEM_NAME_RE.test(out) ? out : 'unknown'
}

// ---------- Text mit Bedrock-Farbcodes (§) ----------
// Wie im Chat: [{ t, c, b, i }]. Bedrock kennt zusätzlich Materialfarben (§g ... §v); §m und §n
// sind dort Farben (Redstone, Kupfer), kein Durchstreichen/Unterstreichen. Formate bleiben bei
// einem Farbwechsel erhalten, §r setzt alles zurück.
const COLORS = {
  0: '#000000', 1: '#0000AA', 2: '#00AA00', 3: '#00AAAA', 4: '#AA0000', 5: '#AA00AA', 6: '#FFAA00', 7: '#AAAAAA',
  8: '#555555', 9: '#5555FF', a: '#55FF55', b: '#55FFFF', c: '#FF5555', d: '#FF55FF', e: '#FFFF55', f: '#FFFFFF',
  g: '#DDD605', h: '#E3D4D1', i: '#CECACA', j: '#443A3B', m: '#971607', n: '#B4684D', p: '#DEB12D', q: '#47A036',
  s: '#2CBAA8', t: '#21497B', u: '#9A5CC6', v: '#EB7114',
}
const CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f]/g
const MAX_SEGS = 200
function bedrockLine (raw, max = 300, { newlines = false } = {}) {
  let str = typeof raw === 'string' ? raw : (raw === undefined || raw === null ? '' : String(raw))
  str = str.replace(/\r\n?/g, '\n').replace(CONTROL_RE, '')
  if (!newlines) str = str.replace(/\n/g, ' ')
  const segs = []
  let style = {}
  let buf = ''
  let total = 0
  let styled = false
  const push = () => {
    if (!buf || total >= max) { buf = ''; return }
    const t = buf.slice(0, max - total)
    total += t.length
    buf = ''
    const last = segs[segs.length - 1]
    if (last && last.c === style.c && !!last.b === !!style.b && !!last.i === !!style.i) { last.t += t; return }
    if (segs.length >= MAX_SEGS) return
    const seg = { t }
    if (style.c) seg.c = style.c
    if (style.b) seg.b = 1
    if (style.i) seg.i = 1
    segs.push(seg)
  }
  for (let k = 0; k < str.length; k++) {
    const ch = str[k]
    if (ch === '§') {
      if (k + 1 >= str.length) break
      const code = str[k + 1].toLowerCase()
      k++
      let next = null
      if (COLORS[code]) next = { ...style, c: COLORS[code] }
      else if (code === 'r') next = {}
      else if (code === 'l') next = { ...style, b: true }
      else if (code === 'o') next = { ...style, i: true }
      else next = style // §k (verschleiert) und Unbekanntes: einfach weglassen
      push()
      if (next !== style) styled = true
      style = next
      continue
    }
    buf += ch
  }
  push()
  const text = segs.map((s) => s.t).join('')
  return styled ? { text, segs } : { text }
}

// ---------- Items ----------
// Verzauberungen: Bedrock zählt sie durch (Reihenfolge wie bei Geyser, BedrockEnchantment)
const ENCHANTS = ['protection', 'fire_protection', 'feather_falling', 'blast_protection', 'projectile_protection', 'thorns',
  'respiration', 'depth_strider', 'aqua_affinity', 'sharpness', 'smite', 'bane_of_arthropods', 'knockback', 'fire_aspect',
  'looting', 'efficiency', 'silk_touch', 'unbreaking', 'fortune', 'power', 'punch', 'flame', 'infinity', 'luck_of_the_sea',
  'lure', 'frost_walker', 'mending', 'binding_curse', 'vanishing_curse', 'impaling', 'riptide', 'loyalty', 'channeling',
  'multishot', 'piercing', 'quick_charge', 'soul_speed', 'swift_sneak', 'wind_burst', 'density', 'breach', 'lunge']
const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X']
function enchantList (list) {
  if (!Array.isArray(list)) return []
  const lang = ingame.germanNames()
  const reg = java()
  const out = []
  for (const e of list.slice(0, 16)) {
    if (!e || typeof e !== 'object') continue
    const id = Number(e.id)
    const lvl = Number(e.lvl) || 0
    const name = Number.isInteger(id) && ENCHANTS[id] ? ENCHANTS[id] : null
    if (!name) continue
    let label = lang && lang[`enchantment.minecraft.${name}`]
    if (!label && reg && reg.enchantmentsByName && reg.enchantmentsByName[name]) label = reg.enchantmentsByName[name].displayName
    if (!label) label = name.replace(/_/g, ' ')
    const max = reg && reg.enchantmentsByName && reg.enchantmentsByName[name] ? reg.enchantmentsByName[name].maxLevel : 0
    const levelText = max === 1 && lvl === 1 ? '' : (ROMAN[lvl] || String(lvl))
    out.push({ name, lvl, label: levelText ? `${label} ${levelText}` : label })
  }
  return out
}

// NBT von bedrock-protocol ({ type, value }) in normale Werte umwandeln
function simplify (tag, depth = 0) {
  if (!tag || typeof tag !== 'object' || depth > 12) return tag
  if (tag.type === 'compound') {
    const out = {}
    for (const [k, v] of Object.entries(tag.value || {})) out[k] = simplify(v, depth + 1)
    return out
  }
  if (tag.type === 'list') {
    const inner = tag.value || {}
    const arr = Array.isArray(inner.value) ? inner.value : []
    return arr.slice(0, 256).map((v) => simplify({ type: inner.type, value: v }, depth + 1))
  }
  if (tag.type === 'long' && Array.isArray(tag.value)) return tag.value
  return tag.value
}
function itemNbt (raw) {
  const ex = raw && raw.extra
  if (!ex || ex.has_nbt === 'false' || ex.has_nbt === false || !ex.nbt) return {}
  const n = ex.nbt.nbt !== undefined ? ex.nbt.nbt : ex.nbt
  try {
    const v = simplify(n)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch (e) {
    return {}
  }
}

const GLINT_ITEMS = new Set(['enchanted_golden_apple', 'enchanted_book', 'experience_bottle', 'nether_star', 'end_crystal', 'debug_stick'])
function baseInfo (name, slot, count) {
  const reg = java()
  const def = reg && reg.itemsByName ? reg.itemsByName[name] : null
  const label = ingame.germanName(name) || (def && def.displayName) || name.replace(/_/g, ' ')
  return { slot, name, label, count, stackSize: (def && def.stackSize) || 64, enchants: [], _def: def }
}
function displayOf (nbt) {
  const d = nbt && nbt.display && typeof nbt.display === 'object' ? nbt.display : {}
  return d
}

// Inhalt einer Shulkerkiste: Geyser schreibt ihn als "Items" ins NBT (Name, Count, Damage, Slot)
function shulkerContents (nbt) {
  const list = Array.isArray(nbt.Items) ? nbt.Items : []
  const items = []
  let highest = 0
  for (const e of list) {
    if (items.length >= MAX_CONTENTS) break
    if (!e || typeof e !== 'object' || typeof e.Name !== 'string') continue
    const count = Number(e.Count) || 0
    if (count <= 0) continue
    const slot = Number.isInteger(e.Slot) && e.Slot >= 0 && e.Slot < 256 ? e.Slot : items.length
    const info = baseInfo(javaName(e.Name, Number(e.Damage) || 0), slot, count)
    delete info._def
    const sub = e.tag && typeof e.tag === 'object' ? displayOf(e.tag) : {}
    if (typeof sub.Name === 'string' && sub.Name) {
      const l = bedrockLine(sub.Name, 64)
      if (l.text) { info.custom = l.text; if (l.segs) info.customSegs = l.segs }
    }
    items.push(info)
    highest = Math.max(highest, slot + 1)
  }
  return { kind: 'container', size: Math.max(27, highest), items, more: Math.max(0, list.length - items.length) || undefined }
}

// Ein Item aus einem Bedrock-Paket (ItemV4) -> dieselbe Form wie ingame.itemInfo bei Java
function itemInfo (raw, slot, names) {
  if (!raw || typeof raw !== 'object' || !raw.network_id) return null
  const count = Number(raw.count) || 0
  if (count <= 0) return null
  const bedrockName = (names && names.get(raw.network_id)) || null
  const name = bedrockName ? javaName(bedrockName, Number(raw.metadata) || 0) : 'unknown'
  const info = baseInfo(name, slot, count)
  const def = info._def
  delete info._def
  if (!bedrockName) info.label = `Unbekanntes Item (#${Number(raw.network_id)})`
  const nbt = itemNbt(raw)
  const disp = displayOf(nbt)
  if (typeof disp.Name === 'string' && disp.Name) {
    const l = bedrockLine(disp.Name, 64)
    if (l.text) { info.custom = l.text; if (l.segs) info.customSegs = l.segs }
  }
  if (Array.isArray(disp.Lore) && disp.Lore.length) {
    info.lore = disp.Lore.slice(0, MAX_LORE_LINES).map((x) => bedrockLine(x, 100))
  }
  info.enchants = enchantList(nbt.ench)
  // "ench" (auch leer) = glitzert, so setzt Geyser auch das Glitzern ohne Verzauberung
  if (Array.isArray(nbt.ench) || GLINT_ITEMS.has(name)) info.glint = true
  if (def && def.maxDurability) {
    const used = Math.max(0, Number(nbt.Damage) || 0)
    info.durability = { left: Math.max(0, def.maxDurability - used), max: def.maxDurability }
  }
  if (/(^|_)shulker_box$/.test(name)) {
    try { info.contents = shulkerContents(nbt) } catch (e) { /* ohne Inhalt */ }
  }
  return info
}

// ---------- Formulare ----------
const FORM_TYPES = new Set(['form', 'modal', 'custom_form'])
function parseForm (data) {
  if (typeof data !== 'string' || !data || data.length > MAX_FORM_JSON) return null
  let f
  try { f = JSON.parse(data) } catch (e) { return null }
  if (!f || typeof f !== 'object' || Array.isArray(f) || !FORM_TYPES.has(f.type)) return null
  return f
}
const str = (v) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v))
const num = (v, def) => (typeof v === 'number' && Number.isFinite(v) ? v : def)

// Eingaben eines Eingabe-Formulars ("custom_form") in der Reihenfolge des Servers.
// key = "f<Position>", damit die Antwort genau zur Position im Formular passt.
function customElements (form) {
  const content = Array.isArray(form.content) ? form.content.slice(0, MAX_ELEMENTS) : []
  return content.map((c, idx) => {
    const key = `f${idx}`
    const type = c && typeof c === 'object' ? c.type : null
    const label = bedrockLine(str(c && c.text), 200, { newlines: true })
    if (type === 'label' || type === 'header') return { idx, type, view: { kind: 'label', label: type === 'header' ? { ...label, header: true } : label } }
    if (type === 'divider') return { idx, type, view: { kind: 'label', label: { text: '──────────' } } }
    if (type === 'input') {
      const initial = str(c.default).replace(CONTROL_RE, '').slice(0, 2000)
      return { idx, type, view: { kind: 'text', key, label, labelVisible: true, width: 300, initial, maxLength: 2000, multiline: false, placeholder: bedrockLine(str(c.placeholder), 120).text } }
    }
    if (type === 'toggle') return { idx, type, view: { kind: 'boolean', key, label, initial: c.default === true } }
    if (type === 'dropdown' || type === 'step_slider') {
      const opts = (Array.isArray(c.options) ? c.options : Array.isArray(c.steps) ? c.steps : []).slice(0, MAX_BUTTONS)
      const def = Math.max(0, Math.min(opts.length - 1, Math.trunc(num(c.default, 0))))
      return { idx, type, size: opts.length, view: { kind: 'option', key, label, labelVisible: true, width: 300, initial: String(def), options: opts.map((o, i) => ({ id: String(i), display: bedrockLine(str(o), 120) })) } }
    }
    if (type === 'slider') {
      const lo = num(c.min, 0)
      const hi = Math.max(lo, num(c.max, lo))
      const step = num(c.step, 1) > 0 ? num(c.step, 1) : 1
      const initial = Math.max(lo, Math.min(hi, num(c.default, lo)))
      return { idx, type, lo, hi, stepSize: step, view: { kind: 'range', key, label, width: 300, start: lo, end: hi, lo, hi, step, initial } }
    }
    return { idx, type: 'unknown', view: { kind: 'unsupported', what: String(type || '?').slice(0, 40), label } }
  })
}

function formView (state) {
  const cur = state.form
  if (!cur) return null
  const f = cur.form
  const base = {
    seq: cur.seq,
    bedrock: true,
    title: bedrockLine(str(f.title), 120),
    body: [],
    inputs: [],
    buttons: [],
    columns: 1,
    canEscape: true,
    afterAction: 'close',
    waiting: false,
    unsupported: [],
  }
  if (f.type === 'form') {
    base.type = 'simple'
    if (str(f.content)) base.body.push({ kind: 'text', line: bedrockLine(str(f.content), 2000, { newlines: true }) })
    const buttons = Array.isArray(f.buttons) ? f.buttons.slice(0, MAX_BUTTONS) : []
    base.buttons = buttons.map((b, i) => ({ i, label: bedrockLine(str(b && b.text), 120, { newlines: true }), tooltip: null, width: 200, exit: false, what: 'form', detail: '' }))
  } else if (f.type === 'modal') {
    base.type = 'modal'
    if (str(f.content)) base.body.push({ kind: 'text', line: bedrockLine(str(f.content), 2000, { newlines: true }) })
    base.buttons = [str(f.button1), str(f.button2)].map((t, i) => ({ i, label: bedrockLine(t, 120), tooltip: null, width: 200, exit: false, what: 'form', detail: '' }))
    base.columns = 2
  } else {
    base.type = 'custom'
    const els = customElements(f)
    base.inputs = els.map((e) => e.view)
    const unsup = els.filter((e) => e.type === 'unknown').map((e) => e.view.what)
    if (unsup.length) base.unsupported = [...new Set(unsup)].map((w) => `Element „${w}“`)
    base.buttons = [{ i: 0, label: { text: 'Absenden' }, tooltip: 'Schickt die Eingaben an den Server (wie „Absenden“ im Spiel)', width: 200, exit: false, what: 'form', detail: '' }]
  }
  return base
}

const BAD_INPUT = /[\u0000-\u001f\u007f§]/
// Antwort auf ein Formular bauen - geprüft gegen das, was der Server geschickt hat
function buildResponse (form, button, values) {
  if (form.type === 'form') {
    const n = Array.isArray(form.buttons) ? Math.min(form.buttons.length, MAX_BUTTONS) : 0
    if (!Number.isInteger(button) || button < 0 || button >= n) throw new Error('Diesen Knopf gibt es nicht')
    return { data: String(button), label: bedrockLine(str(form.buttons[button] && form.buttons[button].text), 120).text }
  }
  if (form.type === 'modal') {
    if (button !== 0 && button !== 1) throw new Error('Diesen Knopf gibt es nicht')
    return { data: button === 0 ? 'true' : 'false', label: bedrockLine(str(button === 0 ? form.button1 : form.button2), 120).text }
  }
  if (button !== 0) throw new Error('Diesen Knopf gibt es nicht')
  const src = values && typeof values === 'object' && !Array.isArray(values) ? values : {}
  const out = []
  for (const e of customElements(form)) {
    const key = e.view.key
    const has = key && Object.prototype.hasOwnProperty.call(src, key)
    const v = has ? src[key] : undefined
    const name = (e.view.label && e.view.label.text) || key
    if (e.type === 'input') {
      const s = has ? v : e.view.initial
      if (typeof s !== 'string') throw new Error(`„${name}“ muss Text sein`)
      if (BAD_INPUT.test(s)) throw new Error(`„${name}“ enthält Zeichen, die im Spiel nicht erlaubt sind`)
      if (s.length > 2000) throw new Error(`„${name}“ ist zu lang`)
      out.push(s)
    } else if (e.type === 'toggle') {
      const b = has ? v : e.view.initial
      if (typeof b !== 'boolean') throw new Error(`„${name}“ muss an oder aus sein`)
      out.push(b)
    } else if (e.type === 'dropdown' || e.type === 'step_slider') {
      const i = Number(has ? v : e.view.initial)
      if (!Number.isInteger(i) || i < 0 || i >= e.size) throw new Error(`„${name}“: ungültige Auswahl`)
      out.push(i)
    } else if (e.type === 'slider') {
      let x = has ? v : e.view.initial
      if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error(`„${name}“ muss eine Zahl sein`)
      x = Math.max(e.lo, Math.min(e.hi, x))
      x = e.lo + Math.round((x - e.lo) / e.stepSize) * e.stepSize
      out.push(Math.round(Math.min(e.hi, x) * 1e6) / 1e6)
    } else {
      out.push(null) // Text, Überschrift, Trennlinie (und Unbekanntes): im Spiel auch null
    }
  }
  return { data: JSON.stringify(out), label: 'Absenden' }
}

// ---------- Pro Verbindung ----------
// client: bedrock-protocol-Client (oder der Stellvertreter aus bedrock-thread.js)
function track (client, opts = {}) {
  const state = {
    names: null, // Bedrock-Itemnummer -> Name (aus item_registry)
    inv: new Array(36).fill(null), // Fenster "inventory": 0-8 Schnellleiste, 9-35 Inventar
    armor: new Array(4).fill(null),
    offhand: null,
    quickBar: 0,
    seen: false, // schon ein Inventar-Paket bekommen?
    form: null, // { seq, id, form, at }
    seq: 0,
  }
  const log = typeof opts.onLog === 'function' ? opts.onLog : () => {}
  // Version erst beim Lesen holen: beim Thread-Client steht sie erst nach dem Start fest
  const version = () => opts.version || (client && client.options && client.options.version)

  const names = () => state.names || fallbackNames(version())
  const put = (windowId, slot, item) => {
    if (windowId === 'inventory' || windowId === 0) {
      if (slot >= 0 && slot < 36) state.inv[slot] = item
    } else if (windowId === 'armor' || windowId === 120) {
      if (slot >= 0 && slot < 4) state.armor[slot] = item
    } else if (windowId === 'offhand' || windowId === 119) {
      if (slot === 0) state.offhand = item
    } else {
      return false
    }
    return true
  }
  const safe = (fn) => (data) => {
    try { fn(data || {}) } catch (e) { log(`Bedrock-Paket nicht auswertbar (${e.message})`) }
  }

  client.on('item_registry', safe((p) => {
    const list = Array.isArray(p.itemstates) ? p.itemstates : []
    const map = new Map()
    for (const s of list) if (s && typeof s.name === 'string' && Number.isInteger(s.runtime_id)) map.set(s.runtime_id, s.name)
    if (map.size) state.names = map
  }))
  client.on('inventory_content', safe((p) => {
    const items = Array.isArray(p.input) ? p.input : []
    const w = p.window_id
    if (w === 'inventory' || w === 0) { state.inv = new Array(36).fill(null); state.seen = true }
    else if (w === 'armor' || w === 120) state.armor = new Array(4).fill(null)
    else if (w === 'offhand' || w === 119) state.offhand = null
    items.slice(0, 36).forEach((it, i) => put(w, i, it && it.network_id ? it : null))
  }))
  client.on('inventory_slot', safe((p) => {
    if (put(p.window_id, Number(p.slot), p.item && p.item.network_id ? p.item : null) && (p.window_id === 'inventory' || p.window_id === 0)) state.seen = true
  }))
  client.on('player_hotbar', safe((p) => {
    const s = Number(p.selected_slot)
    if ((p.window_id === 'inventory' || p.window_id === 0 || p.window_id === undefined) && Number.isInteger(s) && s >= 0 && s <= 8) state.quickBar = s
  }))
  client.on('modal_form_request', safe((p) => {
    const form = parseForm(p.data)
    if (!form) { log(`Formular vom Server nicht lesbar (${String(p.data || '').length} Zeichen)`); return }
    const id = Number(p.form_id)
    if (!Number.isInteger(id)) return
    // Wie im Spiel ist immer nur ein Formular offen - ein neues ersetzt das alte
    state.form = { seq: ++state.seq, id, form, at: Date.now() }
    const count = form.type === 'form' ? (Array.isArray(form.buttons) ? form.buttons.length : 0) : form.type === 'modal' ? 2 : (Array.isArray(form.content) ? form.content.length : 0)
    const kind = { form: 'Knöpfe', modal: 'Knöpfe', custom_form: 'Felder' }[form.type]
    log(`Formular vom Server: „${bedrockLine(str(form.title), 80).text}“ (${count} ${kind})`)
  }))
  client.on('clientbound_close_form', safe(() => { state.form = null }))

  const view = {
    state,
    hasInventory: () => state.seen,
    snapshot () {
      const n = names()
      const slots = new Array(SLOT_COUNT).fill(null)
      for (let i = 0; i < 36; i++) {
        const javaSlot = i < 9 ? 36 + i : i
        slots[javaSlot] = itemInfo(state.inv[i], javaSlot, n)
      }
      for (let i = 0; i < 4; i++) slots[5 + i] = itemInfo(state.armor[i], 5 + i, n)
      slots[45] = itemInfo(state.offhand, 45, n)
      return {
        slots,
        quickBar: state.quickBar,
        windowOpen: false,
        window: null,
        cursor: null,
        vehicle: null,
        inBoat: false,
        health: null,
        food: null,
        position: null,
        dimension: null,
        icons: ingame.iconsVersion(),
        bedrock: true,
        readOnly: true,
        waitingForServer: !state.seen,
      }
    },
    formSnapshot () {
      try { return formView(state) } catch (e) { return null }
    },
    // Knopf im Formular (seq = welches Formular, button = Nummer, values = Eingaben)
    formAction (seq, button, values) {
      const cur = state.form
      if (!cur || cur.seq !== seq) throw new Error('Das Formular ist nicht mehr offen')
      const r = buildResponse(cur.form, button, values)
      client.queue('modal_form_response', { form_id: cur.id, has_response_data: true, data: r.data, has_cancel_reason: false })
      state.form = null
      return { did: 'form', label: r.label, title: bedrockLine(str(cur.form.title), 80).text }
    },
    // Schließen wie das X im Spiel (der Server bekommt das mit)
    formClose (seq) {
      const cur = state.form
      if (!cur || (seq !== undefined && cur.seq !== seq)) return { wasOpen: false }
      client.queue('modal_form_response', { form_id: cur.id, has_response_data: false, has_cancel_reason: true, cancel_reason: 'closed' })
      state.form = null
      return { wasOpen: true, title: bedrockLine(str(cur.form.title), 80).text }
    },
  }
  return view
}

module.exports = { PACKETS, track, javaName, bedrockLine, itemInfo, parseForm, buildResponse, _formView: formView }
