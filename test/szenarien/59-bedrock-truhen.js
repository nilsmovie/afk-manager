// Bedrock-Accounts: Truhen-Menüs von Plugins (Geyser-Platzhalter-Truhe) anzeigen und anklicken,
// dazu Leben und Hunger - Pakete, Klick-Anfragen an den Server, Rechte, Browser.
const nbt = require('prismarine-nbt')
const tuning = require('../../bedrock-tuning')
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mP8z8DwnwEIGBkYGRgAAA4FAgBpJ1nAAAAAAElFTkSuQmCC', 'base64')

const LUFT = { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0 }
const item = (id, count = 1, stack = 0, tags = null) => ({
  network_id: id, count, metadata: 0, has_stack_id: !!stack, ...(stack ? { stack_id: stack } : {}), block_runtime_id: 0,
  extra: tags ? { has_nbt: true, nbt: { version: 1, nbt: nbt.comp(tags) }, can_place_on: [], can_destroy: [] } : { has_nbt: false, can_place_on: [], can_destroy: [] },
})
// Geysers Auffüll-Platz in kleinen Menüs: Barriere ohne Stapel-Nummer
const PLATZHALTER = item(416, 1, 0, { display: nbt.comp({ Name: nbt.string('§rUnusable Space') }) })
const REGISTRY = [['diamond', 304], ['emerald', 512], ['apple', 257], ['barrier', 416], ['clock', 393], ['arrow', 302]]
  .map(([name, id]) => ({ name: `minecraft:${name}`, runtime_id: id }))

