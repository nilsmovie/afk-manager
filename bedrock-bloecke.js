// Blöcke der Bedrock-Version: welche Nummer (runtime id) welcher Block ist und wo er fest ist.
// Gebraucht für das Fallen der Bedrock-Accounts (bedrock-bewegung.js).
//
// Die Daten stehen in minecraft-data (blockStates.json: alle Blockzustände in der Reihenfolge der
// Nummern, blockCollisionShapes.json: ihre Form). Die Dateien sind gross - deshalb liest sie der
// Haupt-Thread einmal und macht daraus kleine Tabellen, die sich alle Bedrock-Threads teilen
// (SharedArrayBuffer: der Speicher ist nur einmal belegt, auch bei vielen Accounts).
'use strict'

const fs = require('fs')
const path = require('path')

// Arten, die sich beim Fallen anders verhalten (alles andere zählt nur mit seiner Form)
const ART = {
  LUFT: 0, NORMAL: 1, SCHLEIM: 2, EIS: 3, PACKEIS: 4, BRUECHEIS: 5, BLAUEIS: 6, SEELENSAND: 7, HONIG: 8, NETZ: 9,
  WASSER: 10, LAVA: 11, LEITER: 12, RANKEN: 13, SEEGRAS: 14, SEETANG: 15, BLASEN: 16,
}
const ART_NACH_NAME = {
  air: ART.LUFT, slime: ART.SCHLEIM, ice: ART.EIS, packed_ice: ART.PACKEIS, frosted_ice: ART.BRUECHEIS, blue_ice: ART.BLAUEIS,
  soul_sand: ART.SEELENSAND, honey_block: ART.HONIG, web: ART.NETZ, water: ART.WASSER, flowing_water: ART.WASSER,
  lava: ART.LAVA, flowing_lava: ART.LAVA, ladder: ART.LEITER, vine: ART.RANKEN, weeping_vines: ART.RANKEN, twisting_vines: ART.RANKEN,
  cave_vines: ART.RANKEN, cave_vines_body_with_berries: ART.RANKEN, cave_vines_head_with_berries: ART.RANKEN,
  seagrass: ART.SEEGRAS, kelp: ART.SEETANG, bubble_column: ART.BLASEN,
}
// Gerüst: oben drauf stehen geht (in den Daten steht "keine Form", weil man hindurchklettern kann)
const FORM_GERUEST = [[0, 0.875, 0, 1, 1, 1]]
const FORM_VOLL = [[0, 0, 0, 1, 1, 1]]

const geteilt = (Typ, n) => new Typ(new SharedArrayBuffer(n * Typ.BYTES_PER_ELEMENT))
const ohneNamensraum = (n) => String(n || '').replace(/^minecraft:/, '')

// Reihenfolge der Blöcke = FNV-1-Hash (64 Bit) des Namens, vorzeichenlos sortiert
const FNV_START = 0xcbf29ce484222325n
const FNV_PRIM = 1099511628211n
const MASKE = (1n << 64n) - 1n
function fnv164 (text) {
  let h = FNV_START
  for (const b of Buffer.from(text, 'utf8')) h = ((h * FNV_PRIM) & MASKE) ^ BigInt(b)
  return h
}

function datenOrdner (version, datei) {
  const bpDir = path.dirname(require.resolve('bedrock-protocol'))
  const mc = path.dirname(require.resolve('minecraft-data', { paths: [bpDir] }))
  const daten = path.join(mc, 'minecraft-data', 'data')
  const pfade = JSON.parse(fs.readFileSync(path.join(daten, 'dataPaths.json'), 'utf8'))
  const p = pfade.bedrock && pfade.bedrock[version] && pfade.bedrock[version][datei]
  if (!p) throw new Error(`keine ${datei} für Bedrock ${version}`)
  return JSON.parse(fs.readFileSync(path.join(daten, p, `${datei}.json`), 'utf8'))
}

// { version, anzahl, namen, start, art, meta, form, boxen }
//   namen[i] / start[i]: Blockname und seine erste Nummer (start hat einen Eintrag mehr: das Ende)
//   art/meta/form[nummer]: Art (siehe oben), Zusatz (Wassertiefe, Richtung der Blasen), Form (-> boxen)
function ausDaten (version, states, shapes) {
  if (!Array.isArray(states) || !states.length || !shapes || !shapes.blocks || !shapes.shapes) throw new Error('Blockdaten unvollständig')
  const n = states.length
  const art = geteilt(Uint8Array, n)
  const meta = geteilt(Uint8Array, n)
  const form = geteilt(Uint16Array, n)
  const namen = []
  const start = []
  const boxen = [[], FORM_VOLL, FORM_GERUEST]
  const nummer = new Map() // Form-Nummer der Daten -> Platz in boxen
  const platz = (id) => {
    if (nummer.has(id)) return nummer.get(id)
    const b = shapes.shapes[id]
    if (!Array.isArray(b)) throw new Error(`Form ${id} fehlt`)
    const i = b.length ? boxen.push(b) - 1 : 0
    nummer.set(id, i)
    return i
  }
  const schon = new Set()
  let letzter = null
  let k = 0
  for (let i = 0; i < n; i++) {
    const s = states[i]
    const name = ohneNamensraum(s.name)
    if (name !== letzter) {
      if (schon.has(name)) throw new Error(`Block ${name} steht an zwei Stellen`)
      schon.add(name)
      namen.push(name)
      start.push(i)
      letzter = name
      k = 0
    }
    const ids = shapes.blocks[name]
    if (name === 'scaffolding') form[i] = 2
    else if (Array.isArray(ids) && ids.length) form[i] = platz(ids.length === 1 ? ids[0] : ids[k])
    else form[i] = 1 // Form unbekannt: lieber fest als hindurchfallen
    art[i] = ART_NACH_NAME[name] !== undefined ? ART_NACH_NAME[name] : ART.NORMAL
    const st = s.states || {}
    if (st.liquid_depth) meta[i] = Number(st.liquid_depth.value) || 0
    else if (st.drag_down) meta[i] = Number(st.drag_down.value) ? 0 : 1 // 0 = zieht nach unten
    k++
  }
  start.push(n)
  return { version, anzahl: n, namen, start, art, meta, form, boxen }
}

