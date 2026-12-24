// Dialoge vom Server (Java ab 1.21.6, Paket show_dialog): im Inventar-Widget anzeigen (Titel, Text,
// Item, Eingaben, Knöpfe), Knöpfe ausführen wie im Spiel (Befehl, Vorlage mit Eingaben, Antwort an
// den Server, anderer Dialog, Link nur melden), Eingaben prüfen, Registry-Verweise, Warten auf den
// Server, Ausblenden; Rechte und Protokoll; im Browser mit Maus und am Handy
const nbt = require('prismarine-nbt')
const T = nbt.string

const knopf = (label, action, extra = {}) => nbt.comp({ label: typeof label === 'string' ? T(label) : label, ...(action ? { action: nbt.comp(action) } : {}), ...extra })
const shop = () => nbt.comp({
  type: T('minecraft:multi_action'),
  title: nbt.comp({ text: T('Shop'), color: T('gold'), bold: nbt.byte(1) }),
  body: nbt.list(nbt.comp([
    { type: T('minecraft:plain_message'), contents: nbt.comp({ text: T('Willkommen im '), extra: nbt.list(nbt.comp([{ text: T('Shop'), color: T('green') }])) }) },
    { type: T('minecraft:item'), item: nbt.comp({ id: T('minecraft:diamond'), count: nbt.int(3) }), description: nbt.comp({ contents: T('Kostet 100 Coins') }) },
  ])),
  inputs: nbt.list(nbt.comp([
    { type: T('minecraft:text'), key: T('name'), label: T('Name'), max_length: nbt.int(12) },
    { type: T('minecraft:boolean'), key: T('agb'), label: T('AGB gelesen'), on_true: T('ja'), on_false: T('nein') },
    { type: T('minecraft:single_option'), key: T('farbe'), label: T('Farbe'), options: nbt.list(nbt.comp([{ id: T('rot'), display: T('Rot') }, { id: T('blau'), display: T('Blau'), initial: nbt.byte(1) }])) },
    { type: T('minecraft:number_range'), key: T('menge'), label: T('Menge'), start: nbt.float(1), end: nbt.float(64), step: nbt.float(1), initial: nbt.float(8) },
  ])),
  actions: nbt.list(nbt.comp([
    { label: T('Kaufen'), tooltip: T('Kauft sofort'), action: nbt.comp({ type: T('minecraft:dynamic/run_command'), template: T('shop kaufen $(farbe) $(menge) $(agb) $(name)') }) },
    { label: T('Formular'), action: nbt.comp({ type: T('minecraft:dynamic/custom'), id: T('shop:formular'), additions: nbt.comp({ quelle: T('menue') }) }) },
    { label: T('Spawn'), action: nbt.comp({ type: T('minecraft:run_command'), command: T('/spawn') }) },
    { label: T('Webseite'), action: nbt.comp({ type: T('minecraft:open_url'), url: T('https://example.org/shop') }) },
    { label: T('Code'), action: nbt.comp({ type: T('minecraft:copy_to_clipboard'), value: T('GUTSCHEIN42') }) },
    { label: T('Warp'), action: nbt.comp({ type: T('minecraft:suggest_command'), command: T('/warp ') }) },
    { label: T('Mehr'), action: nbt.comp({ type: T('minecraft:show_dialog'), dialog: nbt.comp({ type: T('minecraft:notice'), title: T('Mehr Infos'), body: nbt.comp({ type: T('minecraft:plain_message'), contents: T('Seite 2') }) }) }) },
    { label: T('Zaubern'), action: nbt.comp({ type: T('minecraft:zaubern') }) },
  ])),
  exit_action: knopf('Zurück', { type: T('minecraft:run_command'), command: T('menu') }),
  columns: nbt.int(2),
  after_action: T('none'),
})

