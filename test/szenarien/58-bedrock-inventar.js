// Bedrock-Accounts im Dashboard: Inventar (Anzeige; Bedienung in Szenario 60) und Formulare vom Server (Bedrock-Fassung
// von Java-Dialogen und Plugin-Menüs) - Daten, Antworten an den Server, Rechte, Browser.
const nbt = require('prismarine-nbt')
// Gültiges 2x2-PNG (selbst erzeugt, kein Spielbild)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mP8z8DwnwEIGBkYGRgAAA4FAgBpJ1nAAAAAAElFTkSuQmCC', 'base64')

// Items so, wie bedrock-protocol sie aus den Paketen liest
const LUFT = { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0 }
const item = (id, count = 1, meta = 0, tags = null, stack = 0) => ({
  network_id: id, count, metadata: meta, has_stack_id: !!stack, ...(stack ? { stack_id: stack } : {}), block_runtime_id: 0,
  extra: tags ? { has_nbt: true, nbt: { version: 1, nbt: nbt.comp(tags) }, can_place_on: [], can_destroy: [] } : { has_nbt: false, can_place_on: [], can_destroy: [] },
})
const REGISTRY = [
  ['diamond_sword', 318], ['bed', 421], ['undyed_shulker_box', 205], ['diamond', 304], ['diamond_helmet', 347],
  ['totem_of_undying', 578], ['shield', 358], ['apple', 257],
].map(([name, id]) => ({ name: `minecraft:${name}`, runtime_id: id }))