const fertig = new Map() // Version -> Tabelle (oder null)
function tabelle (version, log = console.warn) {
  if (!version) return null
  if (fertig.has(version)) return fertig.get(version)
  let t = null
  try {
    t = ausDaten(version, datenOrdner(version, 'blockStates'), datenOrdner(version, 'blockCollisionShapes'))
  } catch (e) {
    log(`[Bedrock] Blockdaten für ${version} nicht lesbar - Accounts fallen dort nicht von selbst (${e.message})`)
  }
  fertig.set(version, t)
  return t
}

// ---------- Eigene Blöcke des Servers ----------
// Der Server nennt sie beim Einloggen (start_game.block_properties). Sie werden nach dem Hash ihres
// Namens zwischen die normalen einsortiert - dadurch verschieben sich die Nummern dahinter.
const wert = (tag) => (tag && typeof tag === 'object' && 'value' in tag ? tag.value : undefined)
function listeVon (tag) {
  const v = wert(tag)
  const inner = v && typeof v === 'object' ? v.value : undefined
  return Array.isArray(inner) ? inner : Array.isArray(v) ? v : []
}
function zustaende (props) {
  let n = 1
  for (const p of listeVon(props && props.properties)) n *= Math.max(1, listeVon(p && p.enum).length)
  return n
}
function eigeneForm (props) {
  const comp = wert(props && props.components)
  const box = wert(comp && comp['minecraft:collision_box'])
  if (!box) return FORM_VOLL
  const an = wert(box.enabled)
  if (an === 0 || an === false) return []
  const out = []
  for (const b of listeVon(box.boxes)) {
    const f = ['minX', 'minY', 'minZ', 'maxX', 'maxY', 'maxZ'].map((k) => Number(wert(b && b[k])) / 16)
    if (f.every(Number.isFinite)) out.push(f)
  }
  const o = listeVon(box.origin).map(Number)
  const g = listeVon(box.size).map(Number)
  if (!out.length && o.length === 3 && g.length === 3 && [...o, ...g].every(Number.isFinite)) {
    out.push([(8 + o[0]) / 16, o[1] / 16, (8 + o[2]) / 16, (8 + o[0] + g[0]) / 16, (o[1] + g[1]) / 16, (8 + o[2] + g[2]) / 16])
  }
  return out.length ? out : FORM_VOLL
}
const MAX_EIGENE = 1 << 20
function mitEigenen (tab, blockProperties) {
  const bekannt = new Set(tab.namen)
  const eigene = []
  for (const b of Array.isArray(blockProperties) ? blockProperties : []) {
    if (!b || typeof b.name !== 'string' || bekannt.has(ohneNamensraum(b.name))) continue
    const props = wert(b.state) || (b.state && b.state.nbt && wert(b.state.nbt)) || {}
    eigene.push({ hash: fnv164(b.name), n: zustaende(props), boxen: eigeneForm(props) })
  }
  if (!eigene.length) return tab
  eigene.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
  const dazu = eigene.reduce((s, e) => s + e.n, 0)
  if (dazu > MAX_EIGENE) throw new Error(`zu viele eigene Blöcke (${dazu})`)
  const anzahl = tab.anzahl + dazu
  const art = new Uint8Array(anzahl)
  const meta = new Uint8Array(anzahl)
  const form = new Uint16Array(anzahl)
  const boxen = tab.boxen.slice()
  const formNr = new Map()
  let ziel = 0
  let e = 0
  const eigen = (x) => {
    const key = JSON.stringify(x.boxen)
    if (!formNr.has(key)) formNr.set(key, x.boxen.length ? boxen.push(x.boxen) - 1 : 0)
    art.fill(ART.NORMAL, ziel, ziel + x.n)
    form.fill(formNr.get(key), ziel, ziel + x.n)
    ziel += x.n
  }
  for (let i = 0; i < tab.namen.length; i++) {
    const h = fnv164(`minecraft:${tab.namen[i]}`)
    while (e < eigene.length && eigene[e].hash < h) eigen(eigene[e++])
    const von = tab.start[i]
    const bis = tab.start[i + 1]
    art.set(tab.art.subarray(von, bis), ziel)
    meta.set(tab.meta.subarray(von, bis), ziel)
    form.set(tab.form.subarray(von, bis), ziel)
    ziel += bis - von
  }
  while (e < eigene.length) eigen(eigene[e++])
  return { ...tab, anzahl, art, meta, form, boxen, eigene: dazu }
}

module.exports = { ART, tabelle, ausDaten, mitEigenen, fnv164 }