module.exports = {
  name: 'Bedrock-Truhen-Menüs und Leben',
  accounts: [{ username: 'java1', everJoined: true }, { username: '.eins', everJoined: true }],
  dateien: {
    'item-icons/de_de.json': JSON.stringify({ 'item.minecraft.diamond': 'Diamant', 'item.minecraft.emerald': 'Smaragd', 'item.minecraft.apple': 'Apfel', 'item.minecraft.clock': 'Uhr', 'item.minecraft.arrow': 'Pfeil' }),
    'item-icons/item/diamond.png': PNG,
  },
  async run (t) {
    t.chk('Alle online', await t.alleEinloggenBis(async () => (await t.liste()).every((a) => a.status === 'online'), 120000))
    const c = t.bedrock('eins')
    t.chk('Fenster- und Leben-Pakete werden gelesen und weitergereicht',
      ['start_game', 'update_attributes', 'block_entity_data', 'container_open', 'container_close', 'item_stack_response'].every((n) => c.cfg.keepPackets.includes(n) && c.cfg.forward.includes(n)), c.cfg.forward)

    // ---------- Thread-Filter (bedrockTuning.slimEvent) ----------
    const ctx = {}
    t.chk('Filter: Leben vor start_game -> nicht weiterreichen', tuning.slimEvent('update_attributes', { runtime_entity_id: 7n, attributes: [{ name: 'minecraft:health', current: 1, max: 20 }] }, ctx) === null)
    tuning.slimEvent('start_game', { runtime_entity_id: 7n, viel: 'x'.repeat(1000) }, ctx)
    t.chk('Filter: Leben eines Mobs -> nicht weiterreichen', tuning.slimEvent('update_attributes', { runtime_entity_id: 99n, attributes: [{ name: 'minecraft:health', current: 3, max: 20 }] }, ctx) === null)
    const eigen = tuning.slimEvent('update_attributes', { runtime_entity_id: 7n, attributes: [{ name: 'minecraft:movement', current: 0.1, max: 3 }, { name: 'minecraft:health', current: 17, max: 20, min: 0, modifiers: [] }] }, ctx)
    t.chk('Filter: eigene Werte, nur Leben/Hunger', JSON.stringify(eigen) === JSON.stringify({ runtime_entity_id: '7', attributes: [{ name: 'minecraft:health', current: 17, max: 20 }] }), eigen)
    t.chk('Filter: Blöcke ohne Namen -> nicht weiterreichen', tuning.slimEvent('block_entity_data', { position: { x: 1, y: 2, z: 3 }, nbt: nbt.comp({ id: nbt.string('Sign') }) }) === null)

    // ---------- Leben und Hunger ----------
    c.emit('start_game', { runtime_entity_id: 7n })
    c.emit('item_registry', { itemstates: REGISTRY })
    const inv = new Array(36).fill(LUFT)
    inv[0] = item(304, 3, 101) // Schnellleiste 1: 3 Diamanten
    inv[9] = item(257, 10, 102) // erste Inventar-Reihe: 10 Äpfel
    inv[10] = item(512, 1, 103)
    c.emit('inventory_content', { window_id: 'inventory', input: inv, container: { container_id: 'hotbar_and_inventory' }, storage_item: LUFT })
    c.emit('update_attributes', { runtime_entity_id: 99n, attributes: [{ name: 'minecraft:health', current: 2, max: 20 }], tick: 0n })
    c.emit('update_attributes', { runtime_entity_id: 7n, attributes: [{ name: 'minecraft:health', current: 17.5, max: 20 }, { name: 'minecraft:player.hunger', current: 14, max: 20 }, { name: 'minecraft:player.saturation', current: 5, max: 20 }], tick: 0n })
    let r = await t.api('GET', '/api/inventory/.eins')
    t.chk('API: eigenes Leben und Hunger (Mob in der Nähe zählt nicht)', r.data.health === 17.5 && r.data.food === 14, { health: r.data.health, food: r.data.food })

    // ---------- Truhen-Menü öffnen ----------
    c.emit('block_entity_data', { position: { x: 10, y: 64, z: -5 }, nbt: nbt.comp({ x: nbt.int(10), y: nbt.int(64), z: nbt.int(-5), CustomName: nbt.string('§6§lShop <b>x</b>') }) })
    c.emit('block_entity_data', { position: { x: 0, y: 64, z: 0 }, nbt: nbt.comp({ id: nbt.string('Sign') }) })
    c.emit('container_open', { window_id: 5, window_type: 'container', coordinates: { x: 10, y: 64, z: -5 }, runtime_entity_id: -1n })
    r = await t.api('GET', '/api/inventory/.eins')
    let w = r.data.window
    t.chk('API: Fenster offen, Titel in Farbe, Inhalt kommt noch', r.data.windowOpen && w && w.bedrock && w.title.text === 'Shop <b>x</b>' && w.title.segs[0].c === '#FFAA00' && w.title.segs[0].b === 1 && w.loading === true && w.clickable === true, w)
    t.chk('Log: Fenster vom Server', t.logEnthaelt(/\[\.eins\] \[Bedrock\] Fenster vom Server: „Shop/))
    const menu = new Array(27).fill(PLATZHALTER)
    for (let i = 0; i < 9; i++) menu[i] = LUFT
    menu[2] = item(512, 1, 33, { display: nbt.comp({ Name: nbt.string('§aKaufen'), Lore: nbt.list(nbt.string(['§7Preis: 5'])) }) })
    menu[4] = item(304, 9, 34)
    menu[6] = item(393, 1, 35)
    c.emit('inventory_content', { window_id: 5, input: menu, container: { container_id: 'container' }, storage_item: LUFT })
    w = (await t.api('GET', '/api/inventory/.eins')).data.window
    t.chk('API: Geysers Auffüll-Reihen weg -> 1 Reihe (generic_9x1)', w && w.type === 'generic_9x1' && w.inventoryStart === 9 && w.slots.length === 45 && w.loading === false, w && { type: w.type, start: w.inventoryStart, n: w.slots.length })
    t.chk('API: Items im Menü mit Name und Beschreibung', w && w.slots[2] && w.slots[2].custom === 'Kaufen' && w.slots[2].lore[0].text === 'Preis: 5' && w.slots[4].label === 'Diamant' && w.slots[4].count === 9, w && w.slots.slice(0, 7))
    t.chk('API: eigenes Inventar unter dem Fenster (Inventar, dann Schnellleiste)', w && w.slots[9].label === 'Apfel' && w.slots[9].count === 10 && w.slots[36].label === 'Diamant' && w.slots[36].count === 3, w && [w.slots[9], w.slots[36]])

    // ---------- Klicks ----------
    const anfragen = () => c.pakete.filter((p) => p[0] === 'item_stack_request').map((p) => p[1].requests[0])
    const klick = (slot, button = 0, windowId = w.id) => t.api('POST', '/api/inventory/.eins/window-click', { windowId, slot, button })
    const antwort = (req, status = 'ok', containers = []) => c.emit('item_stack_response', { responses: [{ status, request_id: req.request_id, containers }] })
    const slotEintrag = (slot, count, id) => ({ slot, hotbar_slot: slot, count, item_stack_id: id, custom_name: '', filtered_custom_name: '', durability_correction: 0 })

    // Linksklick auf "Kaufen": Item an die Maus (wie im Spiel), Server bricht ab (Menü)
    let laeuft = klick(2)
    t.chk('Klick: Anfrage geht raus', await t.warteBis(() => anfragen().length === 1, 5000))
    let q = anfragen()[0]
    let a = q && q.actions[0]
    t.chk('Klick: "nehmen" aus dem Menü-Platz 2 an die Maus, mit Stapel-Nummer', a && q.request_id === -1 && a.type_id === 'take' && a.legacy_type_id === 0 && a.count === 1 &&
      a.source.slot_type.container_id === 'container' && a.source.slot === 2 && a.source.stack_id === 33 && a.destination.slot_type.container_id === 'cursor' && a.destination.stack_id === 0 && Array.isArray(q.custom_names), q)
    r = await klick(4)
    t.chk('Klick: zweiter Klick, solange der erste läuft -> "Moment"', r.status === 400 && /Moment/.test(r.data.error) && anfragen().length === 1, r)
    antwort(q, 'ok', [{ slot_type: { container_id: 'cursor' }, slots: [slotEintrag(0, 1, 40)] }, { slot_type: { container_id: 'container' }, slots: [slotEintrag(2, 0, 0)] }])
    r = await laeuft
    t.chk('Klick: bestätigt', r.status === 200, r)
    w = (await t.api('GET', '/api/inventory/.eins')).data.window
    t.chk('Klick: Item hängt an der Maus, Platz leer', w.cursor && w.cursor.custom === 'Kaufen' && w.slots[2] === null, { cursor: w.cursor, s2: w.slots[2] })
    // Der Java-Server bricht im Menü ab: Platz zurück, Maus leer (Geyser schickt beides)
    c.emit('inventory_slot', { window_id: 5, slot: 2, item: menu[2] })
    c.emit('inventory_slot', { window_id: 'ui', slot: 0, item: LUFT })
    w = (await t.api('GET', '/api/inventory/.eins')).data.window
    t.chk('Klick: Menü stellt es wieder hin, Maus leer', !w.cursor && w.slots[2] && w.slots[2].custom === 'Kaufen', { cursor: w.cursor, s2: w.slots[2] })

    // Rechtsklick auf 9 Diamanten: größere Hälfte (5) - Server lehnt ab -> alter Stand
    laeuft = klick(4, 1)
    await t.warteBis(() => anfragen().length === 2, 5000)
    q = anfragen()[1]
    t.chk('Rechtsklick: größere Hälfte (5 von 9), neue Anfrage-Nummer', q && q.request_id === -3 && q.actions[0].type_id === 'take' && q.actions[0].count === 5 && q.actions[0].source.stack_id === 34, q)
    antwort(q, 'error')
    r = await laeuft
    w = (await t.api('GET', '/api/inventory/.eins')).data.window
    t.chk('Abgelehnt: Meldung und alter Stand', r.status === 400 && /abgelehnt/.test(r.data.error) && w.slots[4].count === 9 && !w.cursor, { r, s4: w.slots[4], cursor: w.cursor })

    // Ganzen Stapel nehmen und in einen leeren Inventar-Platz legen (Platz 9+2 = Inventar-Platz 11)
    laeuft = klick(4, 0)
    await t.warteBis(() => anfragen().length === 3, 5000)
    antwort(anfragen()[2], 'ok', [{ slot_type: { container_id: 'cursor' }, slots: [slotEintrag(0, 9, 50)] }, { slot_type: { container_id: 'container' }, slots: [slotEintrag(4, 0, 0)] }])
    await laeuft
    laeuft = klick(11, 0)
    await t.warteBis(() => anfragen().length === 4, 5000)
    q = anfragen()[3]
    a = q && q.actions[0]
    t.chk('Ablegen: "platzieren" von der Maus in Inventar-Platz 11', a && a.type_id === 'place' && a.legacy_type_id === 1 && a.count === 9 && a.source.slot_type.container_id === 'cursor' && a.source.stack_id === 50 && a.destination.slot_type.container_id === 'inventory' && a.destination.slot === 11 && a.destination.stack_id === 0, q)
    antwort(q, 'ok', [{ slot_type: { container_id: 'inventory' }, slots: [slotEintrag(11, 9, 51)] }, { slot_type: { container_id: 'cursor' }, slots: [slotEintrag(0, 0, 0)] }])
    await laeuft
    w = (await t.api('GET', '/api/inventory/.eins')).data.window
    r = await t.api('GET', '/api/inventory/.eins')
    t.chk('Ablegen: liegt im Inventar, Maus leer', w.slots[11] && w.slots[11].label === 'Diamant' && w.slots[11].count === 9 && !w.cursor && r.data.slots[11] && r.data.slots[11].count === 9, { s11: w.slots[11], cursor: w.cursor })

    // Tauschen: Apfel an die Maus, dann auf den Smaragd (Inventar-Platz 10 = Fenster-Platz 10)
    laeuft = klick(9, 0)
    await t.warteBis(() => anfragen().length === 5, 5000)
    antwort(anfragen()[4], 'ok', [{ slot_type: { container_id: 'cursor' }, slots: [slotEintrag(0, 10, 60)] }])
    await laeuft
    laeuft = klick(10, 0)
    await t.warteBis(() => anfragen().length === 6, 5000)
    q = anfragen()[5]
    t.chk('Tauschen: anderes Item -> "tauschen" mit beiden Stapel-Nummern', q && q.actions[0].type_id === 'swap' && q.actions[0].source.stack_id === 60 && q.actions[0].destination.slot_type.container_id === 'inventory' && q.actions[0].destination.slot === 10 && q.actions[0].destination.stack_id === 103, q)
    antwort(q, 'ok')
    await laeuft
    w = (await t.api('GET', '/api/inventory/.eins')).data.window
    t.chk('Tauschen: Smaragd an der Maus, Äpfel auf dem Platz', w.cursor && w.cursor.label === 'Smaragd' && w.slots[10] && w.slots[10].label === 'Apfel', { cursor: w.cursor, s10: w.slots[10] })
    // Wegwerfen (außerhalb), ohne Antwort vom Server -> gilt nach der Wartezeit als angekommen
    laeuft = klick(-999, 0)
    await t.warteBis(() => anfragen().length === 7, 5000)
    q = anfragen()[6]
    t.chk('Wegwerfen: "fallen lassen" von der Maus', q && q.actions[0].type_id === 'drop' && q.actions[0].count === 1 && q.actions[0].source.slot_type.container_id === 'cursor' && q.actions[0].randomly === false, q)
    r = await laeuft
    t.chk('Ohne Antwort: nach der Wartezeit fertig, Maus leer', r.status === 200 && !(await t.api('GET', '/api/inventory/.eins')).data.window.cursor, r)

    // Ungültiges
    r = await klick(45)
    t.chk('Platz hinter dem Inventar (gibt es nicht) -> abgelehnt', r.status === 400 && /gibt es nicht/.test(r.data.error), r)
    r = await klick(0)
    t.chk('Leerer Platz ohne Item an der Maus -> abgelehnt', r.status === 400 && /Leerer Platz/.test(r.data.error) && anfragen().length === 7, r)
    r = await klick(2, 0, w.id + 1)
    t.chk('Falsches Fenster -> abgelehnt', r.status === 400 && /nicht mehr offen/.test(r.data.error), r)

    // Schließen wie im Spiel
    r = await t.api('POST', '/api/inventory/.eins/window-close', {})
    const zu = c.pakete.filter((p) => p[0] === 'container_close').map((p) => p[1])
    t.chk('Schließen: container_close an den Server (Nummer wie beim Öffnen)', r.status === 200 && r.data.wasOpen && zu.length === 1 && zu[0].window_id === 5 && zu[0].window_type === 'container' && zu[0].server === false, { r: r.data, zu })
    t.chk('Schließen: Fenster weg', (await t.api('GET', '/api/inventory/.eins')).data.window === null)

    // Fenster Nr. 1 ("first"), Inhalt kommt VOR dem Öffnen, 54 Plätze, Server schließt
    const gross = new Array(54).fill(LUFT)
    gross[53] = item(302, 64, 70)
    c.emit('inventory_content', { window_id: 'first', input: gross, container: { container_id: 'container' }, storage_item: LUFT })
    c.emit('container_open', { window_id: 'first', window_type: 'container', coordinates: { x: 1, y: 1, z: 1 }, runtime_entity_id: -1n })
    w = (await t.api('GET', '/api/inventory/.eins')).data.window
    t.chk('Großes Menü: Inhalt von vorher übernommen, 6 Reihen, Titel leer', w && w.type === 'generic_9x6' && w.slots[53] && w.slots[53].count === 64 && w.title.text === '', w && { type: w.type, s53: w.slots[53], title: w.title })
    await t.api('POST', '/api/inventory/.eins/window-close', {})
    const zu2 = c.pakete.filter((p) => p[0] === 'container_close').map((p) => p[1])
    t.chk('Fenster 1: beim Schließen wieder als "first" geschickt', zu2.length === 2 && zu2[1].window_id === 'first', zu2)
    c.emit('container_open', { window_id: 7, window_type: 'hopper', coordinates: { x: 2, y: 2, z: 2 }, runtime_entity_id: -1n })
    c.emit('inventory_content', { window_id: 7, input: [item(304, 1, 80), LUFT, LUFT, LUFT, LUFT], container: { container_id: 'container' }, storage_item: LUFT })
    w = (await t.api('GET', '/api/inventory/.eins')).data.window
    t.chk('Trichter: 5 Plätze, klickbar', w && w.type === 'hopper' && w.inventoryStart === 5 && w.clickable === true, w && w.type)
    c.emit('container_close', { window_id: 7, window_type: 'hopper', server: true })
    t.chk('Server schließt das Fenster', (await t.api('GET', '/api/inventory/.eins')).data.window === null)
    const zu3 = c.pakete.filter((p) => p[0] === 'container_close').map((p) => p[1])
    t.chk('Server schließt: Bestätigung zurück (wie das Spiel, sonst öffnet Geyser nichts mehr)', zu3.length === 3 && zu3[2].window_id === 7 && zu3[2].window_type === 'hopper' && zu3[2].server === false, zu3)
    c.emit('container_close', { window_id: 7, window_type: 'hopper', server: false })
    c.emit('container_close', { window_id: 'first', window_type: 'container', server: true })
    const zu4 = c.pakete.filter((p) => p[0] === 'container_close').map((p) => p[1])
    t.chk('Echo vom Server (server=false) -> keine Antwort; auch unbekanntes Fenster wird bestätigt', zu4.length === 4 && zu4[3].window_id === 'first' && zu4[3].server === false, zu4)
    c.emit('container_open', { window_id: 8, window_type: 'furnace', coordinates: { x: 3, y: 3, z: 3 }, runtime_entity_id: -1n })
    c.emit('inventory_content', { window_id: 8, input: [item(304, 1, 90), LUFT, LUFT], container: { container_id: 'furnace_ingredient' }, storage_item: LUFT })
    w = (await t.api('GET', '/api/inventory/.eins')).data.window
    r = await klick(0, 0, w.id)
    t.chk('Ofen: nur ansehen, Klick abgelehnt', w.clickable === false && r.status === 400 && /keine Klicks/.test(r.data.error), { w: w && w.type, r })
    c.emit('container_close', { window_id: 8, window_type: 'furnace', server: true })

    // Protokoll und Rechte
    const audit = (await t.api('GET', '/api/audit')).data.entries || []
    t.chk('Protokoll: Klicks und Schließen mit Titel', audit.some((e) => e.action === 'Klick im Fenster' && e.target === '.eins' && /Linksklick auf 1× Kaufen in „Shop/.test(e.detail || '')) && audit.some((e) => e.action === 'Fenster geschlossen' && e.target === '.eins'), audit.slice(0, 8).map((e) => `${e.action}: ${e.detail}`))
    await t.api('POST', '/api/users', { username: 'paul', password: 'geheim123', role: 'user', allowedAccounts: ['java1'] })
    c.emit('container_open', { window_id: 9, window_type: 'container', coordinates: { x: 10, y: 64, z: -5 }, runtime_entity_id: -1n })
    c.emit('inventory_content', { window_id: 9, input: menu, container: { container_id: 'container' }, storage_item: LUFT })
    w = (await t.api('GET', '/api/inventory/.eins')).data.window
    const vorher = anfragen().length
    t.chk('User: Klick in fremdem Bedrock-Fenster verboten', (await t.api('POST', '/api/inventory/.eins/window-click', { windowId: w.id, slot: 2, button: 0 }, 'paul')).status === 403 && anfragen().length === vorher)
    t.chk('User: Schließen verboten', (await t.api('POST', '/api/inventory/.eins/window-close', {}, 'paul')).status === 403)

    // ---------- Im Browser ----------
    let chromium
    try { ({ chromium } = require('playwright')) } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
    const browser = await chromium.launch()
    const shot = process.env.TEST_SCREENSHOTS
    const zr = Math.max(1, Number(process.env.TEST_ZEITRAFFER || 40))
    const base = `http://127.0.0.1:${process.env.PORT}`
    for (const [breite, touch] of [[1280, false], [390, true]]) {
      const ww = `(${breite}px)`
      const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
      const ctxB = await browser.newContext({ viewport: { width: breite, height: 1300 }, deviceScaleFactor: 1, hasTouch: touch, isMobile: touch })
      await ctxB.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctxB.newPage()
      const fehler = []
      p.on('pageerror', (err) => fehler.push(err.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/`)
      const neu = () => p.evaluate(() => loadInventory(true))
      const tippe = async (sel) => { await p.waitForTimeout(250); return touch ? p.tap(sel, { force: true }) : p.click(sel, { force: true }) }
      await p.waitForFunction(() => Array.from(document.querySelectorAll('#invAccountSelect option')).some((o) => o.value === '.eins'), null, { timeout: 10000 * zr })
      await p.selectOption('#invAccountSelect', '.eins')
      await neu()
      const da = await p.waitForFunction(() => !document.getElementById('invWindow').hidden && /Shop/.test(document.getElementById('winTitle').textContent) && document.querySelectorAll('#winContainer .slot[data-wslot]').length === 9, null, { timeout: 10000 * zr }).then(() => true, () => false)
      t.chk(`Browser ${ww}: Bedrock-Menü mit Titel und einer Reihe`, da)
      t.chk(`Browser ${ww}: Titel in Farbe, kein HTML aus dem Titel`, await p.$eval('#winTitle', (el) => !!el.querySelector('span[style*="color"]') && !el.querySelector('b')) && /Shop <b>x<\/b>/.test(await p.textContent('#winTitle')))
      t.chk(`Browser ${ww}: kein "nur ansehen"-Hinweis im klickbaren Menü`, !/keine Klicks/.test(await p.textContent('#winNote')))
      if (shot) { await p.$eval('#invCard', (el) => el.scrollIntoView()); await p.screenshot({ path: `${shot}/bedrock-menue-${breite}.png`, fullPage: false }) }
      const n = anfragen().length
      if (touch) {
        await tippe('#winContainer .slot[data-wslot="2"]')
        await p.waitForSelector('#winDetail button', { timeout: 5000 * zr })
        t.chk(`Browser ${ww}: Antippen zeigt Name, Beschreibung und Knöpfe`, /Kaufen/.test(await p.textContent('#winDetail')) && /Preis: 5/.test(await p.textContent('#winDetail')))
        await tippe('#winDetail button')
      } else {
        await tippe('#winContainer .slot[data-wslot="2"]')
      }
      t.chk(`Browser ${ww}: Klick schickt "nehmen"`, await t.warteBis(() => anfragen().length === n + 1, 8000) && anfragen()[n].actions[0].type_id === 'take' && anfragen()[n].actions[0].source.slot === 2, anfragen().slice(n))
      antwort(anfragen()[n], 'ok', [{ slot_type: { container_id: 'cursor' }, slots: [slotEintrag(0, 1, 200 + breite)] }])
      await p.waitForTimeout(300)
      // Server bricht ab und öffnet die nächste Seite
      c.emit('inventory_slot', { window_id: 'ui', slot: 0, item: LUFT })
      c.emit('block_entity_data', { position: { x: 11, y: 64, z: -5 }, nbt: nbt.comp({ CustomName: nbt.string('§2Seite 2') }) })
      const zb = c.pakete.filter((x) => x[0] === 'container_close').length
      c.emit('container_close', { window_id: 9, window_type: 'container', server: true })
      t.chk(`Browser ${ww}: Schließen vom Server bestätigt`, c.pakete.filter((x) => x[0] === 'container_close').length === zb + 1 && c.pakete.filter((x) => x[0] === 'container_close').pop()[1].window_id === 9)
      c.emit('container_open', { window_id: 10, window_type: 'container', coordinates: { x: 11, y: 64, z: -5 }, runtime_entity_id: -1n })
      c.emit('inventory_content', { window_id: 10, input: menu, container: { container_id: 'container' }, storage_item: LUFT })
      await neu()
      t.chk(`Browser ${ww}: nächste Seite erscheint`, await p.waitForFunction(() => /Seite 2/.test(document.getElementById('winTitle').textContent), null, { timeout: 8000 * zr }).then(() => true, () => false))
      t.chk(`Browser ${ww}: kein seitliches Scrollen`, (await p.evaluate(() => document.documentElement.scrollWidth)) <= breite)
      const z0 = c.pakete.filter((x) => x[0] === 'container_close').length
      await tippe('#winCloseBtn')
      t.chk(`Browser ${ww}: Schließen-Knopf schickt container_close`, await t.warteBis(() => c.pakete.filter((x) => x[0] === 'container_close').length === z0 + 1, 8000) && c.pakete.filter((x) => x[0] === 'container_close').pop()[1].window_id === 10)
      await neu()
      t.chk(`Browser ${ww}: danach Inventar mit Leben und Hunger`, await p.waitForFunction(() => document.getElementById('invWindow').hidden && /17,?5|17\.5/.test(document.getElementById('invStats').textContent) && /14/.test(document.getElementById('invStats').textContent), null, { timeout: 8000 * zr }).then(() => true, () => false), await p.textContent('#invStats'))
      t.chk(`Browser ${ww}: keine Fehler auf der Seite`, fehler.length === 0, fehler)
      // fürs nächste Gerät wieder ein Menü öffnen
      c.emit('container_open', { window_id: 9, window_type: 'container', coordinates: { x: 10, y: 64, z: -5 }, runtime_entity_id: -1n })
      c.emit('inventory_content', { window_id: 9, input: menu, container: { container_id: 'container' }, storage_item: LUFT })
      await ctxB.close()
    }
    await browser.close()
  },
}
