// Echte Spielerköpfe: Skin-Adresse im Item, nur UUID, nur Name; Laden über einen lokalen Ersatz
// für Mojang (selbst erzeugte Bilder, keine echten Skins), Zwischenspeicher, Prüfungen, Anzeige
// (Gesicht + Hut-Ebene) im Inventar.
const http = require('http')
const zlib = require('zlib')

// Kleines PNG (RGBA) selbst erzeugen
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
// Gesicht (8..15, 8..15) rot, Hut-Ebene (40..47, 8..15) bis auf einen blauen Punkt oben links durchsichtig
const SKIN_A = png(64, 64, (x, y) => (x >= 8 && x < 16 && y >= 8 && y < 16 ? [220, 20, 20, 255] : x === 40 && y === 8 ? [20, 20, 230, 255] : x >= 40 && x < 48 && y >= 8 && y < 16 ? [0, 0, 0, 0] : [90, 90, 90, 255]))
// Gesicht grün (alter Skin 64x32)
const SKIN_B = png(64, 32, (x, y) => (x >= 8 && x < 16 && y >= 8 && y < 16 ? [20, 200, 20, 255] : [0, 0, 0, 255]))
const FALSCH = png(16, 16, () => [255, 0, 255, 255]) // kein Skin (falsche Größe)
const HASH_A = 'a1'.repeat(16)
const HASH_B = 'b2'.repeat(16)
const HASH_FALSCH = 'c3'.repeat(16)
const HASH_FEHLT = 'd4'.repeat(16)
const UUID_B = '0123456789abcdef0123456789abcdef'
const tex = (hash) => Buffer.from(JSON.stringify({ textures: { SKIN: { url: `http://textures.minecraft.net/texture/${hash}` } } })).toString('base64')
const KOPF_PORT = 5000 + (process.pid % 900)
const anfragen = []