module.exports = {
  name: 'Bedrock-Inventar und Formulare',
  accounts: [{ username: 'java1', everJoined: true }, { username: '.eins', everJoined: true }, { username: '.zwei', everJoined: true }],
  dateien: {
    'item-icons/de_de.json': JSON.stringify({
      'item.minecraft.diamond_sword': 'Diamantschwert', 'block.minecraft.red_bed': 'Rotes Bett', 'block.minecraft.black_bed': 'Schwarzes Bett',
      'block.minecraft.shulker_box': 'Shulkerkiste', 'item.minecraft.diamond': 'Diamant', 'item.minecraft.diamond_helmet': 'Diamanthelm',
      'item.minecraft.totem_of_undying': 'Totem der Unsterblichkeit', 'enchantment.minecraft.sharpness': 'Schärfe', 'enchantment.minecraft.mending': 'Reparatur',
    }),
    'item-icons/item/diamond_sword.png': PNG,
  },
  async run (t) {
    t.chk('Alle online', await t.alleEinloggenBis(async () => (await t.liste()).every((a) => a.status === 'online'), 120000), (await t.liste()).map((a) => `${a.username}:${a.status}`))
    const c = t.bedrock('eins')
    const zwei = t.bedrock('zwei')
    t.chk('Inventar- und Formular-Pakete werden gelesen und an den Haupt-Thread gereicht',
      ['item_registry', 'inventory_content', 'inventory_slot', 'player_hotbar', 'modal_form_request', 'clientbound_close_form'].every((n) => c.cfg.keepPackets.includes(n) && c.cfg.forward.includes(n)),
      { keep: c.cfg.keepPackets, forward: c.cfg.forward })
    const slim = require('../../bedrock-tuning').slimEvent('item_registry', { itemstates: [{ name: 'minecraft:apple', runtime_id: 257, component_based: false, version: 'legacy', nbt: { type: 'compound', name: '', value: { riesig: 1 } } }] })
    t.chk('Thread reicht von der Item-Liste nur Name und Nummer weiter', JSON.stringify(slim) === JSON.stringify({ itemstates: [{ name: 'minecraft:apple', runtime_id: 257 }] }), slim)

    let r = await t.api('GET', '/api/inventory/.eins')
    t.chk('API: vor dem ersten Paket leer und "wartet"', r.status === 200 && r.data.bedrock === true && r.data.readOnly === false && r.data.noCraft === true && r.data.waitingForServer === true && r.data.slots.length === 46 && r.data.slots.every((x) => x === null) && r.data.dialog === null, r.data)

    // ---------- Inventar ----------
    c.emit('item_registry', { itemstates: REGISTRY })
    const schwert = item(318, 1, 0, {
      Damage: nbt.int(100),
      display: nbt.comp({ Name: nbt.string('§r§6Excalibur'), Lore: nbt.list(nbt.string(['§7Uralt', '§cSehr scharf'])) }),
      ench: nbt.list(nbt.comp([{ id: nbt.short(9), lvl: nbt.short(5) }, { id: nbt.short(26), lvl: nbt.short(1) }])),
    }, 11)
    const shulker = item(205, 1, 0, {
      Items: nbt.list(nbt.comp([
        { Name: nbt.string('minecraft:diamond'), Count: nbt.byte(12), Damage: nbt.short(0), Slot: nbt.byte(3) },
        { Name: nbt.string('minecraft:bed'), Count: nbt.byte(1), Damage: nbt.short(15), Slot: nbt.byte(4), tag: nbt.comp({ display: nbt.comp({ Name: nbt.string('§bMein Bett') }) }) },
      ])),
    })
    const inv = new Array(36).fill(LUFT)
    inv[0] = schwert // Schnellleiste 1
    inv[1] = item(421, 1, 14) // rotes Bett (Bedrock: bed mit Datenwert 14)
    inv[9] = shulker // erste Zeile des Inventars
    inv[20] = item(31999, 3) // unbekannte Nummer
    inv[21] = { ...item(304, 2), extra: { has_nbt: true, nbt: { version: 1, nbt: { type: 'compound', value: 'kaputt' } }, can_place_on: [], can_destroy: [] } }
    c.emit('inventory_content', { window_id: 'inventory', input: inv, container: { container_id: 'hotbar_and_inventory' }, storage_item: LUFT })
    c.emit('inventory_content', { window_id: 'armor', input: [item(347, 1, 0, { Damage: nbt.int(13) }), LUFT, LUFT, LUFT], container: { container_id: 'armor' }, storage_item: LUFT })
    c.emit('inventory_content', { window_id: 'offhand', input: [item(578)], container: { container_id: 'offhand' }, storage_item: LUFT })
    c.emit('player_hotbar', { selected_slot: 4, window_id: 'inventory', select_slot: true })

    r = await t.api('GET', '/api/inventory/.eins')
    const s = r.data.slots || []
    t.chk('API: wartet nicht mehr', r.data.waitingForServer === false)
    t.chk('API: Schnellleiste 1 -> Platz 36, Java-Name und deutsche Bezeichnung', s[36] && s[36].name === 'diamond_sword' && s[36].label === 'Diamantschwert', s[36])
    t.chk('API: eigener Name mit Farbe', s[36] && s[36].custom === 'Excalibur' && s[36].customSegs && s[36].customSegs[0].c === '#FFAA00', s[36])
    t.chk('API: Beschreibung mit Farben', s[36] && s[36].lore && s[36].lore.map((l) => l.text).join('|') === 'Uralt|Sehr scharf' && s[36].lore[1].segs[0].c === '#FF5555', s[36] && s[36].lore)
    t.chk('API: Verzauberungen auf Deutsch (Reparatur ohne Stufe)', s[36] && s[36].enchants.map((e) => e.label).join(',') === 'Schärfe V,Reparatur' && s[36].glint === true, s[36] && s[36].enchants)
    t.chk('API: Haltbarkeit aus dem Schaden', s[36] && s[36].durability && s[36].durability.left === 1461 && s[36].durability.max === 1561, s[36] && s[36].durability)
    t.chk('API: Bedrock-Bett mit Datenwert -> rotes Bett', s[37] && s[37].name === 'red_bed' && s[37].label === 'Rotes Bett', s[37])
    t.chk('API: Shulkerkiste (Bedrock "undyed") mit Inhalt', s[9] && s[9].name === 'shulker_box' && s[9].contents && s[9].contents.size === 27 && s[9].contents.items.length === 2, s[9])
    const sc = s[9] && s[9].contents ? s[9].contents.items : []
    t.chk('API: Inhalt mit Platz, Anzahl, Namen', sc[0] && sc[0].slot === 3 && sc[0].count === 12 && sc[0].label === 'Diamant' && sc[1] && sc[1].name === 'black_bed' && sc[1].custom === 'Mein Bett', sc)
    t.chk('API: Rüstung (Kopf = Platz 5) und Zweithand (45)', s[5] && s[5].name === 'diamond_helmet' && s[5].durability.left === s[5].durability.max - 13 && s[45] && s[45].label === 'Totem der Unsterblichkeit', { kopf: s[5], zweithand: s[45] })
    t.chk('API: unbekannte Itemnummer wird angezeigt, kein Absturz', s[20] && /Unbekanntes Item/.test(s[20].label) && s[20].count === 3, s[20])
    t.chk('API: kaputtes NBT -> Item ohne Zusatzinfos', s[21] && s[21].name === 'diamond' && s[21].count === 2 && !s[21].custom, s[21])
    t.chk('API: gewählter Platz der Schnellleiste', r.data.quickBar === 4)
    t.chk('API: keine Fenster, kein Item an der Maus, keine Leben/Hunger', r.data.window === null && r.data.cursor === null && r.data.health === null && r.data.food === null)

    c.emit('inventory_slot', { window_id: 'inventory', slot: 1, item: LUFT })
    c.emit('inventory_slot', { window_id: 'inventory', slot: 10, item: item(304, 5) })
    c.emit('inventory_slot', { window_id: 'ui', slot: 0, item: item(304, 64) }) // Platz 0 im Fenster "ui" = Item an der Maus
    c.emit('inventory_slot', { window_id: 'ui', slot: 5, item: item(304, 64) }) // anderer Platz dort: ignorieren
    r = await t.api('GET', '/api/inventory/.eins')
    t.chk('API: einzelne Plätze ändern sich', r.data.slots[37] === null && r.data.slots[10] && r.data.slots[10].count === 5 && r.data.slots[10].label === 'Diamant', [r.data.slots[37], r.data.slots[10]])
    t.chk('API: Item an der Maus', r.data.cursor && r.data.cursor.count === 64 && r.data.cursor.label === 'Diamant', r.data.cursor)
    c.emit('inventory_slot', { window_id: 'ui', slot: 0, item: LUFT })

    // Ohne Item-Liste vom Server: Nummern von Vanilla-Items aus den Protokolldaten (diamond_sword = 318 in 1.26.60)
    zwei.emit('inventory_content', { window_id: 'inventory', input: [item(318), LUFT], container: { container_id: 'hotbar_and_inventory' }, storage_item: LUFT })
    r = await t.api('GET', '/api/inventory/.zwei')
    t.chk('API: ohne Item-Liste trotzdem der richtige Name', r.data.slots && r.data.slots[36] && r.data.slots[36].name === 'diamond_sword' && r.data.slots[36].label === 'Diamantschwert', r.data.slots && r.data.slots[36])

    r = await t.api('POST', '/api/inventory/.eins/move', { from: 36, to: 10 })
    t.chk('API: Verschieben, bevor der Account im Spiel ist -> klare Meldung', r.status === 400 && /noch nicht im Spiel/.test(r.data.error), r)
    r = await t.api('POST', '/api/inventory/.eins/craft', { item: 1, times: 1 })
    t.chk('API: Craften bei Bedrock abgelehnt', r.status === 400 && /Bedrock/.test(r.data.error), r)
    t.chk('...und keine Klicks an den Server geschickt', !c.pakete.some((p) => /item_stack_request|inventory_transaction/.test(p[0])))
    r = await t.api('GET', '/api/inventory/java1')
    t.chk('API: Java-Inventar unverändert', r.status === 200 && !r.data.bedrock && !r.data.readOnly, r.data && Object.keys(r.data))

    // ---------- Formulare ----------
    const antworten = () => c.pakete.filter((p) => p[0] === 'modal_form_response').map((p) => p[1])
    c.emit('modal_form_request', { form_id: 41, data: JSON.stringify({ type: 'form', title: '§l§6Regeln <img src=x onerror=window.__xss=1>', content: 'Willkommen!\n§cBitte lesen.', buttons: [{ text: 'Chat' }, { text: '§aPvP', image: { type: 'path', data: 'textures/items/apple' } }, { text: 'Schließen' }] }) })
    t.chk('Log: Formular angekommen', t.logEnthaelt(/\[eins\] \[Bedrock\] Formular vom Server: „Regeln/) || t.logEnthaelt(/\[\.eins\] \[Bedrock\] Formular vom Server: „Regeln/))
    r = await t.api('GET', '/api/inventory/.eins')
    let d = r.data.dialog
    t.chk('API: Formular als Dialog (Titel mit Farbe, Text, 3 Knöpfe)', d && d.bedrock === true && d.type === 'simple' && /^Regeln/.test(d.title.text) && d.title.segs[0].c === '#FFAA00' && d.title.segs[0].b === 1 && d.body[0].line.text === 'Willkommen!\nBitte lesen.' && d.buttons.map((b) => b.label.text).join(',') === 'Chat,PvP,Schließen', d)
    r = await t.api('POST', '/api/inventory/.eins/dialog-action', { seq: d.seq + 5, button: 0 })
    t.chk('API: falsches Formular -> abgelehnt, nichts gesendet', r.status === 400 && antworten().length === 0, r)
    r = await t.api('POST', '/api/inventory/.eins/dialog-action', { seq: d.seq, button: 7 })
    t.chk('API: Knopf, den es nicht gibt -> abgelehnt', r.status === 400 && antworten().length === 0, r)
    r = await t.api('POST', '/api/inventory/.eins/dialog-action', { seq: d.seq, button: 1 })
    t.chk('API: Knopf 2 -> Antwort "1" an den Server', r.status === 200 && antworten().length === 1 && antworten()[0].form_id === 41 && antworten()[0].data === '1' && antworten()[0].has_response_data === true, { r, a: antworten() })
    r = await t.api('GET', '/api/inventory/.eins')
    t.chk('API: danach ist das Formular weg', r.data.dialog === null, r.data.dialog)

    // Eingabe-Formular (so macht Geyser Java-Dialoge mit Feldern: am Ende Auswahl der Aktion)
    const eingabe = { type: 'custom_form', title: 'Bewerbung', content: [
      { type: 'label', text: '§eBitte ausfüllen' }, { type: 'input', text: 'Name', placeholder: 'dein Name', default: '' },
      { type: 'toggle', text: 'Regeln gelesen', default: true }, { type: 'dropdown', text: 'Aktion auswählen', options: ['Senden', 'Zurück'], default: 0 },
      { type: 'slider', text: 'Alter', min: 10, max: 30, step: 0.5, default: 14 }, { type: 'step_slider', text: 'Erfahrung', steps: ['wenig', 'mittel', 'viel'], default: 1 },
      { type: 'zukunft', text: 'Neues Element' },
    ] }
    c.emit('modal_form_request', { form_id: 42, data: JSON.stringify(eingabe) })
    d = (await t.api('GET', '/api/inventory/.eins')).data.dialog
    t.chk('API: Eingabe-Formular: Felder in der Reihenfolge des Servers', d && d.type === 'custom' && d.inputs.map((i) => i.kind).join(',') === 'label,text,boolean,option,range,option,unsupported' && d.inputs[1].key === 'f1' && d.inputs[1].placeholder === 'dein Name' && d.inputs[3].options.length === 2 && d.inputs[4].lo === 10 && d.inputs[4].step === 0.5, d && d.inputs)
    t.chk('API: unbekanntes Element wird als Hinweis gemeldet, ein Knopf "Absenden"', d && d.unsupported.length === 1 && /zukunft/.test(d.unsupported[0]) && d.buttons.length === 1 && d.buttons[0].label.text === 'Absenden', d)
    r = await t.api('POST', '/api/inventory/.eins/dialog-action', { seq: d.seq, button: 0, values: { f1: 'Ni§cls' } })
    t.chk('API: Farbcode im Text abgelehnt', r.status === 400 && /nicht erlaubt/.test(r.data.error) && antworten().length === 1, r)
    r = await t.api('POST', '/api/inventory/.eins/dialog-action', { seq: d.seq, button: 0, values: { f3: 5 } })
    t.chk('API: Auswahl außerhalb abgelehnt', r.status === 400 && antworten().length === 1, r)
    r = await t.api('POST', '/api/inventory/.eins/dialog-action', { seq: d.seq, button: 0, values: { f1: 'Nils', f2: false, f3: 1, f4: 99, f5: 2 } })
    const a2 = antworten()[1]
    t.chk('API: Antwort wie im Spiel (Text null, Regler begrenzt)', r.status === 200 && a2 && a2.form_id === 42 && a2.data === JSON.stringify([null, 'Nils', false, 1, 30, 2, null]), a2)

    // Ja/Nein-Fenster schließen (wie das X im Spiel)
    c.emit('modal_form_request', { form_id: 43, data: JSON.stringify({ type: 'modal', title: 'Sicher?', content: 'Wirklich kaufen?', button1: 'Ja', button2: 'Nein' }) })
    d = (await t.api('GET', '/api/inventory/.eins')).data.dialog
    t.chk('API: Ja/Nein-Fenster mit zwei Knöpfen nebeneinander', d && d.type === 'modal' && d.buttons.length === 2 && d.columns === 2, d)
    r = await t.api('POST', '/api/inventory/.eins/dialog-close', { seq: d.seq })
    const a3 = antworten()[2]
    t.chk('API: Schließen schickt "geschlossen" an den Server', r.status === 200 && r.data.wasOpen && a3 && a3.form_id === 43 && a3.has_response_data === false && a3.cancel_reason === 'closed', { r: r.data, a3 })

    // Ein neues Formular ersetzt das alte, der Server kann alle schließen, kaputtes JSON wird ignoriert
    c.emit('modal_form_request', { form_id: 44, data: JSON.stringify({ type: 'modal', title: 'A', content: '', button1: 'Ja', button2: 'Nein' }) })
    const seqA = (await t.api('GET', '/api/inventory/.eins')).data.dialog.seq
    c.emit('modal_form_request', { form_id: 45, data: JSON.stringify({ type: 'modal', title: 'B', content: '', button1: 'Ja', button2: 'Nein' }) })
    d = (await t.api('GET', '/api/inventory/.eins')).data.dialog
    t.chk('API: neues Formular ersetzt das alte', d && d.title.text === 'B' && d.seq !== seqA)
    r = await t.api('POST', '/api/inventory/.eins/dialog-action', { seq: seqA, button: 0 })
    t.chk('API: Knopf im ersetzten Formular abgelehnt', r.status === 400 && antworten().length === 3, r)
    c.emit('clientbound_close_form', {})
    t.chk('API: Server schließt alle Formulare', (await t.api('GET', '/api/inventory/.eins')).data.dialog === null)
    c.emit('modal_form_request', { form_id: 46, data: '{"type":"form", kaputt' })
    c.emit('modal_form_request', { form_id: 47, data: JSON.stringify({ type: 'webseite', title: 'x' }) })
    t.chk('Kaputtes Formular: Hinweis im Log, nichts angezeigt', t.logEnthaelt(/Formular vom Server nicht lesbar/) && (await t.api('GET', '/api/inventory/.eins')).data.dialog === null)

    const audit = (await t.api('GET', '/api/audit')).data.entries || []
    t.chk('Protokoll: Formular-Knöpfe und Schließen', audit.some((e) => e.action === 'Formular-Knopf' && e.target === '.eins' && /PvP/.test(e.detail || '')) && audit.some((e) => e.action === 'Formular-Knopf' && /Bewerbung/.test(e.detail || '')) && audit.some((e) => e.action === 'Formular geschlossen' && /Sicher/.test(e.detail || '')), audit.slice(0, 6))

    // Rechte: User ohne diesen Account
    r = await t.api('POST', '/api/users', { username: 'paul', password: 'geheim123', role: 'user', allowedAccounts: ['java1'] })
    t.chk('User anlegen', r.status === 200, r)
    c.emit('modal_form_request', { form_id: 48, data: JSON.stringify({ type: 'modal', title: 'Geheim', content: '', button1: 'Ja', button2: 'Nein' }) })
    const seqG = (await t.api('GET', '/api/inventory/.eins')).data.dialog.seq
    t.chk('User: fremdes Bedrock-Inventar verboten', (await t.api('GET', '/api/inventory/.eins', undefined, 'paul')).status === 403)
    t.chk('User: fremdes Formular beantworten verboten', (await t.api('POST', '/api/inventory/.eins/dialog-action', { seq: seqG, button: 0 }, 'paul')).status === 403 && antworten().length === 3)
    t.chk('User: fremdes Formular schließen verboten', (await t.api('POST', '/api/inventory/.eins/dialog-close', { seq: seqG }, 'paul')).status === 403 && antworten().length === 3)
    t.chk('User: eigener Java-Account geht', (await t.api('GET', '/api/inventory/java1', undefined, 'paul')).status === 200)
    await t.api('POST', '/api/inventory/.eins/dialog-close', { seq: seqG })

    // Offline: Fehlermeldung statt alter Daten
    await t.api('POST', '/api/stop/.zwei')
    await t.warteBis(async () => (await t.status('.zwei')) === 'gestoppt', 10000)
    r = await t.api('GET', '/api/inventory/.zwei')
    t.chk('API: gestoppter Bedrock-Account -> "nicht online"', r.status === 400 && /nicht online/.test(r.data.error), r)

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
      const ctx = await browser.newContext({ viewport: { width: breite, height: 1300 }, deviceScaleFactor: 1, hasTouch: touch, isMobile: touch })
      await ctx.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctx.newPage()
      const fehler = []
      p.on('pageerror', (err) => fehler.push(err.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/`)
      const tippe = async (sel) => { await p.waitForTimeout(250); return touch ? p.tap(sel, { force: true }) : p.click(sel, { force: true }) }
      // Im Zeitraffer vergeht für die Abfrage alle 1,5 s zu wenig echte Zeit - gezielt neu laden
      const neu = () => p.evaluate(() => loadInventory(true))
      await p.waitForFunction(() => document.querySelectorAll('#invAccountSelect option').length >= 3, null, { timeout: 10000 * zr })
      const opts = await p.$$eval('#invAccountSelect option', (els) => els.map((e) => `${e.value}=${e.textContent}`))
      const ctrl = await p.$$eval('#controlAccountSelect option', (els) => els.map((e) => `${e.value}=${e.textContent}`))
      t.chk(`Browser ${ww}: Inventar- und Bewegungs-Auswahl mit Bedrock`, opts.includes('.eins=.eins (Bedrock)') && opts.includes('java1=java1') && ctrl.includes('.eins=.eins (Bedrock)') && ctrl.includes('java1=java1'), { opts, ctrl })
      await p.selectOption('#invAccountSelect', '.eins')
      await neu()
      const da = await p.waitForFunction(() => document.getElementById('invBody').classList.contains('nocraft') && !document.getElementById('invBody').classList.contains('readonly') && !document.getElementById('invBody').hidden && !!document.querySelector('#invBody .slot[data-slot="36"] img'), null, { timeout: 10000 * zr }).then(() => true, () => false)
      t.chk(`Browser ${ww}: Bedrock-Inventar mit Bild, bedienbar`, da)
      t.chk(`Browser ${ww}: Bewegung folgt (nur Position, keine Steuerknöpfe)`, (await p.$eval('#controlAccountSelect', (el) => el.value)) === '.eins' && await p.evaluate(() => getComputedStyle(document.querySelector('#controlCard .control-grid')).display === 'none' && !document.getElementById('ctrlBedrockNote').hidden))
      t.chk(`Browser ${ww}: Hinweis "nur Craften nicht", kein Crafting`, /nur Craften/.test(await p.textContent('#invRoNote')) && await p.$eval('.inv-craft', (el) => getComputedStyle(el).display === 'none') && await p.$eval('.inv-craftgrid', (el) => getComputedStyle(el).display === 'none'))
      t.chk(`Browser ${ww}: Items lassen sich ziehen`, await p.$eval('#invBody .slot[data-slot="36"]', (el) => el.getAttribute('draggable') === 'true'))
      t.chk(`Browser ${ww}: Schnellleiste 5 als gehalten markiert`, await p.$eval('#invBody .slot[data-slot="40"]', (el) => el.classList.contains('held')))
      await tippe('#invBody .slot[data-slot="36"]')
      await p.waitForFunction(() => /Excalibur/.test(document.getElementById('invDetail').textContent), null, { timeout: 5000 * zr }).catch(() => {})
      const det = await p.textContent('#invDetail')
      const knoepfe = await p.$$eval('#invDetail button', (els) => els.map((e) => e.textContent.trim()))
      t.chk(`Browser ${ww}: Details mit Name, Verzauberung, Beschreibung`, /Excalibur/.test(det) && /Diamantschwert/.test(det) && /Schärfe V/.test(det) && /Sehr scharf/.test(det) && /Haltbarkeit 1461 \/ 1561/.test(det), det)
      t.chk(`Browser ${ww}: Knöpfe wie bei Java`, knoepfe.join() === 'In die Hand,1 droppen,Abwählen', knoepfe)
      t.chk(`Browser ${ww}: Antippen verschiebt nichts`, !c.pakete.some((x) => /item_stack_request|inventory_transaction/.test(x[0])))
      await tippe('#invBody .slot[data-slot="36"]') // abwählen (sonst wäre der nächste Klick "verschieben")
      await tippe('#invBody .slot[data-slot="9"]')
      await p.waitForFunction(() => /Shulkerkiste/.test(document.getElementById('invDetail').textContent), null, { timeout: 5000 * zr }).catch(() => {})
      t.chk(`Browser ${ww}: Shulker-Inhalt im Detail`, (await p.$$('#invDetail .peek-grid .slot.mini')).length === 27 && /12× Diamant/.test(await p.textContent('#invDetail')))
      if (shot) { await p.$eval('#invCard', (el) => el.scrollIntoView()); await p.screenshot({ path: `${shot}/bedrock-inventar-${breite}.png`, fullPage: false }) }

      // Formular
      const vorher = antworten().length
      c.emit('modal_form_request', { form_id: 60 + breite, data: JSON.stringify({ type: 'form', title: '§6Regeln <img src=x onerror=window.__xss=1>', content: 'Willkommen!\n§cBitte lesen.', buttons: [{ text: 'Chat' }, { text: '§aPvP' }] }) })
      await neu()
      const fd = await p.waitForFunction(() => !document.getElementById('invDialog').hidden && document.getElementById('invNormal').hidden, null, { timeout: 8000 * zr }).then(() => true, () => false)
      t.chk(`Browser ${ww}: Formular statt Inventar`, fd)
      t.chk(`Browser ${ww}: Titel in Farbe, Text mit Zeilenumbruch`, await p.$eval('#dlgTitle', (el) => /^Regeln/.test(el.textContent) && !!el.querySelector('span[style*="color"]')) && /Willkommen!\s*Bitte lesen\./.test(await p.textContent('#dlgBody')))
      t.chk(`Browser ${ww}: kein eingeschleustes HTML`, await p.evaluate(() => !window.__xss && !document.querySelector('#invDialog img[src="x"]')))
      t.chk(`Browser ${ww}: "Schließen" statt "Ausblenden", Hinweis Bedrock`, /Schließen/.test(await p.textContent('#dlgHideBtn')) && /Bedrock/.test(await p.textContent('#dlgHint')))
      if (shot) await p.screenshot({ path: `${shot}/bedrock-formular-${breite}.png`, fullPage: false })
      await tippe('#dlgButtons button[data-i="1"]')
      const ok = await t.warteBis(() => antworten().length === vorher + 1, 8000)
      t.chk(`Browser ${ww}: Knopf schickt die Antwort`, ok && antworten()[vorher].form_id === 60 + breite && antworten()[vorher].data === '1', antworten().slice(vorher))
      await neu()
      t.chk(`Browser ${ww}: danach wieder das Inventar`, await p.waitForFunction(() => document.getElementById('invDialog').hidden && !document.getElementById('invNormal').hidden, null, { timeout: 8000 * zr }).then(() => true, () => false))

      // Eingabe-Formular ausfüllen
      c.emit('modal_form_request', { form_id: 70 + breite, data: JSON.stringify(eingabe) })
      await neu()
      await p.waitForSelector('#dlgInputs input[data-key=f1]', { timeout: 8000 * zr })
      t.chk(`Browser ${ww}: Text zwischen den Feldern und Platzhalter`, /Bitte ausfüllen/.test(await p.textContent('#dlgInputs')) && (await p.getAttribute('#dlgInputs input[data-key=f1]', 'placeholder')) === 'dein Name')
      await p.fill('#dlgInputs input[data-key=f1]', touch ? 'Handy' : 'Maus')
      await p.uncheck('#dlgInputs input[data-key=f2]')
      await p.selectOption('#dlgInputs select[data-key=f3]', '1')
      await p.selectOption('#dlgInputs select[data-key=f5]', '2')
      await p.$eval('#dlgInputs input[data-key=f4]', (el) => { el.value = '21.5'; el.dispatchEvent(new Event('input', { bubbles: true })) })
      if (shot) await p.screenshot({ path: `${shot}/bedrock-eingabe-${breite}.png`, fullPage: false })
      t.chk(`Browser ${ww}: kein seitliches Scrollen`, (await p.evaluate(() => document.documentElement.scrollWidth)) <= breite)
      await tippe('#dlgButtons button[data-i="0"]')
      const ok2 = await t.warteBis(() => antworten().length === vorher + 2, 8000)
      t.chk(`Browser ${ww}: Eingaben kommen wie im Spiel an`, ok2 && antworten()[vorher + 1].data === JSON.stringify([null, touch ? 'Handy' : 'Maus', false, 1, 21.5, 2, null]), antworten().slice(vorher + 1))

      // Schließen per Knopf oben
      c.emit('modal_form_request', { form_id: 80 + breite, data: JSON.stringify({ type: 'modal', title: 'Sicher?', content: 'Wirklich?', button1: 'Ja', button2: 'Nein' }) })
      await neu()
      await p.waitForFunction(() => document.getElementById('dlgTitle').textContent === 'Sicher?', null, { timeout: 8000 * zr }).catch(() => {})
      await tippe('#dlgHideBtn')
      const ok3 = await t.warteBis(() => antworten().length === vorher + 3, 8000)
      t.chk(`Browser ${ww}: Schließen schickt "geschlossen"`, ok3 && antworten()[vorher + 2].form_id === 80 + breite && antworten()[vorher + 2].cancel_reason === 'closed', antworten().slice(vorher + 2))

      // Zurück zum Java-Account: normales Inventar
      await p.selectOption('#invAccountSelect', 'java1')
      await neu()
      t.chk(`Browser ${ww}: Java-Account wieder mit Bewegung und Crafting`, await p.waitForFunction(() => !document.getElementById('invBody').classList.contains('readonly') && document.getElementById('invRoNote').hidden, null, { timeout: 8000 * zr }).then(() => true, () => false) && (await p.$eval('#controlAccountSelect', (el) => el.value)) === 'java1')
      t.chk(`Browser ${ww}: keine Fehler auf der Seite`, fehler.length === 0, fehler)
      await ctx.close()
    }
    await browser.close()
  },
}
