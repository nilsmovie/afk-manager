// Testumgebung: startet server.js mit nachgebauten Minecraft-, Bedrock- und Discord-Teilen.
// Es wird nichts nach aussen verbunden (kein Microsoft-Login, kein Minecraft-Server, kein Discord).
//
// Aufruf (macht test/run.js fuer jedes Szenario):
//   node test/lib/harness.js test/szenarien/<name>.js
//
// Die Zeit laeuft im Zeitraffer (TEST_ZEITRAFFER, Standard 40x): Date.now() und alle Timer
// laufen gleich schnell, die 10-Sekunden-Pause der Warteschlange dauert also nur 0,25 s.
'use strict'

const Module = require('module')
const path = require('path')
const fs = require('fs')
const { EventEmitter } = require('events')

const SCALE = Math.max(1, Number(process.env.TEST_ZEITRAFFER || 40))
const REPO = path.resolve(__dirname, '..', '..')
const szenarioDatei = path.resolve(process.argv[2] || '')
const szenario = require(szenarioDatei)
const PHASE = Number(process.env.TEST_PHASE || 1)

// ---------- Zeitraffer ----------
const RealDate = Date
const realNow = RealDate.now.bind(RealDate)
const t0 = realNow()
// Testuhr startet immer um 10:00 Uhr (Zeitraffer laeuft sonst je nach echter Uhrzeit ueber
// Mitternacht - dann setzt die Tagesstatistik mitten im Test zurueck). "uhrzeit: 20" startet um
// 20 Uhr, "uhrzeit: [10, 13]" in Phase 1 um 10 und in Phase 2 um 13 Uhr.
const startUhr = new RealDate(t0)
// Alle Phasen eines Szenarios laufen am selben Testtag - sonst sieht Phase 2 nach einem echten
// Tageswechsel (Lauf ueber Mitternacht) einen neuen Tag und die Tagesstatistik ist leer.
const lauf0 = process.env.TEST_LAUF_DIR || path.join(REPO, 'test', '.lauf', `${path.basename(szenarioDatei, '.js')}-${process.pid}`)
const tagDatei = path.join(lauf0, '.testtag')
if (PHASE > 1) {
  try {
    const [y, m, d] = fs.readFileSync(tagDatei, 'utf8').trim().split('-').map(Number)
    if (y && m && d) startUhr.setFullYear(y, m - 1, d)
  } catch (_) { /* erste Phase hat keinen Tag hinterlegt - dann heute */ }
}
const uhrzeit = Array.isArray(szenario.uhrzeit) ? szenario.uhrzeit[PHASE - 1] : szenario.uhrzeit
startUhr.setHours(uhrzeit != null ? uhrzeit : 10, 0, 0, 0)
let sprung = startUhr.getTime() - t0
const fakeNow = () => Math.round(t0 + (realNow() - t0) * SCALE + sprung)
class FakeDate extends RealDate {
  constructor (...a) { if (a.length === 0) super(fakeNow()); else super(...a) }
  static now () { return fakeNow() }
}
FakeDate.UTC = RealDate.UTC
FakeDate.parse = RealDate.parse
global.Date = FakeDate
const realSetTimeout = global.setTimeout
const realSetInterval = global.setInterval
global.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, Math.max(0, (Number(ms) || 0) / SCALE), ...a)
global.setInterval = (fn, ms, ...a) => realSetInterval(fn, Math.max(1, (Number(ms) || 0) / SCALE), ...a)
const warteEcht = (ms) => new Promise((r) => realSetTimeout(r, ms))

// ---------- Arbeitsordner (frische Kopie des Programms) ----------
const lauf = lauf0
if (PHASE === 1) {
  fs.rmSync(lauf, { recursive: true, force: true })
  fs.mkdirSync(lauf, { recursive: true })
  fs.writeFileSync(tagDatei, `${startUhr.getFullYear()}-${startUhr.getMonth() + 1}-${startUhr.getDate()}`)
  for (const f of fs.readdirSync(REPO)) {
    if (/\.(js|html)$/.test(f)) fs.copyFileSync(path.join(REPO, f), path.join(lauf, f))
  }
  fs.cpSync(path.join(REPO, 'public'), path.join(lauf, 'public'), { recursive: true })
  fs.symlinkSync(fs.realpathSync(path.join(REPO, 'node_modules')), path.join(lauf, 'node_modules'))
  if (szenario.accounts) fs.writeFileSync(path.join(lauf, 'accounts.json'), JSON.stringify(szenario.accounts, null, 2))
  for (const [name, inhalt] of Object.entries(szenario.dateien || {})) {
    fs.mkdirSync(path.dirname(path.join(lauf, name)), { recursive: true })
    fs.writeFileSync(path.join(lauf, name), typeof inhalt === 'string' || Buffer.isBuffer(inhalt) ? inhalt : JSON.stringify(inhalt, null, 2))
  }
}
// Login-Cache nur im Testordner (deleteAuthCacheFiles & Co. duerfen nie echte Dateien sehen)
process.env.HOME = lauf
process.env.APPDATA = lauf

