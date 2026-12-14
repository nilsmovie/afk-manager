// Karten im Inventar: "map"-Pakete mitschreiben (ganz und in Teilen), Bild als PNG mit den
// Kartenfarben, Stand im Inventar, Rechte, Trennung nach Server; Anzeige im Dashboard.
const zlib = require('zlib')
// PNG (RGBA, ohne Filter, wie karten.js es schreibt) wieder lesen
function liesPng (buf) {
  const w = buf.readUInt32BE(16)
  const h = buf.readUInt32BE(20)
  const idat = []
  let o = 8
  while (o < buf.length) {
    const len = buf.readUInt32BE(o)
    const type = buf.toString('ascii', o + 4, o + 8)
    if (type === 'IDAT') idat.push(buf.subarray(o + 8, o + 8 + len))
    o += 12 + len
  }
  const raw = zlib.inflateSync(Buffer.concat(idat))
  return { w, h, px: (x, y) => Array.from(raw.subarray(y * (w * 4 + 1) + 1 + x * 4, y * (w * 4 + 1) + 1 + x * 4 + 4)) }
}

module.exports = {
  name: 'Karten',
  accounts: [{ username: 'alpha', everJoined: true }, { username: 'bravo', everJoined: true }],
  async run (t) {
    t.chk('online', await t.alleEinloggenBis(async () => (await t.liste()).every((a) => a.status === 'online'), 60000))
    await t.api('POST', '/api/users', { username: 'paul', password: 'geheim123', role: 'user', allowedAccounts: ['bravo'] })
    const b = t.java('alpha')
    const inv = b.inventory
    inv.slots[9] = t.item('filled_map', 1, [{ type: 'map_id', data: 7 }])
    inv.slots[10] = t.item('filled_map', 1, [{ type: 'map_id', data: 8 }])
    inv.slots[11] = t.item('map', 1)

    let r = await t.api('GET', '/api/inventory/alpha')
    t.chk('Inventar: Karte mit Nummer, Bild noch unbekannt', JSON.stringify(r.data.slots[9].map) === JSON.stringify({ id: 7, v: 0 }), r.data.slots[9].map)
    t.chk('Leere Karte: keine Nummer', r.data.slots[11].map === undefined)
    r = await t.roh('GET', '/api/inventory/alpha/map/7')
    t.chk('Bild noch unbekannt -> 404', r.status === 404)

    // Ganzes Bild: links Gras (Grundfarbe 1, Helligkeit 2 = #7FB238), rechts Wasser (12, Helligkeit 1), oben links durchsichtig
    const data = Buffer.alloc(128 * 128)
    for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) data[y * 128 + x] = x < 10 && y < 10 ? 0 : x < 64 ? 1 * 4 + 2 : 12 * 4 + 1
    b._client.emit('map', { itemDamage: 7, scale: 0, locked: false, columns: 128, rows: 128, x: 0, y: 0, data })
    r = await t.api('GET', '/api/inventory/alpha')
    const v1 = r.data.slots[9].map.v
    t.chk('Nach dem Paket: Stand > 0', v1 > 0, r.data.slots[9].map)
    t.chk('Andere Karte weiter unbekannt', r.data.slots[10].map.v === 0)
    let res = await t.roh('GET', `/api/inventory/alpha/map/7?v=${v1}`)
    let png = liesPng(Buffer.from(await res.arrayBuffer()))
    t.chk('PNG 128x128', res.status === 200 && /image\/png/.test(res.headers.get('content-type')) && png.w === 128 && png.h === 128)
    t.chk('Farbe Gras hell (#7FB238)', JSON.stringify(png.px(20, 50)) === JSON.stringify([0x7f, 0xb2, 0x38, 255]), png.px(20, 50))
    t.chk('Farbe Wasser mittel (#4040FF x 220/255)', JSON.stringify(png.px(100, 50)) === JSON.stringify([55, 55, 220, 255]), png.px(100, 50))
    t.chk('Unerforscht: durchsichtig', png.px(2, 2)[3] === 0)

    // Teil-Update: 4x2 Pixel bei (60, 70) Schnee
    b._client.emit('map', { itemDamage: 7, scale: 0, locked: false, columns: 4, rows: 2, x: 60, y: 70, data: Buffer.alloc(8, 8 * 4 + 2) })
    r = await t.api('GET', '/api/inventory/alpha')
    const v2 = r.data.slots[9].map.v
    t.chk('Teil-Update: neuer Stand', v2 > v1)
    png = liesPng(Buffer.from(await (await t.roh('GET', `/api/inventory/alpha/map/7?v=${v2}`)).arrayBuffer()))
    t.chk('Teil-Update: nur dieser Bereich geändert', JSON.stringify(png.px(61, 71)) === JSON.stringify([255, 255, 255, 255]) && JSON.stringify(png.px(64, 70)) === JSON.stringify([55, 55, 220, 255]) && JSON.stringify(png.px(59, 70)) === JSON.stringify([0x7f, 0xb2, 0x38, 255]))
    // Nur Markierungen und kaputte Pakete ändern nichts
    b._client.emit('map', { itemDamage: 7, scale: 0, locked: false, columns: 0 })
    b._client.emit('map', { itemDamage: 7, scale: 0, locked: false, columns: 100, rows: 100, x: 50, y: 50, data: Buffer.alloc(10000) })
    b._client.emit('map', { itemDamage: 7, scale: 0, locked: false, columns: 4, rows: 4, x: 0, y: 0, data: Buffer.alloc(3) })
    b._client.emit('map', { itemDamage: -1, columns: 1, rows: 1, x: 0, y: 0, data: Buffer.alloc(1) })
    r = await t.api('GET', '/api/inventory/alpha')
    t.chk('Markierungen/kaputte Pakete: Bild bleibt', r.data.slots[9].map.v === v2)

    // Karte in einer Shulkerkiste und in einem offenen Fenster bekommt auch den Stand
    inv.slots[12] = t.item('shulker_box', 1, [{ type: 'container', data: { contents: [t.rohSlot('filled_map', 1, [{ type: 'map_id', data: 7 }])] } }])
    r = await t.api('GET', '/api/inventory/alpha')
    t.chk('Karte in der Shulkerkiste: mit Stand', r.data.slots[12].contents.items[0].map.v === v2, r.data.slots[12].contents.items[0])

    // Rechte und Server
    t.chk('Ohne Zugriff auf den Account: 403', (await t.roh('GET', '/api/inventory/alpha/map/7', 'paul')).status === 403)
    t.chk('Ungültige Nummer: 400', (await t.roh('GET', '/api/inventory/alpha/map/abc')).status === 400 && (await t.roh('GET', '/api/inventory/alpha/map/99999999999')).status === 400)
    t.chk('Bravo ist auf demselben Server: kennt die Karte auch', (await t.roh('GET', '/api/inventory/bravo/map/7')).status === 200)

    // ---------- Dashboard ----------
    let playwright
    try { playwright = require('playwright') } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
    const { chromium, devices } = playwright
    const base = `http://127.0.0.1:${process.env.PORT}`
    const shot = process.env.TEST_SCREENSHOTS
    const browser = await chromium.launch()
    const keks = async () => {
      const lr = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (lr.headers.get('set-cookie') || '').split(';')[0].split('=')
      return [{ name: k, value: v, domain: '127.0.0.1', path: '/' }]
    }
    const seite = async (opts) => {
      const ctx = await browser.newContext(opts)
      await ctx.addCookies(await keks())
      const p = await ctx.newPage()
      p.fehler = []
      p.on('pageerror', (e) => p.fehler.push(e.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/`)
      await p.waitForSelector('#invBody .slot[data-slot="9"]', { timeout: 400000 })
      return { ctx, p }
    }
    const bildGeladen = (p, sel) => p.evaluate(async (s) => {
      for (let i = 0; i < 50; i++) {
        const img = document.querySelector(s)
        if (img && img.complete && img.naturalWidth) return img.naturalWidth
        await new Promise((r) => setTimeout(r, 100))
      }
      return 0
    }, sel)
    let { ctx, p } = await seite({ viewport: { width: 1280, height: 1000 } })
    await p.hover('#invBody .slot[data-slot="9"]')
    t.chk('Maus auf Karte: Kästchen mit Bild', !(await p.$eval('#itemPeek', (el) => el.hidden)) && (await bildGeladen(p, '#itemPeek img.map-img')) === 128)
    t.chk('... mit Nummer', /Karte #7/.test(await p.$eval('#itemPeek', (el) => el.textContent)))
    if (shot) await p.screenshot({ path: `${shot}/karte.png` })
    await p.hover('#invBody .slot[data-slot="10"]')
    t.chk('Unbekannte Karte: Hinweis statt Bild', /kennt der Manager noch nicht/.test(await p.$eval('#itemPeek', (el) => el.textContent)) && !(await p.$('#itemPeek img.map-img')))
    // Bild ändert sich -> neues Bild wird geladen
    await p.hover('#invBody .slot[data-slot="9"]')
    const src1 = await p.$eval('#itemPeek img.map-img', (el) => el.getAttribute('src'))
    b._client.emit('map', { itemDamage: 7, scale: 0, locked: false, columns: 128, rows: 128, x: 0, y: 0, data: Buffer.alloc(128 * 128, 4 * 4 + 2) })
    await p.evaluate(() => loadInventory(true))
    const src2 = await p.$eval('#itemPeek img.map-img', (el) => el.getAttribute('src'))
    t.chk('Neues Bild: neue Adresse, wird geladen', src1 !== src2 && (await bildGeladen(p, '#itemPeek img.map-img')) === 128, [src1, src2])
    t.chk('Computer: keine JS-Fehler', p.fehler.length === 0, p.fehler)
    await ctx.close()

    const iphone = { ...devices['iPhone 13'] }
    delete iphone.defaultBrowserType
    ;({ ctx, p } = await seite(iphone))
    await p.tap('#invBody .slot[data-slot="9"]')
    t.chk('Handy: Antippen zeigt die Karte im Detailbereich', (await bildGeladen(p, '#invDetail img.map-img')) === 128)
    const breit = await p.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth)
    t.chk('Handy: nichts ragt seitlich heraus', breit <= 0, breit)
    if (shot) await p.screenshot({ path: `${shot}/karte-handy.png` })
    t.chk('Handy: keine JS-Fehler', p.fehler.length === 0, p.fehler)
    await ctx.close()
    await browser.close()
  },
}