module.exports = {
  name: 'Echte Spielerköpfe',
  accounts: [{ username: 'alpha', everJoined: true }],
  env: {
    MC_HEAD_SKIN_URL: `http://127.0.0.1:${KOPF_PORT}/texture/`,
    MC_HEAD_SESSION_URL: `http://127.0.0.1:${KOPF_PORT}/session/`,
    MC_HEAD_NAME_URL: `http://127.0.0.1:${KOPF_PORT}/name/`,
  },
  async run (t) {
    const ersatz = http.createServer((req, res) => {
      anfragen.push(req.url)
      const m = req.url.match(/^\/(texture|session|name)\/(.+)$/)
      if (m && m[1] === 'texture') {
        const bild = { [HASH_A]: SKIN_A, [HASH_B]: SKIN_B, [HASH_FALSCH]: FALSCH }[m[2]]
        if (!bild) { res.statusCode = 404; return res.end() }
        res.setHeader('Content-Type', 'image/png'); return res.end(bild)
      }
      if (m && m[1] === 'session' && m[2] === UUID_B) { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ id: UUID_B, name: 'Bertha', properties: [{ name: 'textures', value: tex(HASH_B) }] })) }
      if (m && m[1] === 'name' && m[2].toLowerCase() === 'bertha') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ id: UUID_B, name: 'Bertha' })) }
      res.statusCode = 404; res.end()
    })
    await new Promise((ok) => ersatz.listen(KOPF_PORT, '127.0.0.1', ok))
    try {
      t.chk('online', await t.alleEinloggenBis(async () => (await t.status('alpha')) === 'online', 60000))
      const inv = t.java('alpha').inventory
      inv.slots[9] = t.item('player_head', 1, [{ type: 'profile', data: { type: 'complete', uuid: '11111111-2222-3333-4444-555555555555', name: 'Annika', properties: [{ name: 'textures', value: tex(HASH_A) }], skinPatch: {} } }])
      inv.slots[10] = t.item('player_head', 1, [{ type: 'profile', data: { type: 'partial', uuid: '01234567-89ab-cdef-0123-456789abcdef', properties: [], skinPatch: {} } }])
      inv.slots[11] = t.item('player_head', 2, [{ type: 'profile', data: { type: 'partial', name: 'Bertha', properties: [], skinPatch: {} } }])
      inv.slots[12] = t.item('player_head', 1)
      inv.slots[13] = t.item('player_head', 1, [{ type: 'profile', data: { type: 'complete', uuid: '11111111-2222-3333-4444-555555555556', name: 'X', properties: [{ name: 'textures', value: Buffer.from(JSON.stringify({ textures: { SKIN: { url: 'http://evil.example/texture/abcdefabcdefabcdefabcdef' } } })).toString('base64') }], skinPatch: {} } }])

      // ---- Daten ----
      const r = await t.api('GET', '/api/inventory/alpha')
      const s = r.data.slots
      t.chk('API: Skin-Adresse im Item -> tex', s[9].head && s[9].head.tex === HASH_A, s[9].head)
      t.chk('API: nur UUID -> uuid (ohne Striche)', s[10].head && s[10].head.uuid === UUID_B, s[10].head)
      t.chk('API: nur Name -> name', s[11].head && s[11].head.name === 'Bertha', s[11].head)
      t.chk('API: Kopf ohne Profil -> nichts', s[12].head === undefined)
      t.chk('API: fremde Bild-Adresse wird nicht übernommen', s[13].head && s[13].head.uuid === '11111111222233334444555555555556' && s[13].head.tex === undefined, s[13].head)

      // ---- Laden über den Manager ----
      let res = await t.roh('GET', `/api/head/tex/${HASH_A}`)
      t.chk('tex: PNG kommt', res.status === 200 && /image\/png/.test(res.headers.get('content-type')) && Buffer.from(await res.arrayBuffer()).equals(SKIN_A), res.status)
      t.chk('tex: liegt im Zwischenspeicher', !!t.datei(`item-icons/koepfe/${HASH_A}.png`, 'buffer'))
      const vorher = anfragen.length
      res = await t.roh('GET', `/api/head/tex/${HASH_A}`)
      t.chk('tex: zweites Mal aus dem Zwischenspeicher (keine Anfrage)', res.status === 200 && anfragen.length === vorher, anfragen.slice(vorher))
      res = await t.roh('GET', `/api/head/uuid/${UUID_B}`)
      t.chk('uuid: Profil nachgeschlagen, Skin B', res.status === 200 && Buffer.from(await res.arrayBuffer()).equals(SKIN_B))
      res = await t.roh('GET', '/api/head/name/Bertha')
      t.chk('name: Name -> UUID -> Skin B', res.status === 200 && Buffer.from(await res.arrayBuffer()).equals(SKIN_B))
      const n = anfragen.length
      await t.roh('GET', '/api/head/name/bertha')
      t.chk('name: nachgeschlagenes wird gemerkt (auch andere Schreibweise)', anfragen.length === n, anfragen.slice(n))
      res = await t.roh('GET', `/api/head/tex/${HASH_FALSCH}`)
      t.chk('kein Skin (falsche Bildgröße) -> 404, nicht gespeichert', res.status === 404 && !t.datei(`item-icons/koepfe/${HASH_FALSCH}.png`, 'buffer'))
      res = await t.roh('GET', `/api/head/tex/${HASH_FEHLT}`)
      t.chk('gibt es nicht -> 404', res.status === 404)
      res = await t.roh('GET', '/api/head/name/Unbekannt')
      t.chk('unbekannter Name -> 404', res.status === 404)
      for (const p of ['/api/head/tex/..%2F..%2Fserver.js', '/api/head/tex/xyz', '/api/head/uuid/1234', '/api/head/name/a.b', '/api/head/foo/abc', `/api/head/name/${'a'.repeat(17)}`]) {
        res = await t.roh('GET', p)
        t.chk(`ungültig: ${p} -> 400/404`, res.status === 400 || res.status === 404, res.status)
      }
      res = await fetch(`http://127.0.0.1:${process.env.PORT}/api/head/tex/${HASH_A}`, { redirect: 'manual' })
      t.chk('ohne Anmeldung: kein Bild', res.status !== 200, res.status)

      // ---- Anzeige im Dashboard ----
      let playwright
      try { playwright = require('playwright') } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
      const browser = await playwright.chromium.launch()
      const base = `http://127.0.0.1:${process.env.PORT}`
      const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (login.headers.get('set-cookie') || '').split(';')[0].split('=')
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } })
      await ctx.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctx.newPage()
      const fehler = []
      p.on('pageerror', (e) => fehler.push(e.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/`)
      await p.waitForSelector('#invBody .slot[data-slot="9"]', { timeout: 400000 })
      // Köpfe laden im Hintergrund - warten, bis die Bilder da sind (echte Zeit, siehe Szenario 54)
      const bilder = async () => p.$$eval('#invBody .slot img.head-img', (els) => els.map((e) => e.closest('.slot').dataset.slot))
      let gefunden = []
      for (let i = 0; i < 40 && gefunden.length < 3; i++) { await p.evaluate(() => new Promise((r) => setTimeout(r, 100))); gefunden = await bilder() }
      t.chk('Dashboard: drei echte Köpfe (Plätze 9, 10, 11)', gefunden.sort().join(',') === '10,11,9', gefunden)
      t.chk('Dashboard: Kopf ohne Profil bleibt normal', (await p.$$('#invBody .slot[data-slot="12"] img.head-img')).length === 0)
      const farben = await p.evaluate(async () => {
        const px = async (slot, x, y) => {
          const img = document.querySelector(`#invBody .slot[data-slot="${slot}"] img.head-img`)
          const c = document.createElement('canvas'); c.width = 8; c.height = 8
          const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0)
          return Array.from(ctx.getImageData(x, y, 1, 1).data)
        }
        return { aMitte: await px(9, 4, 4), aHut: await px(9, 0, 0), bMitte: await px(11, 4, 4), bEcke: await px(11, 0, 0) }
      })
      t.chk('Gesicht ausgeschnitten (rot)', farben.aMitte[0] > 200 && farben.aMitte[1] < 50, farben)
      t.chk('Hut-Ebene darüber (blauer Punkt)', farben.aHut[2] > 200 && farben.aHut[0] < 50, farben)
      t.chk('alter Skin 64x32: Gesicht grün, Hut ohne Durchsicht ignoriert', farben.bMitte[1] > 180 && farben.bEcke[1] > 180, farben)
      if (process.env.TEST_SCREENSHOTS) await (await p.$('#invCard')).screenshot({ path: `${process.env.TEST_SCREENSHOTS}/koepfe.png` })
      t.chk('Dashboard: keine JS-Fehler', fehler.length === 0, fehler)
      await browser.close()
    } finally {
      ersatz.close()
    }
  },
}