// ---------- Einstellungen ----------
// fetch() und Browser verweigern ein paar Ports grundsätzlich ("bad ports", z.B. 4045) - dann
// sah es so aus, als würde der Server nicht starten. Die werden übersprungen.
const GESPERRTE_PORTS = new Set([4045, 4190])
let port = 3900 + (process.pid % 900)
while (GESPERRTE_PORTS.has(port)) port++
const PORT = String(port)
Object.assign(process.env, {
  PORT,
  DASHBOARD_PASSWORD: 'testpw',
  DASHBOARD_OWNER: 'nils',
  MC_SERVER_HOST: 'mc.test',
  MC_SERVER_PORT: '25565',
  MC_BEDROCK_PORT: '19132',
  DISCORD_BOT_TOKEN: 'test',
  DISCORD_CHANNEL_ID: 'BEFEHLE',
  DISCORD_NOTIFY_CHANNEL_ID: 'MELDUNGEN',
  DISCORD_CHAT_CHANNEL_ID: 'CHAT',
  DISCORD_WEBHOOK_URL: '',
  DISCORD_CHAT_WEBHOOK_URL: '',
  // Status-Nachricht (immer unten im Bot-Kanal): in den alten Szenarien aus, damit sie dort keine
  // zusaetzlichen Nachrichten zaehlen; Szenario 52 schaltet sie ein. TEST_STATUS_NACHRICHT=1
  // schaltet sie fuer alle ein (zum Pruefen, dass sie nichts anderes stoert).
  DISCORD_STATUS_MESSAGE: process.env.TEST_STATUS_NACHRICHT === '1' ? '1' : '0',
  ...(szenario.env || {}),
})
for (const [k, v] of Object.entries(szenario.env || {})) if (v === null) delete process.env[k]

// ---------- Mitschnitt der Konsole ----------
const logZeilen = []
for (const lvl of ['log', 'warn', 'error']) {
  const orig = console[lvl].bind(console)
  console[lvl] = (...a) => {
    const text = a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? x.stack : JSON.stringify(x))).join(' ')
    logZeilen.push(text)
    if (process.env.TEST_LAUT) orig(text)
  }
}

// ---------- Nachbau: mineflayer (Java) ----------
const javaBots = []
// Echter Serializer von minecraft-protocol (einmal gebaut, das dauert etwas) - fuer Pakete, die der
// Manager selbst zusammensetzt und mit writeRaw schickt
let testSerializer = null
function javaSerializer () {
  if (!testSerializer) {
    const mc = require('minecraft-protocol')
    testSerializer = mc.createSerializer({ state: 'play', isServer: false, version: mc.latestSupportedVersion || '1.21.11' })
  }
  return testSerializer
}
function leseVarint (buf, pos) {
  let n = 0
  let shift = 0
  let b
  do {
    if (pos >= buf.length) throw new Error('VarInt abgeschnitten')
    b = buf[pos++]
    n |= (b & 0x7f) << shift
    shift += 7
  } while (b & 0x80)
  return [n, pos]
}
// Liest custom_click_action so, wie das Spiel es tut: Identifier, Laenge (VarInt), Tag ohne Namen
// (ein einzelnes TAG_End = keine Nutzdaten). Wirft, wenn ein echter Server das Paket ablehnen wuerde.
function leseCustomClickWieDasSpiel (buf) {
  const ser = javaSerializer()
  const [erwartet] = leseVarint(ser.createPacketBuffer({ name: 'custom_click_action', params: { id: 'a:b' } }), 0)
  let [paket, pos] = leseVarint(buf, 0)
  if (paket !== erwartet) return null
  let len
  ;[len, pos] = leseVarint(buf, pos)
  const id = buf.subarray(pos, pos + len).toString('utf8')
  pos += len
  ;[len, pos] = leseVarint(buf, pos)
  if (len < 1 || len > 65536) throw new Error(`Länge ${len} ungültig`)
  if (pos + len !== buf.length) throw new Error(`Länge ${len} passt nicht zum Rest (${buf.length - pos} Bytes)`)
  const tag = buf.subarray(pos)
  if (tag.length === 1 && tag[0] === 0) return { id }
  const r = ser.proto.parsePacketBuffer('anonymousNbt', tag)
  if (r.metadata.size !== tag.length) throw new Error('Tag kürzer als angegeben')
  // Java liest Emojis nur als zwei Hälften mit je 3 Bytes - 4 Bytes (normales UTF-8) sind ein Kick
  const texte = []
  JSON.stringify(r.data, (k, v) => { if (typeof v === 'string') texte.push(v); return v })
  for (const x of texte.flatMap((v) => v.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g) || [])) {
    if (tag.includes(Buffer.from(x, 'utf8'))) throw new Error('Emoji nicht in Javas Schreibweise')
  }
  return { id, nbt: r.data }
}