module.exports = {
  name: 'Dialoge vom Server',
  accounts: [{ username: 'alpha', everJoined: true }, { username: 'bravo', everJoined: true }],
  dateien: { 'item-icons/de_de.json': JSON.stringify({ 'item.minecraft.diamond': 'Diamant' }) },
  async run (t) {
    t.chk('Alle online', await t.alleEinloggenBis(async () => (await t.liste()).every((a) => a.status === 'online'), 120000))
    const b = t.java('alpha')
    const inv = async (als) => (await t.api('GET', '/api/inventory/alpha', undefined, als))
    const aktion = (body, als) => t.api('POST', '/api/inventory/alpha/dialog-action', body, als)
    const befehle = () => b.gesendet.filter((x) => x.startsWith('/'))
    const antworten = () => b.geschrieben.filter((x) => x[0] === 'custom_click_action')

    let r = await inv()
    t.chk('Ohne Dialog: dialog = null', r.status === 200 && r.data.dialog === null, r.data.dialog)
    r = await aktion({ seq: 1, button: 0 })
    t.chk('Knopf ohne Dialog: verständlicher Fehler', r.status === 400 && /kein Dialog/.test(r.data.error), r.data)

    // ---------- Dialog mit allem ----------
    b.dialogZeigen(shop())
    let d = (await inv()).data.dialog
    t.chk('Dialog: Art, Titel in Farbe', d && d.type === 'multi_action' && d.title.text === 'Shop' && d.title.segs && d.title.segs[0].c === '#FFAA00' && !!d.title.segs[0].b, d && d.title)
    t.chk('Dialog: Text und Item', d.body.length === 2 && d.body[0].line.text === 'Willkommen im Shop' && d.body[1].item.name === 'diamond' && d.body[1].item.label === 'Diamant' && d.body[1].item.count === 3 && d.body[1].description.text === 'Kostet 100 Coins', d.body)
    t.chk('Dialog: vier Eingaben mit Startwerten', d.inputs.map((i) => `${i.kind}:${i.key}`).join() === 'text:name,boolean:agb,option:farbe,range:menge' && d.inputs[0].maxLength === 12 && d.inputs[2].initial === 'blau' && d.inputs[3].initial === 8, d.inputs)
    t.chk('Dialog: Knöpfe mit Art (Befehl sichtbar), Zurück unten', d.buttons.length === 9 && d.buttons[2].what === 'command' && d.buttons[2].detail === '/spawn' && d.buttons[0].tooltip.text === 'Kauft sofort' && d.buttons[8].exit && d.columns === 2, d.buttons.map((x) => [x.label.text, x.what, x.detail]))
    t.chk('Dialog: unbekannte Aktion markiert', d.buttons[7].what === 'unsupported' && d.unsupported.some((x) => /zaubern/.test(x)), d.unsupported)
    t.chk('Log: Dialog angekommen', t.logEnthaelt(/\[alpha\] \[Dialog\] Dialog vom Server: "Shop" \(multi_action, 9 Knoepfe, 4 Eingaben, nicht unterstuetzt: Knopf-Aktion zaubern\)/))

    // Vorlage mit Eingaben -> Befehl
    r = await aktion({ seq: d.seq, button: 0, values: { name: 'Nils', agb: true, farbe: 'rot', menge: 16 } })
    t.chk('Kaufen: Befehl mit den Eingaben', r.status === 200 && r.data.did === 'command' && befehle().pop() === '/shop kaufen rot 16 ja Nils', [r.data, b.gesendet])
    t.chk('after_action none: Dialog bleibt offen', (await inv()).data.dialog.seq === d.seq)
    // Prüfungen der Eingaben
    const vorher = befehle().length
    for (const [body, name, re] of [
      [{ seq: d.seq, button: 0, values: { name: 'x'.repeat(13) } }, 'zu langer Text', /zu lang/],
      [{ seq: d.seq, button: 0, values: { name: 'a\nb' } }, 'Zeilenumbruch', /eine Zeile/],
      [{ seq: d.seq, button: 0, values: { name: 'a§cb' } }, 'Farbcode', /nicht erlaubt/],
      [{ seq: d.seq, button: 0, values: { farbe: 'grün' } }, 'unbekannte Auswahl', /diese Auswahl nicht/],
      [{ seq: d.seq, button: 0, values: { menge: 65 } }, 'außerhalb des Bereichs', /außerhalb/],
      [{ seq: d.seq, button: 0, values: { agb: 'ja' } }, 'Schalter als Text', /an oder aus/],
      [{ seq: d.seq, button: 0, values: ['x'] }, 'Eingaben als Liste', /Ungültige Eingabe/],
      [{ seq: d.seq, button: 0, values: { 'na me': 'x' } }, 'Feldname mit Leerzeichen', /Ungültige Eingabe/],
      [{ seq: d.seq, button: 'x' }, 'Knopf kein Zahl', /Ungültige Eingabe/],
      [{ seq: d.seq, button: 42 }, 'Knopf gibt es nicht', /gibt es nicht/],
      [{ seq: d.seq + 1, button: 0 }, 'anderer Dialog', /geändert/],
      [{ seq: d.seq, button: 7 }, 'unbekannte Aktion', /kann das Dashboard nicht/],
    ]) {
      r = await aktion(body)
      t.chk(`Abgelehnt: ${name}`, r.status === 400 && re.test(r.data.error || ''), r.data)
    }
    t.chk('Abgelehntes kommt nicht im Spiel an', befehle().length === vorher && antworten().length === 0, befehle())

    // Antwort an den Server mit den Eingaben
    r = await aktion({ seq: d.seq, button: 1, values: { name: 'Toni', agb: false, farbe: 'blau', menge: 3 } })
    const ant = antworten().pop()
    t.chk('Formular: Antwort an den Server', r.status === 200 && ant && ant[1].id === 'shop:formular', ant)
    // Ein echter Server liest das Paket als Identifier + Länge + Tag - so wie minecraft-data es
    // beschreibt (Ja/Nein-Byte + Tag), warf er den Account raus ("Failed to decode packet")
    t.chk('Formular: Paket so, wie der Server es lesen kann', ant && ant[2] === 'roh' && !b.geschrieben.some((x) => x[0] === 'roh'), b.geschrieben.filter((x) => x[0] === 'roh'))
    t.chk('Formular: Inhalt wie im Spiel (Text, Byte, Text, Kommazahl, Zusatz)', ant && JSON.stringify(nbt.simplify(ant[1].nbt)) === JSON.stringify({ quelle: 'menue', name: 'Toni', agb: 0, farbe: 'blau', menge: 3 }) && ant[1].nbt.value.menge.type === 'float' && ant[1].nbt.value.agb.type === 'byte', ant && ant[1])
    r = await aktion({ seq: d.seq, button: 1, values: { name: 'Toni \u{1F5E1}', agb: false, farbe: 'blau', menge: 3 } })
    const emo = antworten().pop()
    t.chk('Formular: Emoji in der Eingabe in Javas Schreibweise', r.status === 200 && emo && emo[2] === 'roh' && emo[1].nbt.value.name.value === 'Toni \u{1F5E1}' && !b.geschrieben.some((x) => x[0] === 'roh'), b.geschrieben.filter((x) => x[0] === 'roh'))
    r = await aktion({ seq: d.seq, button: 2 })
    t.chk('Spawn: Befehl (Schrägstrich nur einmal)', r.status === 200 && befehle().pop() === '/spawn')
    const n = befehle().length + antworten().length
    r = await aktion({ seq: d.seq, button: 3 })
    t.chk('Link: nur gemeldet, nichts gesendet', r.status === 200 && r.data.did === 'url' && r.data.url === 'https://example.org/shop' && befehle().length + antworten().length === n, r.data)
    r = await aktion({ seq: d.seq, button: 4 })
    t.chk('Kopieren: Text fürs Dashboard', r.data.did === 'copy' && r.data.copy === 'GUTSCHEIN42')
    r = await aktion({ seq: d.seq, button: 5 })
    t.chk('Vorschlag: Befehl fürs Dashboard', r.data.did === 'suggest' && r.data.suggest === '/warp ' && befehle().length + antworten().length === n)
    // Anderer Dialog
    r = await aktion({ seq: d.seq, button: 6 })
    const d2 = (await inv()).data.dialog
    t.chk('Mehr: anderer Dialog geht auf', r.status === 200 && d2.seq > d.seq && d2.type === 'notice' && d2.title.text === 'Mehr Infos' && d2.body[0].line.text === 'Seite 2' && d2.buttons.length === 1 && d2.buttons[0].label.text === 'OK', d2)
    r = await aktion({ seq: d2.seq, button: 0 })
    t.chk('OK schließt (Standard)', r.status === 200 && (await inv()).data.dialog === null)

    // ---------- Registry, Warten auf den Server, vom Server geschlossen ----------
    b.dialogRegistry([
      { key: 'minecraft:server_links' },
      { key: 'clash:regeln', value: nbt.comp({ type: T('minecraft:confirmation'), title: T('Regeln akzeptieren?'), after_action: T('wait_for_response'), yes: knopf('Ja', { type: T('minecraft:custom'), id: T('clash:regeln_ja') }), no: knopf('Nein', { type: T('minecraft:run_command'), command: T('regeln nein') }) }) },
    ])
    b.dialogZeigen(1)
    d = (await inv()).data.dialog
    t.chk('Registry: Dialog per Nummer', d && d.type === 'confirmation' && d.title.text === 'Regeln akzeptieren?' && d.buttons.map((x) => x.label.text).join() === 'Ja,Nein' && d.columns === 2, d)
    r = await aktion({ seq: d.seq, button: 0 })
    d = (await inv()).data.dialog
    const ohne = antworten()[antworten().length - 1]
    t.chk('Warten auf den Server', r.status === 200 && d && d.waiting === true && ohne[1].id === 'clash:regeln_ja')
    t.chk('Knopf ohne Nutzdaten: leerer Tag mit Länge (wie im Spiel)', ohne[2] === 'roh' && ohne[1].nbt === undefined, ohne)
    b.dialogWeg()
    t.chk('Server schließt den Dialog', (await inv()).data.dialog === null)
    b.dialogZeigen(0)
    d = (await inv()).data.dialog
    t.chk('Verweis ohne Inhalt: Hinweis statt Fehler', d && d.buttons.length === 0 && /server_links/.test(d.unsupported[0]), d)
    r = await t.api('POST', '/api/inventory/alpha/dialog-close', { seq: d.seq })
    t.chk('Ausblenden', r.status === 200 && r.data.wasOpen === true && (await inv()).data.dialog === null)
    r = await t.api('POST', '/api/inventory/alpha/dialog-close', { seq: 'x' })
    t.chk('Ausblenden: Unsinn abgelehnt', r.status === 400)

    // ---------- Rechte und Protokoll ----------
    await t.api('POST', '/api/users', { username: 'paul', password: 'geheim123', role: 'user', allowedAccounts: ['bravo'] })
    b.dialogZeigen(shop())
    d = (await inv()).data.dialog
    t.chk('User: fremden Dialog ansehen verboten', (await inv('paul')).status === 403)
    t.chk('User: im fremden Dialog klicken verboten', (await aktion({ seq: d.seq, button: 2 }, 'paul')).status === 403)
    t.chk('User: fremden Dialog ausblenden verboten', (await t.api('POST', '/api/inventory/alpha/dialog-close', { seq: d.seq }, 'paul')).status === 403 && (await inv()).data.dialog)
    const br = t.java('bravo')
    br.dialogZeigen(nbt.comp({ type: T('minecraft:notice'), title: T('Hallo'), action: knopf('Weiter', { type: T('minecraft:run_command'), command: T('weiter') }) }))
    const db = (await t.api('GET', '/api/inventory/bravo', undefined, 'paul')).data.dialog
    r = await t.api('POST', '/api/inventory/bravo/dialog-action', { seq: db.seq, button: 0 }, 'paul')
    t.chk('User: im eigenen Dialog klicken erlaubt', r.status === 200 && br.gesendet.includes('/weiter'), r.data)
    const e = (await t.api('GET', '/api/audit')).data.entries
    t.chk('Protokoll: Knopf mit Befehl', e.some((x) => x.action === 'Dialog-Knopf' && x.target === 'alpha' && /„Kaufen“ in „Shop“ → Befehl \/shop kaufen rot 16 ja Nils/.test(x.detail)), e.slice(0, 8).map((x) => [x.action, x.detail]))
    t.chk('Protokoll: Antwort an den Server', e.some((x) => x.action === 'Dialog-Knopf' && /„Formular“.*Antwort an den Server \(shop:formular\)/.test(x.detail)))
    t.chk('Protokoll: Link', e.some((x) => x.action === 'Dialog-Knopf' && /Link https:\/\/example\.org\/shop/.test(x.detail)))
    t.chk('Protokoll: Ausblenden', e.some((x) => x.action === 'Dialog ausgeblendet' && x.target === 'alpha'))
    t.chk('Protokoll: wer geklickt hat', e.some((x) => x.action === 'Dialog-Knopf' && x.target === 'bravo' && x.who === 'paul'))
    t.chk('Offline: verständlicher Fehler', await (async () => { await t.api('POST', '/api/stop/bravo'); const x = await t.api('POST', '/api/inventory/bravo/dialog-action', { seq: 1, button: 0 }); return x.status === 400 && /nicht online/.test(x.data.error) })())

    // ---------- Im Browser ----------
    let chromium
    try { ({ chromium } = require('playwright')) } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
    const browser = await chromium.launch()
    const shot = process.env.TEST_SCREENSHOTS
    const zr = Math.max(1, Number(process.env.TEST_ZEITRAFFER || 40))
    for (const [breite, touch] of [[1280, false], [390, true]]) {
      const res = await fetch(`http://127.0.0.1:${process.env.PORT}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
      const ctx = await browser.newContext({ viewport: { width: breite, height: 1300 }, deviceScaleFactor: 1, hasTouch: touch, isMobile: touch })
      await ctx.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctx.newPage()
      const fehler = []
      p.on('pageerror', (err) => fehler.push(err.message))
      const popups = []
      ctx.on('page', (x) => popups.push(x.url()))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      b.dialogZeigen(shop())
      await p.goto(`http://127.0.0.1:${process.env.PORT}/`)
      const ww = `(${breite}px)`
      // force: der weichgezeichnete Hintergrund der Rückfrage und das weiche Scrollen zur Chat-Zeile
      // lassen Playwright bei voller Last manchmal ewig auf "stabil" warten
      const tippe = async (sel) => { await p.waitForTimeout(250); return touch ? p.tap(sel, { force: true }) : p.click(sel, { force: true }) }
      const da = await p.waitForFunction(() => !document.getElementById('invDialog').hidden && document.getElementById('invNormal').hidden && document.getElementById('invWindow').hidden, null, { timeout: 8000 * zr }).then(() => true, () => false)
      t.chk(`Browser ${ww}: Dialog statt Inventar`, da)
      t.chk(`Browser ${ww}: Titel in Farbe`, await p.$eval('#dlgTitle', (el) => el.textContent === 'Shop' && !!el.querySelector('span[style*="color"]')))
      t.chk(`Browser ${ww}: Text und Item`, /Willkommen im Shop/.test(await p.textContent('#dlgBody')) && /3× Diamant/.test(await p.textContent('#dlgBody')) && (await p.$$('#dlgBody .slot')).length === 1)
      t.chk(`Browser ${ww}: Eingaben`, (await p.$$('#dlgInputs input[type=text][data-key=name]')).length === 1 && (await p.$$('#dlgInputs input[type=checkbox]')).length === 1 && (await p.$eval('#dlgInputs select', (el) => el.value)) === 'blau' && (await p.$eval('#dlgInputs input[type=range]', (el) => el.value)) === '8')
      const knoepfe = await p.$$eval('#dlgButtons button', (els) => els.map((x) => x.querySelector('span').textContent))
      t.chk(`Browser ${ww}: Knöpfe, Zurück unten`, knoepfe.join() === 'Kaufen,Formular,Spawn,Webseite,Code,Warp,Mehr,Zaubern' && (await p.textContent('#dlgExit')).includes('Zurück'), knoepfe)
      t.chk(`Browser ${ww}: Befehl am Knopf sichtbar, unbekannte Aktion gesperrt`, /\/spawn/.test(await p.textContent('#dlgButtons button[data-i="2"]')) && await p.$eval('#dlgButtons button[data-i="7"]', (el) => el.disabled))
      t.chk(`Browser ${ww}: kein seitliches Scrollen`, (await p.evaluate(() => document.documentElement.scrollWidth)) <= breite)
      if (shot) await p.locator('#invCard').screenshot({ path: `${shot}/dialog-${touch ? 'handy' : 'breit'}.png` })

      // Eingaben bleiben stehen, auch wenn sich das Inventar ändert (Abruf jede Sekunde)
      await p.fill('#dlgInputs input[data-key=name]', touch ? 'Handy' : 'Maus')
      await p.check('#dlgInputs input[type=checkbox]')
      await p.selectOption('#dlgInputs select', 'rot')
      await p.$eval('#dlgInputs input[type=range]', (el) => { el.value = '12'; el.dispatchEvent(new Event('input', { bubbles: true })) })
      t.chk(`Browser ${ww}: Schieberegler zeigt den Wert`, (await p.textContent('#dlgInputs .dlg-range-val')) === '12')
      b.inventory.setzen(10, 'diamond', 5)
      await p.waitForTimeout(2600)
      t.chk(`Browser ${ww}: Eingaben bleiben beim Abruf stehen`, (await p.inputValue('#dlgInputs input[data-key=name]')) === (touch ? 'Handy' : 'Maus') && await p.isChecked('#dlgInputs input[type=checkbox]'))
      const vorB = befehle().length
      await tippe('#dlgButtons button[data-i="0"]')
      let gesendet = false
      for (let i = 0; i < 50 && !gesendet; i++) { gesendet = befehle().length > vorB; if (!gesendet) await p.waitForTimeout(100) }
      t.chk(`Browser ${ww}: Kaufen schickt den Befehl mit den Eingaben`, gesendet && befehle().pop() === `/shop kaufen rot 12 ja ${touch ? 'Handy' : 'Maus'}`, befehle().slice(vorB))

      // Link: erst fragen, bei "Abbrechen" nichts öffnen
      await tippe('#dlgButtons button[data-i="3"]')
      const gefragt = await p.waitForFunction(() => document.getElementById('msgOverlay').classList.contains('open') && /example\.org\/shop/.test(document.getElementById('msgText').textContent), null, { timeout: 5000 * zr }).then(() => true, () => false)
      t.chk(`Browser ${ww}: Link erst nach Rückfrage`, gefragt)
      await tippe('#msgCancel')
      await p.waitForTimeout(300)
      t.chk(`Browser ${ww}: Abbrechen öffnet nichts`, popups.length === 0, popups)

      // Vorschlag landet in der Chat-Zeile
      await tippe('#dlgButtons button[data-i="5"]')
      const imChat = await p.waitForFunction(() => document.getElementById('chatInput').value === '/warp ', null, { timeout: 5000 * zr }).then(() => true, () => false)
      t.chk(`Browser ${ww}: Vorschlag in der Chat-Zeile`, imChat && (await p.$eval('#chatAccountSelect', (el) => el.value)) === 'alpha')
      await p.evaluate(() => document.activeElement && document.activeElement.blur())

      // Anderer Dialog, dann OK
      await tippe('#dlgButtons button[data-i="6"]')
      const zwei = await p.waitForFunction(() => document.getElementById('dlgTitle').textContent === 'Mehr Infos', null, { timeout: 5000 * zr }).then(() => true, () => false)
      t.chk(`Browser ${ww}: anderer Dialog`, zwei && /Seite 2/.test(await p.textContent('#dlgBody')))
      if (!touch) {
        // Esc blendet aus (der Dialog erlaubt es)
        await p.keyboard.press('Escape')
        const weg = await p.waitForFunction(() => document.getElementById('invDialog').hidden && !document.getElementById('invNormal').hidden, null, { timeout: 8000 * zr }).then(() => true, () => false)
        t.chk('Browser: Esc blendet aus, dann wieder das Inventar', weg && b.__afkDialogs.current === null)
      } else {
        await tippe('#dlgButtons button[data-i="0"]')
        const weg = await p.waitForFunction(() => document.getElementById('invDialog').hidden && !document.getElementById('invNormal').hidden, null, { timeout: 8000 * zr }).then(() => true, () => false)
        t.chk('Handy: OK schließt, dann wieder das Inventar', weg && b.__afkDialogs.current === null)
        b.dialogZeigen(nbt.comp({ type: T('minecraft:notice'), title: T('Pflicht'), can_close_with_escape: nbt.byte(0) }))
        await p.waitForFunction(() => document.getElementById('dlgTitle').textContent === 'Pflicht', null, { timeout: 8000 * zr }).catch(() => {})
        await tippe('#dlgHideBtn')
        const aus = await p.waitForFunction(() => document.getElementById('invDialog').hidden, null, { timeout: 8000 * zr }).then(() => true, () => false)
        t.chk('Handy: Ausblenden-Knopf (auch ohne Esc-Erlaubnis)', aus && b.__afkDialogs.current === null)
      }
      t.chk(`Browser ${ww}: keine JS-Fehler`, fehler.length === 0, fehler)
      await ctx.close()
    }
    await browser.close()
  },
}
