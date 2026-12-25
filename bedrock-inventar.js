// Bedrock-Accounts im Dashboard: eigenes Inventar und Formulare vom Server.
//
// Auf Servern mit Geyser (Bedrock-Spieler auf einem Java-Server) kommt das Inventar als
// Bedrock-Pakete (inventory_content / inventory_slot). Java-Dialoge (z.B. /rules) und Menüs von
// Plugins kommen als Bedrock-Formular (modal_form_request: ein kleiner JSON-Text mit Titel,
// Knöpfen und Eingabefeldern). Diese Datei merkt sich beides pro Verbindung und liefert es in
// derselben Form wie bei Java-Accounts (ingame.js / dialoge.js) - das Dashboard zeigt es mit
// denselben Bausteinen an. Dazu kommen die Klicks mit dem Item in der Hand (benutzen, einsteigen,
// angreifen) - welche Entity gemeint ist, weiß bedrock-bewegung.js.
'use strict'

const ingame = require('./ingame')
const tuning = require('./bedrock-tuning')

let NAMES = {}
try { NAMES = require('./bedrock-namen') } catch (e) { NAMES = {} }

// Pakete, die dafür gelesen werden müssen. Fast alle kommen selten (beim Einloggen, wenn sich
// das Inventar ändert, wenn ein Fenster oder Formular aufgeht). update_attributes kommt auch bei
// jedem Mob, der Schaden nimmt - der Bedrock-Thread reicht davon nur die eigenen Werte weiter
// (bedrockTuning.slimEvent), ebenso von block_entity_data nur Blöcke mit eigenem Namen.
const PACKETS = ['item_registry', 'inventory_content', 'inventory_slot', 'player_hotbar', 'modal_form_request', 'clientbound_close_form',
  'start_game', 'update_attributes', 'block_entity_data', 'container_open', 'container_close', 'item_stack_response',
  'move_player', 'change_dimension', 'clientbound_map_item_data']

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
// Altes Bedrock-Item "skull": die Art steht in der Zusatznummer (wie früher bei Java)
const SKULLS = ['skeleton_skull', 'wither_skeleton_skull', 'zombie_head', 'player_head', 'creeper_head', 'dragon_head', 'piglin_head']
// Köpfe, deren Skin beim Server in Geyser eingetragen ist: eigenes Item "geyser_custom:player_skull_<Hash>",
// der Hash ist der Textur-Hash von Mojang (textures.minecraft.net/texture/<Hash>)
const CUSTOM_SKULL_RE = /^player_skull_([0-9a-f]{20,80})$/
function customSkullHash (bedrockName) {
  const m = CUSTOM_SKULL_RE.exec(String(bedrockName || '').replace(/^[a-z0-9_.-]+:/, '').toLowerCase())
  return m ? m[1] : null
}
function javaName (bedrockName, data) {
  const raw = String(bedrockName || '')
  const ns = raw.includes(':') ? raw.slice(0, raw.indexOf(':')) : 'minecraft'
  const name = raw.replace(/^[a-z0-9_.-]+:/, '')
  if (customSkullHash(raw)) return 'player_head'
  if (ns !== 'minecraft') return ITEM_NAME_RE.test(name) ? name : 'unknown'
  const d = Number.isInteger(data) && data > 0 ? data : 0
  if (name === 'skull') return SKULLS[d] || 'skeleton_skull'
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
  return { slot, name, label, count, stackSize: (def && def.stackSize) || 64, enchants: [], edible: ingame.isConsumable(name, reg) || undefined, _def: def }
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
  // Karte: Geyser schreibt die Nummer der Java-Karte als "map_uuid" ins Item, das Bild kommt per
  // clientbound_map_item_data (siehe track) - das Dashboard zeigt es wie bei Java
  if (/(^|_)map$/.test(name) && name !== 'map') {
    const id = tuning.mapIdOfRaw(raw)
    if (id !== undefined) info.map = { id }
  }
  // Spielerkopf mit bei Geyser eingetragenem Skin: der Hash im Item-Namen ist der Textur-Hash
  const skullHash = customSkullHash(bedrockName)
  if (skullHash) info.head = { tex: skullHash }
  // Spielerkopf: Geyser schickt keinen Skin, nur bei Köpfen ohne eigenen Namen den Namen des Spielers
  // ("<Name>'s Head" - der Account meldet sich auf Englisch an; ein eigener Name wäre kursiv).
  // Sonst bleibt es beim normalen Kopf-Bild (Steve).
  if (name === 'player_head' && info.custom && !skullHash) {
    const m = /^([A-Za-z0-9_]{1,16})'s Head$/.exec(info.custom)
    const italic = Array.isArray(info.customSegs) && info.customSegs.some((sg) => sg.i)
    if (m && !italic) {
      info.head = { name: m[1] }
      delete info.custom
      delete info.customSegs
    }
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

// ---------- Fenster (Truhen-Menüs von Plugins, Kisten ...) ----------
// Öffnet der Java-Server ein Fenster, setzt Geyser beim Bedrock-Spieler eine Platzhalter-Truhe
// (bzw. Trichter, Werfer) in die Nähe, schickt ihren Titel als Blockdaten (CustomName), öffnet
// sie (container_open) und schickt den Inhalt (inventory_content mit der Fensternummer).
// Kleine Menüs (1-2 Reihen, 4-5 Reihen) füllt Geyser auf 27 bzw. 54 Plätze auf - mit Items ohne
// Stapel-Nummer; die werden hier wieder abgeschnitten.
const WINDOW_NUM = { inventory: 0, first: 1, last: 100, offhand: 119, armor: 120, creative: 121, hotbar: 122, fixed_inventory: 123, ui: 124 }
const winNum = (w) => (typeof w === 'number' ? w : Object.prototype.hasOwnProperty.call(WINDOW_NUM, w) ? WINDOW_NUM[w] : NaN)
// Fenstertypen wie bei Java (das Dashboard kennt deren Namen und Aufbau)
function javaWindowType (bedrockType, size) {
  if (bedrockType === 'hopper') return 'hopper'
  if (bedrockType === 'dispenser' || bedrockType === 'dropper') return 'generic_3x3'
  if (bedrockType === 'container' && size % 9 === 0 && size >= 9 && size <= 54) return `generic_9x${size / 9}`
  return String(bedrockType || 'container')
}
// Fenster, in denen Klicks gehen (Geyser nennt die Plätze darin "container" = LEVEL_ENTITY)
const CLICK_TYPES = new Set(['container', 'hopper', 'dispenser', 'dropper'])
const MAX_WINDOW = 54
const CLICK_TIMEOUT_MS = 4000
// Eigenes Inventar bedienen: wie ein Spieler öffnet der Account es kurz (interact
// "open_inventory", Geyser antwortet mit container_open Nummer 0), klickt und schließt es wieder.
// Offen lassen geht nicht lange: Öffnet der Server währenddessen ein Menü, schließt Geyser das
// Inventar mit einem Block-Trick, den der Account nicht mitbekommt, und wartet auf die
// Bestätigung - darum schließt er es spätestens nach OWN_IDLE_MS (dann legt der Java-Server ein
// Item an der Maus zurück ins Inventar).
const OWN_OPEN_TIMEOUT_MS = 3000
const OWN_IDLE_MS = 15000
const EAT_WAIT_MS = 4500
const EYE_HEIGHT = 1.62 // Bedrock zählt die Position der Augen, Java die der Füße
const FAHRZEUG_NAMEN = {
  boat: 'Boot', chest_boat: 'Truhenboot', minecart: 'Lore', horse: 'Pferd', donkey: 'Esel', mule: 'Maultier', skeleton_horse: 'Skelettpferd',
  zombie_horse: 'Zombiepferd', pig: 'Schwein', strider: 'Schreiter', llama: 'Lama', trader_llama: 'Händlerlama', camel: 'Kamel', camel_husk: 'Kamelhusk',
  happy_ghast: 'Fröhlicher Ghast', nautilus: 'Nautilus', zombie_nautilus: 'Zombie-Nautilus', unknown: 'Fahrzeug',
}
const vehicleLabel = (typ) => FAHRZEUG_NAMEN[typ] || String(typ || '').replace(/_/g, ' ').slice(0, 40)
const DIMENSIONS = { 0: 'overworld', 1: 'nether', 2: 'end', overworld: 'overworld', nether: 'nether', end: 'end' }
const JAVA_DIMENSION = { overworld: 'overworld', nether: 'the_nether', end: 'the_end' }
const ALWAYS_EDIBLE = new Set(['potion', 'milk_bucket', 'honey_bottle', 'golden_apple', 'enchanted_golden_apple', 'chorus_fruit', 'suspicious_stew'])
// Item für Pakete, in denen Geyser nur die Art prüft (gehaltenes Item): ohne NBT
const AIR = { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0 }
const plainItem = (it) => (it && it.network_id ? {
  network_id: it.network_id,
  count: Number(it.count) || 1,
  metadata: Number(it.metadata) || 0,
  has_stack_id: false,
  block_runtime_id: Number(it.block_runtime_id) || 0,
  extra: { ...(it.extra || {}), has_nbt: false, nbt: undefined, can_place_on: [], can_destroy: [] },
} : AIR)
const sameItem = (a, b) => !!a && !!b && a.network_id === b.network_id && (Number(a.metadata) || 0) === (Number(b.metadata) || 0) &&
  JSON.stringify((a.extra && a.extra.nbt) || null) === JSON.stringify((b.extra && b.extra.nbt) || null)
const withCount = (item, count) => (count > 0 ? { ...item, count } : null)

// ---------- Pro Verbindung ----------
// client: bedrock-protocol-Client (oder der Stellvertreter aus bedrock-thread.js)
function track (client, opts = {}) {
  const state = {
    names: null, // Bedrock-Itemnummer -> Name (aus item_registry)
    inv: new Array(36).fill(null), // Fenster "inventory": 0-8 Schnellleiste, 9-35 Inventar
    armor: new Array(4).fill(null),
    offhand: null,
    cursor: null, // Item "an der Maus" (Fenster "ui", Platz 0)
    quickBar: 0,
    seen: false, // schon ein Inventar-Paket bekommen?
    health: null,
    food: null,
    window: null, // { id, raw, type, coords, title, items, size, seq }
    windowSeq: 0,
    named: new Map(), // "x,y,z" -> Titel (Blöcke mit eigenem Namen, die letzten paar)
    pending: null, // { requestId, before, resolve, timer }
    requestId: -1,
    early: null, // Inhalt eines Fensters, das noch nicht offen ist ({ id, items, at })
    form: null, // { seq, id, form, at }
    seq: 0,
    position: null, // { x, y, z, yaw } - Füße wie bei Java
    dimension: null, // overworld / nether / end
    vehicle: null, // worin/worauf der Account sitzt (Bedrock-Name, z.B. "boat")
    holding: false, // Rechtsklick wird gerade gedrückt gehalten
    sneaking: false,
    own: { open: false, waiter: null, timer: null }, // eigenes Inventar offen?
    pickedFrom: null, // woher das Item an der Maus kam (dorthin kommt es bevorzugt zurück)
  }
  const log = typeof opts.onLog === 'function' ? opts.onLog : () => {}
  // Version erst beim Lesen holen: beim Thread-Client steht sie erst nach dem Start fest
  const version = () => opts.version || (client && client.options && client.options.version)
  const ctx = {} // für slimEvent (eigene Nummer aus start_game)

  const names = () => state.names || fallbackNames(version())
  // Items aus fremden Namensräumen (z.B. eigene Items des Servers über Geyser) einmal ins Log -
  // so sieht man, warum ein Item ohne Bild erscheint
  const unknownSeen = new Set()
  const noteUnknown = (item) => {
    if (!item || !item.network_id || unknownSeen.size >= 50) return
    const nm = names()
    const n = nm ? nm.get(item.network_id) : null
    if (!n || /^minecraft:/.test(n) || !n.includes(':') || unknownSeen.has(n) || customSkullHash(n)) return
    unknownSeen.add(n)
    log(`Item ohne Vanilla-Namen vom Server: ${String(n).slice(0, 80)}`)
  }
  const put = (windowId, slot, item) => {
    noteUnknown(item)
    const w = winNum(windowId)
    if (w === 0) {
      if (slot >= 0 && slot < 36) state.inv[slot] = item
    } else if (w === 120) {
      if (slot >= 0 && slot < 4) state.armor[slot] = item
    } else if (w === 119) {
      if (slot === 0) state.offhand = item
    } else if (w === 124) {
      if (slot === 0) state.cursor = item
    } else if (state.window && w === state.window.id) {
      if (slot >= 0 && slot < MAX_WINDOW) state.window.items[slot] = item
    } else {
      return false
    }
    return true
  }
  // Jedes Paket einzeln absichern; im Haupt-Thread (ohne eigenen Thread) hier dieselbe Auswahl
  // wie im Bedrock-Thread (Leben nur vom eigenen Spieler usw.)
  const on = (name, fn) => client.on(name, (data) => {
    try {
      const d = tuning.slimEvent(name, data || {}, ctx)
      if (d !== null && d !== undefined) fn(d)
    } catch (e) {
      log(`Bedrock-Paket ${name} nicht auswertbar (${e.message})`)
    }
  })
  const real = (it) => (it && it.network_id ? it : null)

  on('start_game', (p) => { if (DIMENSIONS[p.dimension]) state.dimension = DIMENSIONS[p.dimension] })
  const setPosition = ({ x, y, z }, bedrockYaw) => {
    // nach einem Dimensionswechsel steht Geyser kurz auf (0, 32767, 0)
    if (![x, y, z].every(Number.isFinite) || y > 30000) return
    const yaw = Number.isFinite(bedrockYaw) ? Math.PI - (bedrockYaw * Math.PI) / 180 : null // wie mineflayer
    state.position = { x, y: y - EYE_HEIGHT, z, yaw }
  }
  on('move_player', (p) => setPosition(p.position || {}, p.yaw))
  // vom Account selbst ausgerechnet (Fallen, Rückstoß, Mitfahren - siehe bedrock-bewegung.js)
  on('afk_position', (p) => setPosition(p, p.yaw))
  on('afk_fahrzeug', (p) => { state.vehicle = p.typ || null })
  on('clientbound_map_item_data', (p) => {
    if (p && p.rgba && opts.onMap) opts.onMap(p)
  })
  // welche Karten der Paketfilter durchlassen soll (ohne eigenen Thread liest der Filter hier mit)
  for (const n of ['inventory_content', 'inventory_slot', 'container_close']) client.on(n, (p) => tuning.noteMapItems(client, n, p))
  on('change_dimension', (p) => {
    if (DIMENSIONS[p.dimension]) state.dimension = DIMENSIONS[p.dimension]
    state.position = null // die neue kommt gleich mit move_player
  })
  on('item_registry', (p) => {
    const list = Array.isArray(p.itemstates) ? p.itemstates : []
    const map = new Map()
    for (const s of list) if (s && typeof s.name === 'string' && Number.isInteger(s.runtime_id)) map.set(s.runtime_id, s.name)
    if (map.size) state.names = map
  })
  on('inventory_content', (p) => {
    const items = Array.isArray(p.input) ? p.input : []
    const w = winNum(p.window_id)
    if (w === 0) { state.inv = new Array(36).fill(null); state.seen = true }
    else if (w === 120) state.armor = new Array(4).fill(null)
    else if (w === 119) state.offhand = null
    else if (state.window && w === state.window.id) state.window.items = new Array(Math.min(items.length, MAX_WINDOW)).fill(null)
    else if (Number.isInteger(w) && w >= 1 && w <= 100) {
      // Inhalt kam vor dem Öffnen: kurz merken
      state.early = { id: w, items: items.slice(0, MAX_WINDOW).map(real), at: Date.now() }
      state.early.items.forEach(noteUnknown)
      return
    }
    items.slice(0, MAX_WINDOW).forEach((it, i) => put(p.window_id, i, real(it)))
  })
  on('inventory_slot', (p) => {
    if (put(p.window_id, Number(p.slot), real(p.item)) && winNum(p.window_id) === 0) state.seen = true
  })
  on('player_hotbar', (p) => {
    const s = Number(p.selected_slot)
    if ((p.window_id === undefined || winNum(p.window_id) === 0) && Number.isInteger(s) && s >= 0 && s <= 8) state.quickBar = s
  })
  on('update_attributes', (p) => {
    for (const a of p.attributes || []) {
      if (!Number.isFinite(a.current)) continue
      if (a.name === 'minecraft:health') state.health = Math.round(Math.max(0, a.current) * 10) / 10
      if (a.name === 'minecraft:player.hunger') state.food = Math.round(Math.max(0, a.current))
    }
  })
  on('block_entity_data', (p) => {
    const key = `${p.position.x},${p.position.y},${p.position.z}`
    state.named.delete(key)
    state.named.set(key, p.name)
    while (state.named.size > 16) state.named.delete(state.named.keys().next().value)
  })
  on('container_open', (p) => {
    const id = winNum(p.window_id)
    if (id === 0) {
      // eigenes Inventar ist offen (Antwort auf unser open_inventory)
      state.own.open = true
      if (state.own.waiter) state.own.waiter()
      return
    }
    if (!Number.isInteger(id) || id < 1 || id > 100) return
    state.own.open = false // ein Fenster vom Server ersetzt das eigene Inventar
    clearTimeout(state.own.timer)
    const c = p.coordinates || {}
    const titleRaw = state.named.get(`${c.x},${c.y},${c.z}`) || ''
    finishPending(true) // ein Klick, der das neue Fenster geöffnet hat (z.B. nächste Seite), ist angekommen
    const early = state.early && state.early.id === id && Date.now() - state.early.at < 3000 ? state.early.items : []
    state.early = null
    state.window = { id, raw: p.window_id, type: String(p.window_type || ''), title: titleRaw, items: early, seq: ++state.windowSeq }
    log(`Fenster vom Server: „${bedrockLine(titleRaw, 80).text || state.window.type}“`)
  })
  on('container_close', (p) => {
    if (state.window && winNum(p.window_id) === state.window.id) { state.window = null; finishPending(true) }
    if (winNum(p.window_id) === 0) { state.own.open = false; clearTimeout(state.own.timer) }
    // Schließt der Server das Fenster, bestätigt das echte Spiel das mit einem eigenen container_close.
    // Geyser wartet darauf - ohne die Bestätigung öffnet es danach kein Fenster mehr.
    // (Unser eigenes Schließen schickt Geyser mit server=false zurück - darauf nicht antworten.)
    if (p.server === true) {
      try { client.queue('container_close', { window_id: p.window_id, window_type: p.window_type || 'container', server: false }) } catch (_) {}
    }
  })
  on('item_stack_response', (p) => {
    for (const r of Array.isArray(p.responses) ? p.responses : []) {
      const pend = state.pending
      if (!pend || r.request_id !== pend.requestId) continue
      if (r.status !== 'ok') {
        // abgelehnt: so tun, als wäre nichts passiert (Geyser schickt den richtigen Stand nach)
        state.inv = pend.before.inv
        state.armor = pend.before.armor
        state.offhand = pend.before.offhand
        state.cursor = pend.before.cursor
        if (state.window && pend.before.window) state.window.items = pend.before.window
        finishPending(false)
        continue
      }
      // Neuer Stand der betroffenen Plätze (Anzahl, Stapel-Nummer)
      for (const cont of Array.isArray(r.containers) ? r.containers : []) {
        const cid = cont.slot_type && cont.slot_type.container_id
        for (const sl of Array.isArray(cont.slots) ? cont.slots : []) {
          const fix = (it) => (it && Number(sl.count) > 0 ? { ...it, count: Number(sl.count), ...(sl.item_stack_id !== undefined ? { has_stack_id: true, stack_id: sl.item_stack_id } : {}) } : null)
          const n = Number(sl.slot)
          if (cid === 'cursor') state.cursor = fix(state.cursor)
          else if (cid === 'hotbar_and_inventory' || cid === 'inventory' || cid === 'hotbar') { if (n >= 0 && n < 36) state.inv[n] = fix(state.inv[n]) }
          else if (cid === 'armor') { if (n >= 0 && n < 4) state.armor[n] = fix(state.armor[n]) }
          else if (cid === 'offhand') state.offhand = fix(state.offhand)
          else if (state.window && (cid === 'container' || cid === 'shulker' || cid === 'barrel') && n >= 0 && n < state.window.items.length) state.window.items[n] = fix(state.window.items[n])
        }
      }
      finishPending(true)
    }
  })
  on('modal_form_request', (p) => {
    const form = parseForm(p.data)
    if (!form) { log(`Formular vom Server nicht lesbar (${String(p.data || '').length} Zeichen)`); return }
    const id = Number(p.form_id)
    if (!Number.isInteger(id)) return
    // Wie im Spiel ist immer nur ein Formular offen - ein neues ersetzt das alte
    state.form = { seq: ++state.seq, id, form, at: Date.now() }
    const count = form.type === 'form' ? (Array.isArray(form.buttons) ? form.buttons.length : 0) : form.type === 'modal' ? 2 : (Array.isArray(form.content) ? form.content.length : 0)
    const kind = { form: 'Knöpfe', modal: 'Knöpfe', custom_form: 'Felder' }[form.type]
    log(`Formular vom Server: „${bedrockLine(str(form.title), 80).text}“ (${count} ${kind})`)
  })
  on('clientbound_close_form', () => { state.form = null })

  function finishPending (ok) {
    const pend = state.pending
    if (!pend) return
    state.pending = null
    clearTimeout(pend.timer)
    pend.resolve(ok)
  }

  // Plätze im Fenster: wie bei Java erst der Inhalt, dann 27 Inventar-Plätze, dann die Schnellleiste.
  // Geysers Auffüll-Plätze (ohne Stapel-Nummer, nur ganze Reihen am Ende) zählen nicht mit.
  function windowSize () {
    const w = state.window
    let n = Math.min(w.items.length, MAX_WINDOW)
    if (w.type === 'container' && (n === 27 || n === 54)) {
      const pad = (i) => w.items[i] && !w.items[i].has_stack_id
      let cut = n
      while (cut - 9 >= 9 && [...Array(9).keys()].every((k) => pad(cut - 9 + k))) cut -= 9
      n = cut
    }
    return n
  }
  // Platz im Fenster (Java-Nummer) -> wo das Item liegt und wie Bedrock den Platz nennt
  function slotRef (slot, size) {
    if (slot >= 0 && slot < size) return { get: () => state.window.items[slot] || null, set: (v) => { state.window.items[slot] = v }, name: 'container', idx: slot }
    if (slot >= size && slot < size + 27) { const i = slot - size + 9; return { get: () => state.inv[i], set: (v) => { state.inv[i] = v }, name: 'inventory', idx: i } }
    if (slot >= size + 27 && slot < size + 36) { const i = slot - size - 27; return { get: () => state.inv[i], set: (v) => { state.inv[i] = v }, name: 'hotbar', idx: i } }
    return null
  }
  const slotInfo = (name, idx, item) => ({ slot_type: { container_id: name }, slot: idx, stack_id: item && item.has_stack_id ? Number(item.stack_id) || 0 : 0 })
  const CURSOR = (item) => slotInfo('cursor', 0, item)
  const ACTION_IDS = { take: 0, place: 1, swap: 2, drop: 3 }

  function sendRequest (actions) {
    const requestId = state.requestId
    state.requestId -= 2 // wie das Spiel: -1, -3, -5 ...
    const before = { inv: state.inv.slice(), armor: state.armor.slice(), offhand: state.offhand, cursor: state.cursor, window: state.window ? state.window.items.slice() : null }
    return { requestId, before, actions }
  }
  function commit (req, apply) {
    return new Promise((resolve) => {
      apply() // wie das Spiel: sofort selbst umsetzen, die Antwort vom Server berichtigt es
      state.pending = { requestId: req.requestId, before: req.before, resolve, timer: setTimeout(() => finishPending(true), CLICK_TIMEOUT_MS) }
      client.queue('item_stack_request', {
        requests: [{
          request_id: req.requestId,
          actions: req.actions.map((a) => ({ ...a, legacy_type_id: ACTION_IDS[a.type_id] })),
          custom_names: [],
          cause: 'chat_public',
        }],
      })
    })
  }

  // Ein Klick wie im Spiel auf einen Platz (ref) bzw. außerhalb (ref = null): Linksklick nimmt
  // den Stapel an die Maus (bzw. legt ab/tauscht), Rechtsklick die größere Hälfte (bzw. legt eins ab)
  async function clickRef (ref, button) {
    if (state.pending) throw new Error('Moment - der letzte Klick ist noch unterwegs')
    const cur = state.cursor
    let req
    let apply
    let item = null
    if (!ref) {
      if (!cur) throw new Error('Nichts an der Maus')
      const count = button === 1 ? 1 : cur.count
      req = sendRequest([{ type_id: 'drop', count, source: CURSOR(cur), randomly: false }])
      apply = () => { state.cursor = withCount(cur, cur.count - count) }
      item = cur
    } else {
      const target = ref.get()
      if (!cur) {
        if (!target) throw new Error('Leerer Platz')
        const count = button === 1 ? target.count - Math.floor(target.count / 2) : target.count
        req = sendRequest([{ type_id: 'take', count, source: slotInfo(ref.name, ref.idx, target), destination: CURSOR(null) }])
        apply = () => { state.cursor = withCount(target, count); ref.set(withCount(target, target.count - count)) }
        item = target
      } else if (!target || sameItem(cur, target)) {
        const info = target ? itemInfo(target, 0, names()) : null
        const room = target ? ((info && info.stackSize) || 64) - target.count : cur.count
        const count = Math.min(button === 1 ? 1 : cur.count, room)
        if (count <= 0) throw new Error('Der Stapel ist schon voll')
        req = sendRequest([{ type_id: 'place', count, source: CURSOR(cur), destination: slotInfo(ref.name, ref.idx, target) }])
        apply = () => { ref.set(withCount(cur, (target ? target.count : 0) + count)); state.cursor = withCount(cur, cur.count - count) }
        item = cur
      } else {
        req = sendRequest([{ type_id: 'swap', source: CURSOR(cur), destination: slotInfo(ref.name, ref.idx, target) }])
        apply = () => { ref.set(cur); state.cursor = target }
        item = target
      }
    }
    const ok = await commit(req, apply)
    if (!ok) throw new Error('Der Server hat den Klick abgelehnt')
    return { item }
  }

  // ---------- Eigenes Inventar (Plätze wie bei Java: 5-8 Rüstung, 9-35 Inventar, 36-44 Schnellleiste, 45 Zweithand) ----------
  function ownRef (slot) {
    if (!Number.isInteger(slot)) return null
    if (slot >= 5 && slot <= 8) { const i = slot - 5; return { get: () => state.armor[i], set: (v) => { state.armor[i] = v }, name: 'armor', idx: i } }
    if (slot >= 9 && slot <= 35) return { get: () => state.inv[slot], set: (v) => { state.inv[slot] = v }, name: 'inventory', idx: slot }
    if (slot >= 36 && slot <= 44) { const i = slot - 36; return { get: () => state.inv[i], set: (v) => { state.inv[i] = v }, name: 'hotbar', idx: i } }
    if (slot === 45) return { get: () => state.offhand, set: (v) => { state.offhand = v }, name: 'offhand', idx: 1 }
    return null
  }
  // Aktionen nacheinander (zwei gleichzeitige würden sich durcheinanderbringen), mit Zeitlimit
  let chain = Promise.resolve()
  function exclusive (fn, ms = 15000) {
    const run = chain.catch(() => {}).then(() => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Zeitüberschreitung')), ms)
      Promise.resolve().then(fn).then((r) => { clearTimeout(t); resolve(r) }, (e) => { clearTimeout(t); reject(e) })
    }))
    chain = run
    return run
  }
  const ownId = () => (ctx.ownId !== undefined ? BigInt(ctx.ownId) : null)
  function openOwn () {
    if (state.window) return Promise.reject(new Error('Gerade ist ein Fenster offen – bitte dort klicken'))
    clearTimeout(state.own.timer)
    if (state.own.open) return Promise.resolve()
    const id = ownId()
    if (id === null) return Promise.reject(new Error('Der Account ist noch nicht im Spiel'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { state.own.waiter = null; reject(new Error('Das Inventar ging nicht auf (keine Antwort vom Server)')) }, OWN_OPEN_TIMEOUT_MS)
      state.own.waiter = () => { clearTimeout(timer); state.own.waiter = null; resolve() }
      client.queue('interact', { action_id: 'open_inventory', target_entity_id: id, has_position: false })
    })
  }
  function closeOwn () {
    clearTimeout(state.own.timer)
    if (!state.own.open) return
    state.own.open = false
    try { client.queue('container_close', { window_id: 'inventory', window_type: 'inventory', server: false }) } catch (_) {}
  }
  // Nach einer Aktion: gleich wieder schließen - hängt etwas an der Maus, erst nach einer Weile
  function afterOwn () {
    clearTimeout(state.own.timer)
    if (!state.own.open) return
    if (!state.cursor) return closeOwn()
    state.own.timer = setTimeout(closeOwn, OWN_IDLE_MS)
    if (state.own.timer.unref) state.own.timer.unref()
  }
  async function putBack () {
    for (let round = 0; round < 8 && state.cursor; round++) {
      const c = state.cursor
      const fits = (sl) => {
        const it = ownRef(sl).get()
        if (!it) return true
        const info = itemInfo(it, 0, names())
        return sameItem(it, c) && it.count < ((info && info.stackSize) || 64)
      }
      let target = -1
      const from = state.pickedFrom
      if (Number.isInteger(from) && from >= 9 && from <= 45 && fits(from)) target = from
      for (let sl = 9; sl <= 44 && target < 0; sl++) if (ownRef(sl).get() && fits(sl)) target = sl
      for (let sl = 9; sl <= 44 && target < 0; sl++) if (!ownRef(sl).get()) target = sl
      if (target < 0) throw new Error('Kein Platz frei für das Item an der Maus – erst etwas wegwerfen')
      await clickRef(ownRef(target), 0)
    }
    if (!state.cursor) state.pickedFrom = null
  }
  // Item von einem Platz auf einen anderen (wie mineflayer: nehmen, ablegen/tauschen, Rest zurück)
  async function moveOwn (from, to) {
    const a = ownRef(from)
    const b = ownRef(to)
    if (state.cursor) await putBack()
    await clickRef(a, 0)
    try {
      await clickRef(b, 0)
    } finally {
      if (state.cursor && !a.get()) await clickRef(a, 0).catch(() => {})
    }
    if (state.cursor) await putBack()
  }
  // Warten, bis auf einem Platz weniger bzw. etwas anderes liegt (z.B. nach dem Essen) - ein
  // unverändert neu geschickter Platz zählt nicht
  function waitSlotChange (ref, before, ms) {
    return new Promise((resolve) => {
      const t0 = Date.now()
      const tick = () => {
        const now = ref.get()
        if (!now || !sameItem(now, before) || Number(now.count) < Number(before.count)) return resolve(true)
        if (Date.now() - t0 >= ms) return resolve(false)
        const t = setTimeout(tick, 100)
        if (t.unref) t.unref()
      }
      tick()
    })
  }

  const eyePos = () => (state.position ? { x: state.position.x, y: state.position.y + EYE_HEIGHT, z: state.position.z } : { x: 0, y: 0, z: 0 })
  // Klicks mit dem Item in der Hand.
  // (minecraft-data schreibt vor legacy_transactions ein Ja/Nein-Byte - das gehört so ins
  // Protokoll, wie bei gophertunnel; ohne das Byte liest Geyser das Paket falsch und wirft raus)
  const transaction = (type, data) => client.queue('inventory_transaction', {
    transaction: { legacy: { legacy_request_id: 0 }, transaction_type: type, actions: [], transaction_data: data },
  })
  const useInAir = (hb, held) => transaction('item_use', {
    action_type: 'click_air',
    trigger_type: 'player_input',
    block_position: { x: 0, y: 0, z: 0 },
    face: 255,
    hotbar_slot: hb,
    hand: 'main_hand',
    held_item: plainItem(held),
    player_pos: eyePos(),
    click_pos: { x: 0, y: 0, z: 0 },
    block_runtime_id: 0,
    client_prediction: 'success',
    client_cooldown_state: 'off',
  })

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
        windowOpen: !!state.window,
        window: view.windowSnapshot(),
        cursor: state.window ? null : itemInfo(state.cursor, -1, n),
        vehicle: state.vehicle ? vehicleLabel(state.vehicle) : null,
        inBoat: false, // fahren geht bei Bedrock nicht
        health: state.health,
        food: state.food,
        position: state.position ? {
          x: Math.round(state.position.x * 10) / 10,
          y: Math.round(state.position.y * 10) / 10,
          z: Math.round(state.position.z * 10) / 10,
          yaw: state.position.yaw === null ? null : Math.round(state.position.yaw * 1000) / 1000,
        } : null,
        dimension: state.dimension ? { type: JAVA_DIMENSION[state.dimension], world: null } : null,
        sneaking: state.sneaking,
        icons: ingame.iconsVersion(),
        bedrock: true,
        noCraft: true, // Craften geht bei Bedrock (noch) nicht
        readOnly: false,
        waitingForServer: !state.seen,
      }
    },
    windowSnapshot () {
      const w = state.window
      if (!w) return null
      const n = names()
      const size = windowSize()
      const slots = []
      for (let i = 0; i < size; i++) slots.push(itemInfo(w.items[i], i, n))
      for (let i = 9; i < 36; i++) slots.push(itemInfo(state.inv[i], slots.length, n))
      for (let i = 0; i < 9; i++) slots.push(itemInfo(state.inv[i], slots.length, n))
      return {
        id: w.seq,
        type: javaWindowType(w.type, size),
        title: bedrockLine(w.title, 120),
        inventoryStart: size,
        inventoryEnd: size + 36,
        slots,
        cursor: itemInfo(state.cursor, -1, n),
        bedrock: true,
        clickable: CLICK_TYPES.has(w.type),
        loading: w.items.length === 0,
      }
    },
    windowTitle: () => (state.window ? bedrockLine(state.window.title, 60).text : ''),
    // Klick wie im Spiel: Linksklick nimmt den Stapel an die Maus (bzw. legt ab/tauscht),
    // Rechtsklick die größere Hälfte (bzw. legt eins ab). slot -999 = außerhalb (wegwerfen).
    async windowClick (windowSeq, slot, button) {
      const w = state.window
      if (!w || w.seq !== windowSeq) throw new Error('Das Fenster ist nicht mehr offen')
      if (!CLICK_TYPES.has(w.type)) throw new Error('In diesem Fenster gehen bei Bedrock keine Klicks')
      if (button !== 0 && button !== 1) throw new Error('Ungültiger Klick')
      if (state.pending) throw new Error('Moment - der letzte Klick ist noch unterwegs')
      let ref = null
      if (slot !== -999) {
        ref = slotRef(slot, windowSize())
        if (!ref) throw new Error('Diesen Platz gibt es nicht')
      }
      const r = await clickRef(ref, button)
      return { item: itemInfo(r.item, -1, names()) }
    },
    // ---------- Eigenes Inventar (wie bei Java im Dashboard) ----------
    // Links-/Rechtsklick (slot -999 = außerhalb, wegwerfen)
    ownClick (slot, button) {
      return exclusive(async () => {
        if (button !== 0 && button !== 1) throw new Error('Ungültiger Klick')
        if (slot !== -999 && !ownRef(slot)) throw new Error('Diesen Platz gibt es bei Bedrock nicht')
        if (slot === -999 && !state.cursor) throw new Error('Du hast gerade nichts auf der Maus')
        await openOwn()
        try {
          const hadCursor = !!state.cursor
          const r = await clickRef(slot === -999 ? null : ownRef(slot), button)
          if (!hadCursor && state.cursor && slot >= 0) state.pickedFrom = slot
          return { ok: true, item: itemInfo(r.item, slot, names()), cursor: itemInfo(state.cursor, -1, names()) }
        } finally {
          afterOwn()
        }
      }, 8000)
    },
    ownMove (from, to) {
      return exclusive(async () => {
        if (!ownRef(from) || !ownRef(to) || from === to) throw new Error('Ungültiger Platz')
        if (!ownRef(from).get()) throw new Error('Auf diesem Platz liegt nichts')
        await openOwn()
        try {
          await moveOwn(from, to)
          return { ok: true }
        } finally {
          afterOwn()
        }
      })
    },
    // wie die Q-Taste: ein Item oder der ganze Stapel aus genau diesem Platz
    ownDrop (slot, all) {
      return exclusive(async () => {
        const ref = ownRef(slot)
        if (!ref) throw new Error('Ungültiger Platz')
        if (!ref.get()) throw new Error('Auf diesem Platz liegt nichts')
        await openOwn()
        try {
          if (state.cursor) await putBack()
          const item = ref.get()
          if (!item) throw new Error('Auf diesem Platz liegt nichts')
          const count = all ? item.count : 1
          const req = sendRequest([{ type_id: 'drop', count, source: slotInfo(ref.name, ref.idx, item), randomly: false }])
          const ok = await commit(req, () => ref.set(withCount(item, item.count - count)))
          if (!ok) throw new Error('Der Server hat das Droppen abgelehnt')
          return { ok: true, item: itemInfo(item, slot, names()), count }
        } finally {
          afterOwn()
        }
      })
    },
    ownCursorBack () {
      return exclusive(async () => {
        const had = itemInfo(state.cursor, -1, names())
        if (!state.cursor) return { ok: true, item: null }
        await openOwn()
        try {
          await putBack()
          return { ok: true, item: had }
        } finally {
          afterOwn()
        }
      }, 8000)
    },
    // Schnellleisten-Platz in die Hand nehmen (slot 36-44)
    hold (slot) {
      const i = slot - 36
      if (!Number.isInteger(i) || i < 0 || i > 8) throw new Error('Nur Plätze der Schnellleiste')
      const id = ownId()
      if (id === null) throw new Error('Der Account ist noch nicht im Spiel')
      client.queue('mob_equipment', { runtime_entity_id: id, item: plainItem(state.inv[i]), slot: i, selected_slot: i, window_id: 'inventory' })
      state.quickBar = i
      return { ok: true }
    },
    // Essen/Trinken: in die Hand nehmen (Schnellleiste: dorthin wechseln, sonst in den aktuellen
    // Handplatz legen) und benutzen wie ein Rechtsklick - fertig isst der Java-Server
    eat (slot) {
      return exclusive(async () => {
        const ref = ownRef(slot)
        if (!ref) throw new Error('Ungültiger Platz')
        const item = ref.get()
        if (!item) throw new Error('Auf diesem Platz liegt nichts')
        const info = itemInfo(item, slot, names())
        if (!info || !info.edible) throw new Error('Das kann man nicht essen oder trinken')
        if (!ALWAYS_EDIBLE.has(info.name) && typeof state.food === 'number' && state.food >= 20) {
          throw new Error('Der Account ist satt – essen geht erst wieder mit Hunger')
        }
        if (slot === 45) throw new Error('Aus der Zweithand geht das hier nicht – erst in die Schnellleiste legen')
        if (slot >= 36 && slot <= 44) {
          if (state.quickBar !== slot - 36) view.hold(slot)
        } else {
          await openOwn()
          try {
            await moveOwn(slot, 36 + state.quickBar)
          } finally {
            if (state.cursor) await putBack().catch(() => {})
            closeOwn()
          }
        }
        const hb = state.quickBar
        const held = state.inv[hb]
        if (!held || !sameItem(held, item)) throw new Error('Das Item ist nicht in der Hand angekommen')
        useInAir(hb, held)
        const done = await waitSlotChange(ownRef(36 + hb), held, EAT_WAIT_MS)
        if (!done) throw new Error('Der Server hat das Essen nicht bestätigt')
        return { ok: true, label: info.label }
      }, 15000)
    },
    // ---------- Klicks (Dashboard: Bewegung) ----------
    // Rechtsklick in die Luft: Item in der Hand benutzen; hold = bis useRelease() gedrückt halten
    useHeld (hold) {
      const hb = state.quickBar
      const held = state.inv[hb]
      if (!held) return { used: false } // leere Hand: das Spiel schickt dann auch nichts
      useInAir(hb, held)
      state.holding = !!hold
      const info = itemInfo(held, 36 + hb, names())
      return { used: true, label: info ? info.label : '' }
    },
    // Losgelassen (Bogen schießt, Schild runter, Essen abgebrochen)
    useRelease () {
      if (!state.holding) return { released: false }
      state.holding = false
      transaction('item_release', { action_type: 'release', hotbar_slot: state.quickBar, held_item: plainItem(state.inv[state.quickBar]), head_pos: eyePos(), hand: 'main_hand' })
      return { released: true }
    },
    // Rechts- ('interact') oder Linksklick ('attack') auf eine Entity; target kommt aus bedrock-bewegung.js
    clickEntity (target, action) {
      transaction('item_use_on_entity', {
        entity_runtime_id: BigInt(target.id),
        action_type: action,
        hotbar_slot: state.quickBar,
        hand: 'main_hand',
        held_item: plainItem(state.inv[state.quickBar]),
        player_pos: target.player,
        click_pos: target.click,
      })
    },
    // Schließen wie im Spiel (Esc)
    windowClose () {
      const w = state.window
      if (!w) return { wasOpen: false }
      client.queue('container_close', { window_id: w.raw, window_type: w.type || 'container', server: false })
      state.window = null
      finishPending(true)
      return { wasOpen: true }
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

module.exports = { PACKETS, track, vehicleLabel, javaName, bedrockLine, itemInfo, parseForm, buildResponse, _formView: formView }