class FakeJavaBot extends EventEmitter {
  constructor (opts) {
    super()
    this.opts = opts
    this.username = opts.username
    this.erstelltUm = fakeNow() // Testuhr: wann der Manager diesen Verbindungsversuch gestartet hat
    this.gesendet = []
    this.geschrieben = []
    this.beendet = false
    this.players = {}
    this.entities = {}
    this.entity = { position: { x: 0, y: 64, z: 0, distanceTo: () => 1 } }
    this.heldItem = null
    this.steuerung = []
    this._client = new EventEmitter()
    this._client.state = 'play'
    // Verbindung zum Server steht (bei echtem minecraft-protocol erst nach der Microsoft-Anmeldung)
    this._client.socket = {}
    // Inventar, Welt und Fahrzeug fuer die Steuerungs-Tests
    this.registry = fakeRegistry()
    this.inventory = new FakeInventory(this.registry)
    this.quickBarSlot = 0
    this.currentWindow = null
    this.health = 20
    this.food = 18
    this.vehicle = null
    this.welt = () => null // (x, y, z) -> { name, boundingBox } oder null
    this.werkbank = false
    this.vehicleEingaben = []
    if (!FAKE_REZEPTE.length) fakeRezepte()
    this.rezepte = FAKE_REZEPTE
    this.klicks = []
    this._client.write = (name, params) => this.geschrieben.push([name, params])
    Object.defineProperty(this._client, 'serializer', { get: javaSerializer, configurable: true })
    this._client.writeRaw = (buf) => {
      let p = null
      let fehler = null
      try { p = leseCustomClickWieDasSpiel(buf) } catch (e) { fehler = e.message }
      this.geschrieben.push(p ? ['custom_click_action', p, 'roh'] : ['roh', buf, fehler])
    }
    this.paketeAngenommen = 0
    this._client.end = () => this.quit()
  }

  chat (text) { this.gesendet.push(text) }
  quit () { if (this.beendet) return; this.beendet = true; setImmediate(() => this.emit('end', 'quit')) }
  end () { this.quit() }
  setControlState (k, v) { this.steuerung.push([k, v]) }
  clearControlStates () {}
  setQuickBarSlot (s) { this.steuerung.push(['hotbar', s]); this.quickBarSlot = s }
  dismount () { this.steuerung.push(['dismount']) }
  mount () { this.steuerung.push(['mount']) }
  attack () { this.steuerung.push(['attack']) }
  acceptResourcePack () { this.paketeAngenommen++ }
  blockAt (v) { return this.welt(Math.floor(v.x), Math.floor(v.y), Math.floor(v.z)) }
  moveVehicle (left, forward) { this.vehicleEingaben.push([left, forward]) }
  activateItem (off) { this.steuerung.push(['activate', !!off]) }
  deactivateItem () { this.steuerung.push(['deactivate']) }
  async consume () {
    const it = this.inventory.slots[36 + this.quickBarSlot]
    if (this.food >= 20 && !(it && /golden_apple|potion|milk/.test(it.name))) throw new Error('Food is full')
    this.steuerung.push(['consume', it ? it.name : null])
    if (it) { it.count--; if (it.count === 0) this.inventory.slots[36 + this.quickBarSlot] = null }
    this.food = Math.min(20, this.food + 5)
  }
  closeWindow () { this.currentWindow = null }
  async moveSlotItem (a, b) {
    const s = this.inventory.slots
    const x = s[a]; const y = s[b]
    if (x && y && x.name === y.name && y.count < y.stackSize) {
      const n = Math.min(x.count, y.stackSize - y.count)
      y.count += n; x.count -= n
      if (x.count === 0) s[a] = null
    } else { s[a] = y || null; s[b] = x || null }
    for (const i of [a, b]) if (s[i]) s[i].slot = i
  }
  async clickWindow (slot, button, mode) {
    this.klicks.push([slot, button, mode])
    const win = this.currentWindow
    if (win && typeof win.acceptClick === 'function') {
      // offenes Fenster: echte Klick-Logik von prismarine-windows (wie mineflayer)
      win.acceptClick({ slot, mouseButton: button, mode, windowId: win.id, item: slot === -999 ? null : win.slots[slot] })
      if (this.beimFensterKlick) await this.beimFensterKlick(slot, button, win)
      return
    }
    if (mode === 4) {
      const it = this.inventory.slots[slot]
      if (!it) return
      if (button === 1 || it.count === 1) this.inventory.slots[slot] = null
      else it.count--
      return
    }
    if (mode === 0) this.inventarKlick(slot, button)
  }

  // Links-/Rechtsklick im eigenen Inventar wie im Spiel (mit Item "an der Maus")
  inventarKlick (slot, button) {
    const inv = this.inventory
    const cur = inv.selectedItem || null
    const kopie = (x, n) => ({ ...x, count: n })
    if (slot === -999) {
      if (!cur) return
      if (button === 1 && cur.count > 1) cur.count--
      else inv.selectedItem = null
      return
    }
    const it = inv.slots[slot]
    if (!cur) {
      if (!it) return
      if (button === 0) { inv.slots[slot] = null; inv.selectedItem = it; return }
      const nimm = Math.ceil(it.count / 2)
      inv.selectedItem = kopie(it, nimm)
      if (it.count - nimm > 0) it.count -= nimm
      else inv.slots[slot] = null
      return
    }
    if (!it) {
      if (button === 0) { inv.slots[slot] = { ...cur, slot }; inv.selectedItem = null; return }
      inv.slots[slot] = { ...kopie(cur, 1), slot }
      if (cur.count > 1) cur.count--
      else inv.selectedItem = null
      return
    }
    if (it.type === cur.type) {
      const platz = (it.stackSize || 64) - it.count
      const n = Math.min(platz, button === 0 ? cur.count : 1)
      it.count += n
      cur.count -= n
      if (cur.count <= 0) inv.selectedItem = null
      return
    }
    // anderes Item: tauschen
    inv.slots[slot] = { ...cur, slot }
    inv.selectedItem = it
  }
  findBlock (opts) { return this.werkbank ? { name: 'crafting_table', position: { x: 1, y: 64, z: 1 } } : null }
  recipesFor (id, meta, min, table) {
    return this.rezepte.filter((r) => r.result.id === id && (!r.requiresTable || table) && r.delta.every((d) => d.count >= 0 || this.inventory.count(d.id) >= -d.count))
  }
  async craft (recipe, n, table) {
    if (recipe.requiresTable && !table) throw new Error('requires table')
    for (let k = 0; k < n; k++) {
      for (const d of recipe.delta) {
        if (d.count < 0) this.inventory.nehmen(d.id, -d.count)
        else this.inventory.geben(d.id, d.count)
      }
    }
  }

