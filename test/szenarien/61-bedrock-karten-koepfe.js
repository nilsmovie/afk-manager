// Bedrock-Accounts: Kartenbilder (Geyser schickt die Bildpunkte, das Item trägt die Kartennummer) und
// echte Spielerköpfe (Geyser schickt keinen Skin, nur bei Köpfen ohne eigenen Namen "<Name>'s Head").
// Selbst erzeugte Bilder, lokaler Ersatz für Mojang (keine echten Skins).
const http = require('http')
const zlib = require('zlib')
const nbt = require('prismarine-nbt')
const karten = require('../../karten')

const CRC = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t.push(c >>> 0) } return t })()
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]) }
function png (w, h, pixel) {
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0
    for (let x = 0; x < w; x++) { const [r, g, b, a] = pixel(x, y); raw.set([r, g, b, a], y * (w * 4 + 1) + 1 + x * 4) }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
// Gesicht (8..15, 8..15) rot
const SKIN = png(64, 64, (x, y) => (x >= 8 && x < 16 && y >= 8 && y < 16 ? [220, 20, 20, 255] : x >= 40 && x < 48 && y >= 8 && y < 16 ? [0, 0, 0, 0] : [90, 90, 90, 255]))
const HASH = 'e5'.repeat(16)
const UUID = 'fedcba9876543210fedcba9876543210'
const tex = (hash) => Buffer.from(JSON.stringify({ textures: { SKIN: { url: `http://textures.minecraft.net/texture/${hash}` } } })).toString('base64')
const KOPF_PORT = 5000 + ((process.pid + 450) % 900)

const LUFT = { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0 }
const item = (id, count = 1, stack = 0, tags = null) => ({
  network_id: id, count, metadata: 0, has_stack_id: !!stack, ...(stack ? { stack_id: stack } : {}), block_runtime_id: 0,
  extra: tags ? { has_nbt: true, nbt: { version: 1, nbt: nbt.comp(tags) }, can_place_on: [], can_destroy: [] } : { has_nbt: false, can_place_on: [], can_destroy: [] },
})
const name = (n) => ({ display: nbt.comp({ Name: nbt.string(n) }) })
const REGISTRY = [['filled_map', 520], ['player_head', 521], ['diamond', 304], ['skull', 522]].map(([n, id]) => ({ name: `minecraft:${n}`, runtime_id: id }))
  // Geyser mit eingetragenen Skins: eigenes Item je Skin (Hash = Textur-Hash), dazu ein eigenes Item des Servers
  .concat([{ name: `geyser_custom:player_skull_${HASH}`, runtime_id: 9001 }, { name: 'geyser_custom:zauberstab', runtime_id: 9002 }])
// Geyser: ABGR (0xAABBGGRR)
const ABGR = (r, g, b, a = 255) => ((a << 24) | (b << 16) | (g << 8) | r) | 0

module.exports = {
  name: 'Bedrock: Kartenbilder und echte Spielerköpfe',
  accounts: [{ username: 'java1', everJoined: true }, { username: '.eins', everJoined: true }],
  env: {
    MC_HEAD_SKIN_URL: `http://127.0.0.1:${KOPF_PORT}/texture/`,
    MC_HEAD_SESSION_URL: `http://127.0.0.1:${KOPF_PORT}/session/`,
    MC_HEAD_NAME_URL: `http://127.0.0.1:${KOPF_PORT}/name/`,
  },
  dateien: {
    'item-icons/de_de.json': JSON.stringify({ 'item.minecraft.filled_map': 'Karte', 'block.minecraft.player_head': 'Spielerkopf', 'item.minecraft.diamond': 'Diamant' }),
  },
  async run (t) {
    const ersatz = http.createServer((req, res) => {
      const m = req.url.match(/^\/(texture|session|name)\/(.+)$/)
      if (m && m[1] === 'texture' && m[2] === HASH) { res.setHeader('Content-Type', 'image/png'); return res.end(SKIN) }
      if (m && m[1] === 'session' && m[2] === UUID) { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ id: UUID, name: 'Annika', properties: [{ name: 'textures', value: tex(HASH) }] })) }
      if (m && m[1] === 'name' && m[2].toLowerCase() === 'annika') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ id: UUID, name: 'Annika' })) }
      res.statusCode = 404; res.end()
    })
    await new Promise((ok) => ersatz.listen(KOPF_PORT, '127.0.0.1', ok))
    try {
      t.chk('Alle online', await t.alleEinloggenBis(async () => (await t.liste()).every((a) => a.status === 'online'), 120000))
      const c = t.bedrock('eins')
      t.chk('Karten-Pakete werden gelesen und weitergereicht', c.cfg.keepPackets.includes('clientbound_map_item_data') && c.cfg.forward.includes('clientbound_map_item_data'), c.cfg.forward)

      c.emit('start_game', { runtime_entity_id: 7n, dimension: 'overworld' })
      c.emit('item_registry', { itemstates: REGISTRY })
      const inv = new Array(36).fill(LUFT)
      inv[0] = item(520, 1, 11, { map_uuid: nbt.long([0, 42]), map_name_index: nbt.int(42), map_display_players: nbt.byte(1) })
      inv[1] = item(521, 1, 12, name("§eAnnika's Head")) // so benennt Geyser einen Kopf mit Spielernamen
      inv[2] = item(521, 1, 13, name("§o§eNotch's Head")) // eigener Name (kursiv) - nicht der Besitzer
      inv[3] = item(521, 1, 14, name('§o§aProfil')) // Menü-Kopf eines Plugins
      inv[4] = item(521, 1, 15) // Kopf ohne alles
      inv[5] = item(520, 1, 16, { map_uuid: nbt.long([0, 77]) }) // Karte, deren Bild noch nicht da ist
      inv[9] = { ...item(522, 1, 17), metadata: 3 } // altes Bedrock-Item "skull", Art 3 = Spielerkopf
      inv[10] = { ...item(522, 1, 18), metadata: 1 } // Art 1 = Witherskelettschädel
      inv[11] = item(9001, 1, 19, name('§6Geschenk')) // Kopf mit bei Geyser eingetragenem Skin
      inv[12] = item(9002, 1, 20) // eigenes Item des Servers
      c.emit('inventory_content', { window_id: 'inventory', input: inv, container: { container_id: 'hotbar_and_inventory' }, storage_item: LUFT })

      // ---------- Karte ----------
      let d = (await t.api('GET', '/api/inventory/.eins')).data
      t.chk('API: Karte mit Nummer, Bild noch nicht da (Stand 0)', d.slots[36] && d.slots[36].map && d.slots[36].map.id === 42 && d.slots[36].map.v === 0, d.slots[36])
      // Geyser schickt erst das ganze Bild (oben links rot, sonst blau), dann eine Änderung
      const px = []
      for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) px.push(x < 64 && y < 64 ? ABGR(220, 20, 20) : ABGR(20, 20, 220))
      c.emit('clientbound_map_item_data', { map_id: 42n, dimension: 0, locked: false, origin: { x: 0, y: 0, z: 0 }, width: 128, height: 128, x_offset: 0, y_offset: 0, pixels: px })
      c.emit('clientbound_map_item_data', { map_id: 42n, dimension: 0, locked: false, origin: { x: 0, y: 0, z: 0 }, decorations: [] }) // nur Markierungen
      d = (await t.api('GET', '/api/inventory/.eins')).data
      const v1 = d.slots[36].map.v
      t.chk('API: Bild da (Stand > 0), nur Markierungen ändern nichts', v1 > 0, d.slots[36].map)
      const bild = async (u) => { const res = await t.roh('GET', u); return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) } }
      let r = await bild('/api/inventory/.eins/map/42')
      const erwartet = new Uint8Array(128 * 128 * 4)
      for (let k = 0; k < 128 * 128; k++) { const x = k % 128; const y = Math.floor(k / 128); erwartet.set(x < 64 && y < 64 ? [220, 20, 20, 255] : [20, 20, 220, 255], k * 4) }
      t.chk('Kartenbild als PNG mit den Farben von Geyser', r.status === 200 && Buffer.compare(r.buf, Buffer.from(karten.encodePngRgba(erwartet))) === 0, { status: r.status })
      c.emit('clientbound_map_item_data', { map_id: 42n, dimension: 0, locked: false, origin: { x: 0, y: 0, z: 0 }, width: 2, height: 1, x_offset: 100, y_offset: 100, pixels: [ABGR(0, 255, 0), ABGR(0, 255, 0)] })
      d = (await t.api('GET', '/api/inventory/.eins')).data
      for (const k of [100 * 128 + 100, 100 * 128 + 101]) erwartet.set([0, 255, 0, 255], k * 4)
      r = await bild('/api/inventory/.eins/map/42')
      t.chk('Änderung eines Ausschnitts: neuer Stand, Bild aktualisiert', d.slots[36].map.v > v1 && Buffer.compare(r.buf, Buffer.from(karten.encodePngRgba(erwartet))) === 0)
      t.chk('Andere Karte ohne Bild: 404', (await t.roh('GET', '/api/inventory/.eins/map/77')).status === 404)
      t.chk('Gleicher Server: der Java-Account sieht dasselbe Kartenbild', (await t.roh('GET', '/api/inventory/java1/map/42')).status === 200)
      c.emit('clientbound_map_item_data', { map_id: 42n, width: 200, height: 1, x_offset: 0, y_offset: 0, pixels: new Array(200).fill(0) })
      c.emit('clientbound_map_item_data', { map_id: 42n, width: 2, height: 2, x_offset: 127, y_offset: 0, pixels: [0, 0, 0, 0] })
      t.chk('Kaputte Bilder (zu groß, über den Rand) werden ignoriert', (await t.api('GET', '/api/inventory/.eins')).data.slots[36].map.v === d.slots[36].map.v)

      // ---------- Köpfe ----------
      const s = d.slots
      t.chk('Kopf mit Spielernamen von Geyser -> echter Kopf (Name), ohne englischen Item-Namen', s[37] && s[37].head && s[37].head.name === 'Annika' && !s[37].custom, s[37])
      t.chk('Kopf mit eigenem (kursivem) Namen -> bleibt wie er ist', s[38] && !s[38].head && s[38].custom === "Notch's Head", s[38])
      t.chk('Menü-Kopf eines Plugins -> bleibt wie er ist', s[39] && !s[39].head && s[39].custom === 'Profil', s[39])
      t.chk('Kopf ohne Namen -> normales Kopf-Bild', s[40] && !s[40].head && !s[40].custom, s[40])
      t.chk('Altes Bedrock-Item "skull" -> Spielerkopf bzw. Witherskelettschädel', s[9] && s[9].name === 'player_head' && !s[9].head && s[10] && s[10].name === 'wither_skeleton_skull', [s[9], s[10]])
      t.chk('Kopf mit eingetragenem Skin -> echter Kopf über den Textur-Hash, eigener Name bleibt', s[11] && s[11].name === 'player_head' && s[11].head && s[11].head.tex === HASH && s[11].custom === 'Geschenk', s[11])
      t.chk('Eigenes Item des Servers: einmal im Log', s[12] && s[12].name === 'zauberstab' && t.logEnthaelt(/\[\.eins\] \[Bedrock\] Item ohne Vanilla-Namen vom Server: geyser_custom:zauberstab/), s[12])

      // ---------- Im Browser ----------
      let playwright
      try { playwright = require('playwright') } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
      const browser = await playwright.chromium.launch()
      const base = `http://127.0.0.1:${process.env.PORT}`
      const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (login.headers.get('set-cookie') || '').split(';')[0].split('=')
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 1200 } })
      await ctx.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctx.newPage()
      const fehler = []
      p.on('pageerror', (e) => fehler.push(e.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/`)
      await p.waitForFunction(() => Array.from(document.querySelectorAll('#invAccountSelect option')).some((o) => o.value === '.eins'), null, { timeout: 400000 })
      await p.selectOption('#invAccountSelect', '.eins')
      await p.evaluate(() => loadInventory(true))
      // Bilder laden im Hintergrund - in echter Zeit warten (siehe Szenario 55)
      let kopf = false
      let karte = false
      for (let i = 0; i < 60 && !kopf; i++) {
        await p.evaluate(() => new Promise((res) => setTimeout(res, 100)))
        kopf = (await p.$$('#invBody .slot[data-slot="37"] img.head-img')).length === 1
      }
      // Das Kartenbild steht in den Details (Karte anklicken) - wie bei Java
      await p.click('#invBody .slot[data-slot="36"]', { force: true })
      for (let i = 0; i < 60 && !karte; i++) {
        await p.evaluate(() => new Promise((res) => setTimeout(res, 100)))
        karte = await p.evaluate(() => { const img = document.querySelector('#invDetail img.map-img'); return !!(img && img.complete && img.naturalWidth === 128) })
      }
      t.chk('Dashboard: echter Kopf bei Platz 37, die anderen normal', kopf && (await p.$$('#invBody .slot[data-slot="38"] img.head-img, #invBody .slot[data-slot="39"] img.head-img, #invBody .slot[data-slot="40"] img.head-img')).length === 0)
      t.chk('Dashboard: echter Kopf auch beim eingetragenen Skin (Platz 11)', (await p.$$('#invBody .slot[data-slot="11"] img.head-img')).length === 1)
      // ohne Bilder-Ordner (Test): Symbol statt ▪️ für normale Köpfe
      const sym = await p.$$eval('#invBody .slot[data-slot="40"] .sym, #invBody .slot[data-slot="9"] .sym, #invBody .slot[data-slot="10"] .sym', (els) => els.map((e) => e.textContent))
      t.chk('Dashboard: normale Köpfe ohne Bild als Kopf-Symbol, nicht ▪️', sym.join() === '👤,💀,👤', sym) // Reihenfolge im Dashboard: Inventar (9, 10), dann Schnellleiste (40)
      const farbe = await p.evaluate(() => {
        const px = (sel, x, y, w) => { const img = document.querySelector(sel); const cv = document.createElement('canvas'); cv.width = w; cv.height = w; const g = cv.getContext('2d'); g.drawImage(img, 0, 0, w, w); return Array.from(g.getImageData(x, y, 1, 1).data) }
        return { kopf: px('#invBody .slot[data-slot="37"] img.head-img', 4, 4, 8), karteOben: px('#invDetail img.map-img', 10, 10, 128), karteUnten: px('#invDetail img.map-img', 120, 120, 128) }
      })
      t.chk('Dashboard: Gesicht rot (Skin über den Namen geladen)', farbe.kopf[0] > 200 && farbe.kopf[1] < 50, farbe)
      t.chk('Dashboard: Kartenbild mit den Farben (oben links rot, sonst blau)', karte && farbe.karteOben[0] > 200 && farbe.karteUnten[2] > 200, farbe)
      if (process.env.TEST_SCREENSHOTS) await (await p.$('#invCard')).screenshot({ path: `${process.env.TEST_SCREENSHOTS}/bedrock-karten-koepfe.png` })
      t.chk('Dashboard: keine JS-Fehler', fehler.length === 0, fehler)
      await browser.close()
    } finally {
      ersatz.close()
    }
  },
}
