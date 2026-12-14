// Inhalt von Shulkerkisten und Bündeln im Inventar-Widget: Daten in /api/inventory, schwebendes
// Kästchen neben dem Feld (Maus), Anzeige im Detailbereich (Handy), auch in offenen Fenstern.
// Gültiges 2x2-PNG (selbst erzeugt, kein Spielbild)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mP8z8DwnwEIGBkYGRgAAA4FAgBpJ1nAAAAAAElFTkSuQmCC', 'base64')
module.exports = {
  name: 'Shulker-Inhalt',
  accounts: [{ username: 'alpha', everJoined: true }],
  dateien: {
    'item-icons/de_de.json': JSON.stringify({ 'item.minecraft.diamond': 'Diamant', 'item.minecraft.golden_apple': 'Goldener Apfel', 'block.minecraft.blue_shulker_box': 'Blaue Shulkerkiste', 'item.minecraft.bundle': 'Bündel' }),
    'item-icons/item/diamond.png': PNG,
  },
  async run (t) {
    t.chk('online', await t.alleEinloggenBis(async () => (await t.status('alpha')) === 'online', 60000))
    const b = t.java('alpha')
    const inv = b.inventory
    const reg = b.registry
    const boese = { type: 'string', value: '<img src=x onerror=window.__xss=1>' }
    const shulker = t.item('blue_shulker_box', 1, [{ type: 'container',
      data: { contents: [t.rohSlot('diamond', 12), t.rohSlot(), t.rohSlot('golden_apple', 3), t.rohSlot(), t.rohSlot('diamond', 5),
        t.rohSlot('diamond_sword', 1, [{ type: 'enchantments', data: { enchantments: [{ id: reg.enchantmentsByName.sharpness.id, level: 5 }] } }, { type: 'custom_name', data: boese }, { type: 'lore', data: [{ type: 'string', value: 'Uraltes Schwert' }] }])] } }])
    inv.slots[9] = shulker
    inv.slots[10] = t.item('shulker_box', 1)
    inv.slots[11] = t.item('bundle', 1, [{ type: 'bundle_contents', data: { contents: [t.rohSlot('stick', 5), t.rohSlot('string', 2)] } }])
    inv.setzen(12, 'diamond', 4)

    // ---- Daten ----
    const r = await t.api('GET', '/api/inventory/alpha')
    const c = r.data.slots[9].contents
    t.chk('API: Shulker mit 27 Plätzen und 4 Items', c && c.kind === 'container' && c.size === 27 && c.items.length === 4, c)
    t.chk('API: Plätze stimmen (0, 2, 4, 5)', c && c.items.map((x) => x.slot).join(',') === '0,2,4,5', c && c.items.map((x) => x.slot))
    t.chk('API: deutsche Namen und Anzahl', c && c.items[0].label === 'Diamant' && c.items[0].count === 12 && c.items[1].label === 'Goldener Apfel', c && c.items.slice(0, 2))
    t.chk('API: Verzauberung des Schwerts drin', c && c.items[3].enchants[0].name === 'sharpness')
    t.chk('API: Items darin ohne eigenen Inhalt, aber mit Beschreibung', c && c.items.every((x) => x.contents === undefined) && c.items[3].lore && c.items[3].lore[0].text === 'Uraltes Schwert', c && c.items[3])
    t.chk('API: leere Shulkerkiste -> leer', JSON.stringify(r.data.slots[10].contents) === JSON.stringify({ kind: 'container', size: 27, items: [] }), r.data.slots[10].contents)
    t.chk('API: Bündel mit 2 Items', r.data.slots[11].contents && r.data.slots[11].contents.kind === 'bundle' && r.data.slots[11].contents.items.length === 2, r.data.slots[11].contents)
    t.chk('API: normales Item ohne Inhalt', r.data.slots[12].contents === undefined)

    let playwright
    try { playwright = require('playwright') } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
    const { chromium, devices } = playwright
    const base = `http://127.0.0.1:${process.env.PORT}`
    const shot = process.env.TEST_SCREENSHOTS
    const browser = await chromium.launch()
    const keks = async () => {
      const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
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
      await p.waitForSelector('#invBody .slot[data-slot="9"] img, #invBody .slot[data-slot="9"] .sym', { timeout: 15000 })
      return { ctx, p }
    }
    // Die Seite fragt das Inventar alle 1,5 s ab - im Zeitraffer der Tests vergeht dafür zu wenig echte
    // Zeit (auch Playwrights Wartezeiten laufen hier 40x schneller). Darum gezielt neu laden.
    const neuLaden = (p) => p.evaluate(() => loadInventory(true))
    const peek = (p) => p.evaluate(() => {
      const el = document.getElementById('itemPeek')
      const r = el.getBoundingClientRect()
      return { hidden: el.hidden, text: el.textContent, cells: el.querySelectorAll('.peek-grid .slot.mini').length, filled: el.querySelectorAll('.peek-grid .slot.mini img, .peek-grid .slot.mini .sym').length, l: r.left, r: r.right, t: r.top, b: r.bottom, vw: window.innerWidth, vh: window.innerHeight }
    })

    // ---------- Computer ----------
    let { ctx, p } = await seite({ viewport: { width: 1280, height: 1000 } })
    await p.mouse.move(5, 5)
    await p.hover('#invBody .slot[data-slot="9"]')
    let k = await peek(p)
    const slotBox = await p.$eval('#invBody .slot[data-slot="9"]', (el) => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right } })
    t.chk('Maus auf Shulker: Kästchen erscheint', !k.hidden, k)
    t.chk('... 27 Plätze, 4 belegt', k.cells === 27 && k.filled === 4, k)
    t.chk('... Titel und Zusammenfassung (17× Diamant)', /Blaue Shulkerkiste/.test(k.text) && /17× Diamant/.test(k.text) && /3× Goldener Apfel/.test(k.text), k.text)
    t.chk('... neben dem Feld, nicht darüber', k.l >= slotBox.r || k.r <= slotBox.l, { k, slotBox })
    t.chk('... ganz im Bild', k.l >= 0 && k.t >= 0 && k.r <= k.vw && k.b <= k.vh, k)
    t.chk('... kein eingeschleustes HTML aus Item-Namen', await p.evaluate(() => !window.__xss && !document.querySelector('#itemPeek img[src="x"]')))
    if (shot) await p.screenshot({ path: `${shot}/shulker-kaestchen.png` })
    await p.hover('#invBody .slot[data-slot="12"]')
    t.chk('Maus auf Diamant: kein Kästchen', (await peek(p)).hidden)
    await p.hover('#invBody .slot[data-slot="10"]')
    k = await peek(p)
    t.chk('Leere Shulkerkiste: "Leer"', !k.hidden && /Leer/.test(k.text), k.text)
    await p.hover('#invBody .slot[data-slot="11"]')
    k = await peek(p)
    t.chk('Bündel: 2 Plätze', !k.hidden && k.cells === 2 && /5× /.test(k.text), k)
    // Inventar wird neu gezeichnet (neue Daten) - Kästchen bleibt
    await p.hover('#invBody .slot[data-slot="9"]')
    inv.setzen(13, 'stick', 1)
    await neuLaden(p)
    t.chk('Neu gezeichnet (Stock auf Platz 13)', (await p.$$('#invBody .slot[data-slot="13"] img, #invBody .slot[data-slot="13"] .sym')).length === 1)
    k = await peek(p)
    t.chk('Nach dem Neuzeichnen bleibt das Kästchen', !k.hidden && k.cells === 27, k)
    await p.mouse.move(5, 5)
    await p.waitForTimeout(200)
    t.chk('Maus weg: Kästchen weg', (await peek(p)).hidden)
    // Klick auf die Shulker -> Detailbereich zeigt den Inhalt auch
    await p.click('#invBody .slot[data-slot="9"]')
    await p.waitForTimeout(300)
    t.chk('Ausgewählt: Inhalt im Detailbereich', (await p.$$('#invDetail .d-contents .slot.mini')).length === 27)
    t.chk('Ausgewählt: Hinweis zum Antippen, nur belegte Plätze anklickbar', /antippen bzw\. anklicken/.test(await p.$eval('#invDetail', (el) => el.textContent)) && (await p.$$('#invDetail .slot.mini[data-inner]')).length === 4)
    // Item in der Kiste anklicken -> Details
    await p.click('#invDetail .slot.mini[data-inner="5"]')
    let pick = await p.$eval('#invDetail', (el) => ({ text: (el.querySelector('.peek-pick') || {}).textContent || '', sel: el.querySelectorAll('.slot.mini.picked').length }))
    t.chk('Schwert angeklickt: Name, Verzauberung, Beschreibung', /Sharpness V|Schärfe V/.test(pick.text) && /Uraltes Schwert/.test(pick.text) && /<img src=x/.test(pick.text) && pick.sel === 1, pick)
    t.chk('... eingeschleustes HTML bleibt Text', await p.evaluate(() => !window.__xss && !document.querySelector('#invDetail img[src="x"]')))
    t.chk('... Auswahl bleibt nach dem Neuzeichnen', await (async () => { inv.setzen(14, 'stick', 2); await neuLaden(p); return /Uraltes Schwert/.test(await p.$eval('#invDetail', (el) => el.textContent)) })())
    t.chk('... Klick auf die Kiste wählt sie nicht ab (Klick bleibt in den Details)', (await p.$$('#invDetail .d-contents')).length === 1)
    await p.click('#invDetail .slot.mini[data-inner="0"]')
    pick = await p.$eval('#invDetail .peek-pick', (el) => el.textContent)
    t.chk('Anderes Item: Diamant, 12 Stück', /Diamant/.test(pick) && /12 Stück/.test(pick), pick)
    await p.click('#invDetail .slot.mini[data-inner="0"]')
    t.chk('Nochmal anklicken: Details zu', (await p.$$('#invDetail .peek-pick')).length === 0)
    if (shot) { await p.click('#invDetail .slot.mini[data-inner="5"]'); await (await p.$('#invCard')).screenshot({ path: `${shot}/shulker-item-details.png` }) }
    await p.click('#invBody .slot[data-slot="9"]') // abwählen (Klick auf denselben Platz)
    // Offenes Fenster (Kiste mit Shulker darin)
    b.fensterOeffnen('minecraft:generic_9x3', { text: 'Kiste' }, { 4: shulker })
    const wr = await t.api('GET', '/api/inventory/alpha')
    t.chk('Fenster: API zeigt Shulker im Fenster', wr.data.window && wr.data.window.slots[4] && wr.data.window.slots[4].contents && wr.data.window.slots[4].contents.items.length === 4, wr.data.window && wr.data.window.slots.slice(0, 6))
    await neuLaden(p)
    await p.waitForSelector('#invBody .slot[data-wslot="4"]', { timeout: 400000 })
    await p.hover('#invBody .slot[data-wslot="4"]')
    k = await peek(p)
    t.chk('Fenster: Kästchen auch dort', !k.hidden && k.cells === 27 && k.filled === 4, k)
    t.chk('Fenster: unten beim Drüberfahren kein zweites Mal', (await p.$$('#winDetail .d-contents')).length === 0)
    t.chk('Computer: keine JS-Fehler', p.fehler.length === 0, p.fehler)
    await ctx.close()

    // ---------- Handy ----------
    b.currentWindow = null
    b.emit('windowClose')
    const iphone = { ...devices['iPhone 13'] }
    delete iphone.defaultBrowserType
    ;({ ctx, p } = await seite(iphone))
    await p.tap('#invBody .slot[data-slot="9"]')
    await p.waitForTimeout(400)
    t.chk('Handy: Antippen zeigt den Inhalt im Detailbereich', (await p.$$('#invDetail .d-contents .slot.mini')).length === 27 && /17× Diamant/.test(await p.$eval('#invDetail', (el) => el.textContent)))
    t.chk('Handy: kein schwebendes Kästchen', (await peek(p)).hidden)
    await p.tap('#invDetail .slot.mini[data-inner="2"]')
    t.chk('Handy: Item antippen zeigt Details (Goldener Apfel, 3 Stück)', /Goldener Apfel/.test(await p.$eval('#invDetail .peek-pick', (el) => el.textContent)) && /3 Stück/.test(await p.$eval('#invDetail .peek-pick', (el) => el.textContent)))
    t.chk('Handy: Kiste bleibt ausgewählt', (await p.$$('#invBody .slot[data-slot="9"].selected')).length === 1)
    const breit = await p.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth)
    t.chk('Handy: nichts ragt seitlich heraus', breit <= 0, breit)
    const drin = await p.evaluate(() => { const d = document.querySelector('#invDetail .d-contents .peek-grid').getBoundingClientRect(); const c = document.getElementById('invCard').getBoundingClientRect(); return d.left >= c.left && d.right <= c.right })
    t.chk('Handy: Raster passt in die Karte', drin)
    if (shot) await p.screenshot({ path: `${shot}/shulker-handy.png`, fullPage: false })
    t.chk('Handy: keine JS-Fehler', p.fehler.length === 0, p.fehler)
    await ctx.close()
    await browser.close()
  },
}