  // ---- vom Test gesteuert ----
  // Fenster wie vom Server geöffnet (z.B. nach einem Befehl): echtes prismarine-windows-Fenster.
  // inhalt: { platz: [itemName, anzahl, { name, lore }] } - name/lore als Chat-JSON (wird zu NBT
  // wie ab 1.20.3); unten im Fenster liegt das eigene Inventar (Plätze 9-44).
  fensterOeffnen (type, title, inhalt = {}) {
    const reg = this.registry
    const windows = require(path.join(REPO, 'node_modules', 'prismarine-windows'))(reg)
    const Item = require(path.join(REPO, 'node_modules', 'prismarine-item'))(reg)
    this._fensterNr = (this._fensterNr || 0) + 1
    const win = windows.createWindow(this._fensterNr, type, title === undefined ? '' : chatNbt(title))
    for (const [slot, eintrag] of Object.entries(inhalt)) {
      // fertiges Item (z.B. t.item(...) mit Komponenten) direkt hineinlegen
      if (eintrag && !Array.isArray(eintrag)) { win.updateSlot(Number(slot), eintrag); continue }
      const [name, count, extra] = eintrag
      const it = new Item(reg.itemsByName[name].id, count || 1)
      if (extra && extra.name) it.customName = chatNbt(extra.name)
      if (extra && extra.lore) it.customLore = extra.lore.map(chatNbt)
      win.updateSlot(Number(slot), it)
    }
    for (let i = 9; i <= 44; i++) {
      const x = this.inventory.slots[i]
      if (x) win.updateSlot(win.inventoryStart + i - 9, new Item(x.type, x.count))
    }
    this.currentWindow = win
    this.emit('windowOpen', win)
    return win
  }

  einloggen () { this.drin = true; this.emit('login'); this.emit('spawn') }
  ressourcenpaket (state = 'play') { this._client.state = state; this.emit('resourcePack', 'https://pack.test/p.zip'); this._client.state = 'play' }
  spawn () { this.emit('spawn') }
  kick (grund) { this.emit('kicked', grund, true); this.beendet = true; this.emit('end', 'kicked') }
  trennen () { this.beendet = true; this.emit('end', 'socketClosed') }
  fehler (msg, code) { const e = new Error(msg); if (code) e.code = code; this.emit('error', e) }
  // Microsoft/Mojang-Anmeldung scheitert, BEVOR eine Verbindung besteht (z.B. 429): wie bei
  // minecraft-protocol nur ein 'error', kein Socket und nie ein 'end'
  anmeldungScheitert (msg = '429 Too Many Requests {\n  "path" : "/minecraft/profile"\n}') { this._client.socket = null; this.emit('error', new Error(msg)) }
  // Verbindungsversuch haengt einfach (kein login, kein end, kein Fehler)
  haengt () { this._client.socket = null }
  // json: optional der Aufbau der Nachricht wie im Spiel ({ text, color, extra: [...] }) fuer Farben
  chatEmpfangen (text, json) { this.emit('message', { toString: () => text, ...(json || {}) }) }
  // Dialog vom Server (Java ab 1.21.6): NBT-Compound (prismarine-nbt) oder Nummer in der Registry
  dialogZeigen (d) { this._client.emit('show_dialog', { dialog: typeof d === 'number' ? { dialog: d } : { data: d } }) }
  dialogWeg () { this._client.emit('clear_dialog', {}) }
  dialogRegistry (eintraege) { this._client.emit('registry_data', { id: 'minecraft:dialog', entries: eintraege }) }
  // Spielerliste (Tab-Liste) wie bei mineflayer: bot.players + playerJoined/playerLeft
  spielerDazu (name, uuid) { const p = { username: name, uuid: uuid || null }; this.players[name] = p; this.emit('playerJoined', p) }
  spielerWeg (name) { const p = this.players[name]; if (!p) return; delete this.players[name]; this.emit('playerLeft', p) }
  code (data = {}) { this.opts.onMsaCode({ user_code: 'TESTCODE', verification_uri: 'https://www.microsoft.com/link', expires_in: 900, message: 'Code', ...data }) }
  // Microsoft-Login fertig (Code eingegeben), Server-Login steht noch aus
  angemeldet (name = this.username) { this._client.emit('session', { selectedProfile: { name } }) } // name: Name bei Minecraft
}

// ---------- Nachbau: Inventar ----------
// Chat-JSON ({ text, color, extra }) oder Text -> NBT, wie der Server es ab 1.20.3 schickt
function chatNbt (v) {
  const nbt = require(path.join(REPO, 'node_modules', 'prismarine-nbt'))
  const conv = (x) => {
    if (typeof x === 'string') return nbt.string(x)
    if (typeof x === 'boolean') return nbt.byte(x ? 1 : 0)
    if (typeof x === 'number') return nbt.int(x)
    if (Array.isArray(x)) return nbt.list(nbt.comp(x.map((y) => (typeof y === 'string' ? { text: nbt.string(y) } : Object.fromEntries(Object.entries(y).map(([k, w]) => [k, conv(w)]))))))
    return nbt.comp(Object.fromEntries(Object.entries(x).map(([k, w]) => [k, conv(w)])))
  }
  return conv(v)
}
let registryCache = null
function fakeRegistry () {
  if (!registryCache) registryCache = require(path.join(REPO, 'node_modules', 'prismarine-registry'))('1.21.4')
  return registryCache
}
// Echte prismarine-item-Items mit Komponenten (wie ab 1.20.5 vom Server), z.B. Shulkerkiste mit Inhalt:
//   echtesItem('shulker_box', 1, [{ type: 'container', data: { contents: [rohSlot('diamond', 12), rohSlot()] } }])
function rohSlot (name, count = 1, komponenten = []) {
  if (!name) return { itemCount: 0 }
  return { itemCount: count, itemId: fakeRegistry().itemsByName[name].id, addedComponentCount: komponenten.length, removedComponentCount: 0, components: komponenten, removeComponents: [] }
}
function echtesItem (name, count = 1, komponenten = []) {
  const Item = require(path.join(REPO, 'node_modules', 'prismarine-item'))(fakeRegistry())
  return Item.fromNotch(rohSlot(name, count, komponenten))
}
function fakeItem (reg, name, count = 1, extra = {}) {
  const d = reg.itemsByName[name]
  return { type: d.id, name, displayName: d.displayName, count, stackSize: d.stackSize, maxDurability: d.maxDurability, durabilityUsed: 0, enchants: [], customName: null, ...extra }
}
class FakeInventory {
  constructor (reg) { this.reg = reg; this.slots = new Array(46).fill(null) }
  setzen (slot, name, count, extra) { this.slots[slot] = name ? { ...fakeItem(this.reg, name, count, extra), slot } : null }
  count (id) { return this.slots.filter((x, i) => x && x.type === id && i >= 9).reduce((a, x) => a + x.count, 0) }
  nehmen (id, n) {
    for (let i = 9; i < 46 && n > 0; i++) {
      const x = this.slots[i]
      if (!x || x.type !== id) continue
      const k = Math.min(n, x.count); x.count -= k; n -= k
      if (x.count === 0) this.slots[i] = null
    }
  }
  geben (id, n) {
    const name = this.reg.items[id].name
    for (let i = 9; i < 45 && n > 0; i++) {
      const x = this.slots[i]
      if (x && x.type === id && x.count < x.stackSize) { const k = Math.min(n, x.stackSize - x.count); x.count += k; n -= k }
    }
    for (let i = 9; i < 45 && n > 0; i++) {
      if (!this.slots[i]) { const k = Math.min(n, 64); this.setzen(i, name, k); n -= k }
    }
  }
}
// Kleine Rezeptliste: Holz -> Bretter (2x2), Bretter -> Werkbank (2x2), Bretter -> Kiste (Werkbank)
let FAKE_REZEPTE = []
function fakeRezepte () {
  const r = fakeRegistry()
  const id = (n) => r.itemsByName[n].id
  FAKE_REZEPTE = [
    { result: { id: id('oak_planks'), count: 4 }, delta: [{ id: id('oak_log'), count: -1 }, { id: id('oak_planks'), count: 4 }], requiresTable: false },
    { result: { id: id('crafting_table'), count: 1 }, delta: [{ id: id('oak_planks'), count: -4 }, { id: id('crafting_table'), count: 1 }], requiresTable: false },
    { result: { id: id('chest'), count: 1 }, delta: [{ id: id('oak_planks'), count: -8 }, { id: id('chest'), count: 1 }], requiresTable: true },
  ]
}

// ---------- Nachbau: Bedrock (Thread-Client, bedrock-protocol, nethernet-http) ----------
const bedrockClients = []
class FakeBedrockClient extends EventEmitter {
  constructor (cfg, callbacks = {}) {
    super()
    this.cfg = cfg
    this.cb = callbacks
    this.options = { version: '1.26.60', protocolVersion: 924, ...(cfg.client ? { host: cfg.client.host, port: cfg.client.port } : {}) }
    this.username = cfg.client ? cfg.client.username : cfg.username
    this.profile = { name: this.username }
    this.isThread = true
    this.pakete = []
    this._closed = false
  }

  // Fallen/Schleichen/Klicks laufen im Thread (bedrock-bewegung.js) - hier nur, was der Haupt-Thread
  // davon sieht. Der Test legt mit c.antworten = { fahrzeug: {...} } fest, was in der Nähe steht.
  setzeBloecke (tabelle) { this.bloecke = tabelle }
  async befehl (was, args) {
    if (this._closed) throw new Error('Verbindung ist geschlossen')
    this.befehle = this.befehle || []
    this.befehle.push([was, args])
    const a = (this.antworten || {})[was]
    if (a instanceof Error) throw a
    return a === undefined ? (was === 'schleichen' ? { schleicht: !!args.an, fahrzeug: false } : null) : a
  }

  queue (name, params) { if (this._closed) throw new Error('Verbindung ist geschlossen'); this.pakete.push([name, params]) }
  write (name, params) { this.queue(name, params) }
  // Thread-Auslastung (nur der Thread-Client; vom Test mit c.auslastung = 0.97 gesetzt)
  threadLoad () { return this.isThread && this.auslastung != null ? this.auslastung : null }
  threadLoadTotal () { return this.threadLoad() }
  disconnect () { this.close() }
  close () {
    if (this._closed) return
    this._closed = true
    try { this.emit('close') } finally { this.removeAllListeners() }
  }

  // ---- vom Test gesteuert ----
  spawn () { this.drin = true; this.emit('spawn') }
  trennen (grund) { if (grund) this.emit('disconnect', { message: grund }); this.close() }
  schritt (name, info = {}) { if (this.cb.onStep) this.cb.onStep(name, info) }
  aufbauScheitert (code = 9) { this.schritt('webrtc-getrennt', { reason: `connecterror:${code}`, events: [] }); }
  code (data = {}) { if (this.cb.onMsaCode) this.cb.onMsaCode({ user_code: 'BEDROCKCODE', verification_uri: 'https://www.microsoft.com/link', expires_in: 900, ...data }) }
  // Xbox-Login fertig (Code eingegeben), Verbindung zum Server steht noch aus
  angemeldet (name = this.username) { this.emit('session', { name }) } // name: Xbox-Gamertag
}

const fakeBedrockProtocol = {
  createClient: (opts) => { const c = new FakeBedrockClient({ client: opts }); bedrockClients.push(c); return c },
  ping: () => (process.env.TEST_BEDROCK_RAKNET === '1' ? Promise.resolve({}) : Promise.reject(new Error('kein RakNet'))),
}
const fakeNethernet = {
  probe: async () => ({ scheme: 'http', address: '192.0.2.1' }),
  attach: () => {},
  randomNetworkId: () => '1234567890',
  tuneWerift: () => ({ ok: true, responseMs: 2000, consentTimeoutS: 120, delayedAck: true }),
}

// ---------- Nachbau: Discord ----------
const STORE = path.join(lauf, 'test-discord.json')
const ladeStore = () => { try { return JSON.parse(fs.readFileSync(STORE, 'utf8')) } catch (_) { return { next: 1, msgs: {} } } }
const speichereStore = (d) => fs.writeFileSync(STORE, JSON.stringify(d, null, 2))
const flach = (c) => (c && typeof c.toJSON === 'function' ? c.toJSON() : c)
const flachPayload = (p) => JSON.parse(JSON.stringify({ ...p, components: (p.components || []).map(flach), embeds: (p.embeds || []).map(flach) }))
let fakeDiscord = null
let fremdZaehler = 0 // IDs fuer Nachrichten, die nicht vom Bot kommen
const unbekannt = () => Object.assign(new Error('Unknown Message'), { code: 10008 })
function nachricht (id) {
  const d = ladeStore()
  const m = d.msgs[id]
  if (!m || m.geloescht) throw unbekannt()
  return {
    id,
    channelId: m.channelId,
    content: m.content,
    embeds: m.embeds,
    components: m.components,
    edit: async (p) => {
      const d2 = ladeStore()
      if (!d2.msgs[id] || d2.msgs[id].geloescht) throw unbekannt()
      const neu = flachPayload(p)
      Object.assign(d2.msgs[id], { content: neu.content ?? d2.msgs[id].content, embeds: neu.embeds.length ? neu.embeds : (p.embeds ? [] : d2.msgs[id].embeds), components: neu.components })
      d2.msgs[id].edits = (d2.msgs[id].edits || 0) + 1
      speichereStore(d2)
    },
  }
}
class FakeDiscordClient extends EventEmitter {
  constructor () {
    super()
    fakeDiscord = this
    this.user = { tag: 'AFK#0001', id: 'bot' }
    this.channels = {
      fetch: async (cid) => {
        if (global.__kaputteKanaele && global.__kaputteKanaele.has(cid)) throw new Error('Missing Access')
        if (global.__discordOffline === 'netz') {
          // so sieht es aus, wenn das Internet weg ist (undici/fetch)
          const e = new TypeError('fetch failed')
          e.cause = Object.assign(new Error('getaddrinfo EAI_AGAIN discord.com'), { code: 'EAI_AGAIN' })
          throw e
        }
        if (global.__discordOffline === 'stoerung') throw Object.assign(new Error('503 Service Unavailable'), { status: 503 })
        return {
          id: cid,
          name: cid,
          send: async (p) => {
            const d = ladeStore()
            const id = 'm' + d.next++
            d.msgs[id] = { channelId: cid, ...flachPayload(p), at: Date.now() }
            speichereStore(d)
            const m = nachricht(id)
            // wie bei echtem Discord: auch die eigenen Nachrichten kommen als messageCreate an
            setImmediate(() => this.emit('messageCreate', { id, channelId: cid, author: { bot: true, id: 'bot', username: 'AFK' }, content: m.content || '', embeds: m.embeds || [] }))
            return m
          },
          messages: {
            fetch: async (mid) => nachricht(mid),
            edit: async (mid, p) => { const m = nachricht(mid); await m.edit(p); return m },
            delete: async (mid) => {
              const d = ladeStore()
              if (!d.msgs[mid] || d.msgs[mid].geloescht) throw unbekannt()
              d.msgs[mid].geloescht = Date.now()
              speichereStore(d)
            },
          },
        }
      },
    }
  }

  login () { setTimeout(() => this.emit('clientReady'), Number(process.env.TEST_DISCORD_VERZOEGERUNG || 2000)); return Promise.resolve('ok') }
  destroy () {}
}

// ---------- Module austauschen ----------
const realLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'mineflayer') return { createBot: (opts) => { const b = new FakeJavaBot(opts); javaBots.push(b); return b } }
  if (request === 'bedrock-protocol') return fakeBedrockProtocol
  if (request === './nethernet-http') return fakeNethernet
  if (request === './bedrock-thread') {
    return { BedrockThreadClient: class extends FakeBedrockClient { constructor (cfg, cb) { super(cfg, cb); bedrockClients.push(this) } } }
  }
  if (request === 'discord.js') {
    const echt = realLoad.apply(this, arguments)
    return new Proxy(echt, { get: (t, k) => (k === 'Client' ? FakeDiscordClient : t[k]) })
  }
  return realLoad.apply(this, arguments)
}

// ---------- Werkzeuge fuer die Szenarien ----------
let bestanden = 0
let fehlgeschlagen = 0
const base = `http://127.0.0.1:${PORT}`
const cookies = {}

const t = {
  PHASE,
  lauf,
  item: echtesItem,
  rohSlot,
  log: logZeilen,
  chk (name, ok, detail) {
    if (ok) { bestanden++; process.stdout.write(`  ok    ${name}\n`) } else { fehlgeschlagen++; process.stdout.write(`  FEHLER ${name}${detail !== undefined ? `  -> ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}\n`) }
    return !!ok
  },
  // Wartezeiten in (Spiel-)Millisekunden - laufen im Zeitraffer
  warte: (ms) => warteEcht(Math.max(5, ms / SCALE)),
  async warteBis (fn, ms = 60000) {
    const ende = realNow() + Math.max(200, ms / SCALE)
    while (realNow() < ende) {
      try { if (await fn()) return true } catch (_) { /* weiter */ }
      await warteEcht(10)
    }
    try { return !!(await fn()) } catch (_) { return false }
  },
  zeit: {
    jetzt: () => fakeNow(),
    springe: (ms) => { sprung += ms },
    setze: (date) => { sprung += date.getTime() - fakeNow() },
  },
  // ---- Minecraft ----
  javaBots,
  bedrockClients,
  // Jeden neu auftauchenden Bot sofort einloggen lassen, bis fn() stimmt
  async alleEinloggenBis (fn, ms = 60000) {
    return t.warteBis(async () => {
      t.javaBots.filter((b) => !b.drin && !b.beendet).forEach((b) => b.einloggen())
      t.bedrockClients.filter((c) => !c.drin && !c._closed).forEach((c) => c.spawn())
      return fn()
    }, ms)
  },
  java: (cacheId) => javaBots.filter((b) => b.opts.username === cacheId).pop(),
  javaAlle: (cacheId) => javaBots.filter((b) => b.opts.username === cacheId),
  bedrock: (gamertag) => bedrockClients.filter((c) => c.username === gamertag).pop(),
  bedrockAlle: (gamertag) => bedrockClients.filter((c) => c.username === gamertag),
  // ---- Discord ----
  discord: {
    nachrichten: (kanal) => Object.entries(ladeStore().msgs).map(([id, m]) => ({ id, ...m })).filter((m) => !m.geloescht && (!kanal || m.channelId === kanal)),
    // vom Bot geloeschte (oder mit loeschen() entfernte) Nachrichten
    geloescht: (kanal) => Object.entries(ladeStore().msgs).map(([id, m]) => ({ id, ...m })).filter((m) => m.geloescht && (!kanal || m.channelId === kanal)),
    // jemand loescht eine Nachricht von Hand
    loeschen (id) {
      const d = ladeStore()
      if (!d.msgs[id]) return false
      d.msgs[id].geloescht = Date.now()
      speichereStore(d)
      fakeDiscord.emit('messageDelete', { id, channelId: d.msgs[id].channelId })
      return true
    },
    // Nachricht eines anderen Bots/Webhooks im Kanal
    fremdbot (text, { kanal = 'BEFEHLE' } = {}) {
      fakeDiscord.emit('messageCreate', { id: 'b' + (++fremdZaehler), author: { bot: true, id: 'anderer-bot', username: 'Anderer' }, channelId: kanal, channel: { id: kanal, name: kanal }, content: text })
    },
    text: (m) => [m.content || '', ...(m.embeds || []).map((e) => `${e.title || ''} ${e.description || ''}`)].join(' '),
    // rollen: true/false (hat bzw. hat keine der erlaubten Rollen) oder eine Liste von Rollen-IDs;
    // id: Discord-Nutzer-ID (Standard "u-<autor>")
    befehl (content, { rollen = true, autor = 'tester', kanal = 'BEFEHLE', id } = {}) {
      const antworten = []
      const reaktionen = []
      const befehlId = 'u' + (++fremdZaehler)
      fakeDiscord.emit('messageCreate', {
        id: befehlId,
        author: { bot: false, id: id || 'u-' + autor, username: autor },
        member: { roles: { cache: { some: (fn) => (Array.isArray(rollen) ? rollen.some((r) => fn({ id: r })) : rollen) } } },
        channelId: kanal,
        channel: { id: kanal, name: kanal },
        content,
        reply: async (x) => {
          antworten.push(typeof x === 'string' ? x : JSON.stringify(x))
          // wie bei echtem Discord: die Antwort kommt als eigene Nachricht mit Verweis auf den Befehl
          setImmediate(() => fakeDiscord.emit('messageCreate', { id: 'r' + (++fremdZaehler), type: 19, reference: { messageId: befehlId }, author: { bot: true, id: 'bot', username: 'AFK' }, channelId: kanal, channel: { id: kanal, name: kanal }, content: typeof x === 'string' ? x : '' }))
        },
        react: async (e) => { reaktionen.push(e) },
      })
      return { antworten, reaktionen }
    },
    knopf (customId, message, { rollen = true, autor = 'tester', id } = {}) {
      const antworten = []
      fakeDiscord.emit('interactionCreate', {
        isButton: () => true,
        isStringSelectMenu: () => false,
        isModalSubmit: () => false,
        customId,
        user: { id: id || 'u-' + autor, username: autor },
        member: { roles: { cache: { some: (fn) => (Array.isArray(rollen) ? rollen.some((r) => fn({ id: r })) : rollen) } } },
        channel: { id: message.channelId, name: message.channelId },
        message: { id: message.id, content: message.content },
        update: async (p) => antworten.push(p),
        reply: async (p) => antworten.push(p),
      })
      return antworten
    },
    // Auswahlfeld einer Nachricht benutzen. gescheitert: Fehlercode, mit dem Discord die Antwort ablehnt
    auswahl (message, wert, { rollen = true, autor = 'tester', id, feld = 0, gescheitert } = {}) {
      const r = { bestaetigt: false, antworten: [], bearbeitet: [] }
      fakeDiscord.emit('interactionCreate', {
        isButton: () => false,
        isStringSelectMenu: () => true,
        isModalSubmit: () => false,
        customId: message.components[feld].components[0].custom_id,
        values: [wert],
        user: { id: id || 'u-' + autor, username: autor },
        member: { roles: { cache: { some: (fn) => (Array.isArray(rollen) ? rollen.some((x) => fn({ id: x })) : rollen) } } },
        channel: { id: message.channelId, name: message.channelId },
        message: { id: message.id, content: message.content || '' },
        deferUpdate: async () => { if (gescheitert) throw Object.assign(new Error('Interaktion'), { code: gescheitert }); r.bestaetigt = true },
        reply: async (p) => { r.antworten.push(p) },
        followUp: async (p) => { r.antworten.push(p) },
        editReply: async (p) => { r.bearbeitet.push(flachPayload(p)) },
      })
      return r
    },
    // Discord nicht erreichbar: 'netz' (Internet weg), 'stoerung' (Discord 503), false (wieder da)
    offline: (art = 'netz') => { global.__discordOffline = art || null },
    kaputt: (kanal, an = true) => { global.__kaputteKanaele = global.__kaputteKanaele || new Set(); if (an) global.__kaputteKanaele.add(kanal); else global.__kaputteKanaele.delete(kanal) },
  },
  // ---- Webseite ----
  // Passwort: nils = DASHBOARD_PASSWORD, alle anderen Test-Benutzer "geheim123"
  async login (user = 'nils', pw = user === 'nils' ? 'testpw' : 'geheim123') {
    const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: user, password: pw }) })
    cookies[user] = (r.headers.get('set-cookie') || '').split(';')[0]
    return r.ok
  },
  async api (method, url, body, als = 'nils') {
    if (!cookies[als]) await t.login(als)
    const r = await fetch(base + url, {
      method,
      headers: { cookie: cookies[als] || '', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    })
    let data = null
    const text = await r.text()
    try { data = JSON.parse(text) } catch (_) { data = text }
    return { status: r.status, data }
  },
  // rohe Antwort (z.B. für Bilder) mit Login-Keks
  async roh (method, url, als = 'nils') {
    if (!cookies[als]) await t.login(als)
    return fetch(base + url, { method, headers: { cookie: cookies[als] || '' }, redirect: 'manual' })
  },
  async liste (als = 'nils') { return (await t.api('GET', '/api/accounts', undefined, als)).data },
  async status (name, als = 'nils') { const a = (await t.liste(als)).find((x) => x.username === name); return a ? a.status : undefined },
  datei: (name, art) => { try { const b = fs.readFileSync(path.join(lauf, name)); return art === 'buffer' ? b : JSON.parse(b.toString('utf8')) } catch (_) { return null } },
  logEnthaelt: (re) => logZeilen.some((z) => re.test(z)),
}

// ---------- Start ----------
;(async () => {
  try {
    require(path.join(lauf, 'server.js'))
    // bis zu 15 echte Sekunden (bei voller Last im Gesamtlauf braucht der Start manchmal länger)
    const bereit = await t.warteBis(async () => (await fetch(base + '/login')).ok, 15000 * SCALE)
    if (!bereit) throw new Error('Server startet nicht')
    process.stdout.write(`${szenario.name || path.basename(szenarioDatei)}${PHASE > 1 ? ` (Phase ${PHASE})` : ''}\n`)
    await szenario.run(t)
  } catch (e) {
    fehlgeschlagen++
    process.stdout.write(`  FEHLER Absturz: ${e && e.stack}\n`)
  }
  process.stdout.write(`ERGEBNIS ${bestanden} ok, ${fehlgeschlagen} Fehler\n`)
  if (fehlgeschlagen && !process.env.TEST_LAUT) {
    fs.writeFileSync(path.join(lauf, 'konsole.log'), logZeilen.join('\n'))
    process.stdout.write(`  (Konsole: ${path.join(lauf, 'konsole.log')})\n`)
  }
  process.exit(fehlgeschlagen ? 1 : 0)
})()
