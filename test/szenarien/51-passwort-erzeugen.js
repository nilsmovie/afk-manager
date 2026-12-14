// Verwaltung -> "Neuen Benutzer anlegen": Passwort per Knopf erzeugen, kopieren, damit anlegen.
// Das Passwort entsteht im Browser (crypto.getRandomValues); der Server bekommt es wie ein
// getipptes und speichert nur den Hash. Geprüft: Zeichenvorrat/Länge, Zufall, Kopieren (auch
// der Weg ohne navigator.clipboard), Zurücksetzen beim Selbst-Tippen, Anlegen + Anmelden,
// nichts davon im Protokoll/Log/users.json, Darstellung auf dem iPhone.
const PW_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789]{16}$/

module.exports = {
  name: 'Passwort erzeugen beim Anlegen',
  accounts: [{ username: 'alpha', everJoined: true }],
  async run (t) {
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
    const seite = async (opts, vorher) => {
      const ctx = await browser.newContext(opts)
      await ctx.addCookies(await keks())
      if (vorher) await ctx.addInitScript(vorher)
      const p = await ctx.newPage()
      p.fehler = []
      p.on('pageerror', (err) => p.fehler.push(err.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/admin`)
      await p.waitForSelector('#newUserName')
      return { ctx, p }
    }
    // Das Kopieren läuft asynchron - auf den Hinweis warten (Playwright-Zeiten laufen im Zeitraffer mit)
    const hinweisDa = (p) => p.waitForFunction(() => document.getElementById('pwGenHint').textContent !== '', null, { timeout: 400000 }).catch(() => {})
    const feld = (p) => p.evaluate(() => {
      const el = document.getElementById('newUserPassword')
      return { wert: el.value, typ: el.type, kopieren: !document.getElementById('pwCopyBtn').hidden, hinweis: document.getElementById('pwGenHint').textContent, art: document.getElementById('pwGenHint').className, markiert: [el.selectionStart, el.selectionEnd] }
    })

    // ---------- Computer, mit Zugriff auf die Zwischenablage ----------
    let { ctx, p } = await seite({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] })
    let f = await feld(p)
    t.chk('Anfangs: Feld verdeckt, kein "Kopieren", kein Hinweis', f.typ === 'password' && !f.kopieren && f.hinweis === '' && f.wert === '', f)
    t.chk('Knopf "Erzeugen" ist da', await p.isVisible('#pwGenBtn'))

    await p.click('#pwGenBtn')
    await hinweisDa(p)
    f = await feld(p)
    const pw1 = f.wert
    t.chk('Erzeugt: 16 Zeichen ohne verwechselbare (0 O 1 l I)', PW_RE.test(pw1), pw1)
    t.chk('Erzeugt: sichtbar und "Kopieren" da', f.typ === 'text' && f.kopieren, f)
    t.chk('Erzeugt: gleich kopiert (grüner Hinweis)', f.art.includes('ok') && /kopiert/.test(f.hinweis), f)
    t.chk('Zwischenablage enthält das Passwort', (await p.evaluate(() => navigator.clipboard.readText())) === pw1)
    if (shot) await p.screenshot({ path: `${shot}/passwort-erzeugt.png`, clip: { x: 0, y: 0, width: 1280, height: 520 } })

    await p.click('#pwGenBtn')
    await hinweisDa(p)
    const pw2 = (await feld(p)).wert
    t.chk('Nochmal erzeugen: anderes Passwort, Zwischenablage neu', PW_RE.test(pw2) && pw2 !== pw1 && (await p.evaluate(() => navigator.clipboard.readText())) === pw2, [pw1, pw2])

    // "Kopieren" erneut, nachdem etwas anderes in der Zwischenablage war
    await p.evaluate(() => navigator.clipboard.writeText('etwas anderes'))
    await p.click('#pwCopyBtn')
    t.chk('"Kopieren" legt es wieder in die Zwischenablage', (await p.evaluate(() => navigator.clipboard.readText())) === pw2)

    // Zufall: viele Passwörter, alle gültig, alle verschieden, jedes Zeichen kommt vor
    const viele = await p.evaluate(() => Array.from({ length: 300 }, () => randomPassword()))
    const zeichen = new Set(viele.join(''))
    t.chk('300 Passwörter: alle gültig', viele.every((x) => PW_RE.test(x)), viele.filter((x) => !PW_RE.test(x)).slice(0, 3))
    t.chk('300 Passwörter: alle verschieden', new Set(viele).size === viele.length)
    t.chk('300 Passwörter: alle 57 Zeichen kommen vor', zeichen.size === 57, zeichen.size)

    // Selbst weitertippen: kein erzeugtes Passwort mehr -> wieder verdeckt
    await p.click('#newUserPassword')
    await p.press('#newUserPassword', 'End')
    await p.keyboard.type('x')
    f = await feld(p)
    t.chk('Selbst getippt: wieder verdeckt, ohne "Kopieren" und Hinweis', f.typ === 'password' && !f.kopieren && f.hinweis === '' && f.wert === pw2 + 'x', f)

    // Mit erzeugtem Passwort anlegen
    await p.click('#pwGenBtn')
    await hinweisDa(p)
    const pw3 = (await feld(p)).wert
    await p.fill('#newUserName', 'max')
    await p.click('button:has-text("+ Benutzer anlegen")')
    t.chk('Benutzer erscheint in der Liste', await t.warteBis(() => p.locator('.user-row .user-name', { hasText: 'max' }).count().then((n) => n === 1), 10000))
    f = await feld(p)
    t.chk('Danach: Feld leer und verdeckt, Hinweis weg', f.wert === '' && f.typ === 'password' && !f.kopieren && f.hinweis === '', f)
    const ok = await p.textContent('#createSuccess')
    t.chk('Danach: "Benutzer „max“ angelegt."', /max.*angelegt/.test(ok), ok)
    t.chk('Anmelden mit dem erzeugten Passwort klappt', await t.login('max', pw3))
    t.chk('Anmelden mit falschem Passwort klappt nicht', !(await t.login('max', pw3 + 'x')))

    // Das Passwort taucht nirgends im Klartext auf
    const audit = await t.api('GET', '/api/audit')
    t.chk('Protokoll: "Benutzer angelegt" für max', audit.status === 200 && audit.data.entries.some((e) => e.action === 'Benutzer angelegt' && e.target === 'max'), audit.data && audit.data.entries && audit.data.entries.slice(0, 3))
    t.chk('Protokoll ohne Passwort', !JSON.stringify(audit.data).includes(pw3))
    t.chk('Konsole ohne Passwort', !t.logEnthaelt(new RegExp(pw3)))
    t.chk('users.json ohne Klartext-Passwort', !JSON.stringify(t.datei('users.json')).includes(pw3))
    t.chk('Computer: keine JS-Fehler', p.fehler.length === 0, p.fehler)
    await ctx.close()

    // ---------- Ohne navigator.clipboard (z.B. Aufruf über http://IP im Heimnetz) ----------
    ;({ ctx, p } = await seite({ viewport: { width: 1280, height: 900 } }, () => {
      Object.defineProperty(navigator, 'clipboard', { get: () => undefined, configurable: true })
    }))
    await p.click('#pwGenBtn')
    await hinweisDa(p)
    f = await feld(p)
    t.chk('Ohne Clipboard-API: Passwort trotzdem erzeugt und sichtbar', PW_RE.test(f.wert) && f.typ === 'text', f)
    t.chk('Ohne Clipboard-API: Hinweis da und Text markiert', f.hinweis !== '' && f.markiert[0] === 0 && f.markiert[1] === 16, f)
    t.chk('Ohne Clipboard-API: keine JS-Fehler', p.fehler.length === 0, p.fehler)
    await ctx.close()

    // ---------- iPhone ----------
    const iphone = { ...devices['iPhone 13'] }
    delete iphone.defaultBrowserType
    ;({ ctx, p } = await seite(iphone))
    await p.tap('#pwGenBtn')
    await hinweisDa(p)
    f = await feld(p)
    t.chk('iPhone: Passwort erzeugt', PW_RE.test(f.wert) && f.typ === 'text' && f.kopieren, f)
    const breit = await p.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth)
    t.chk('iPhone: nichts ragt seitlich heraus', breit <= 0, breit)
    const lage = await p.evaluate(() => {
      const karte = document.getElementById('newUserPassword').closest('.card').getBoundingClientRect()
      return ['newUserPassword', 'pwGenBtn', 'pwCopyBtn'].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [id, r.left >= karte.left && r.right <= karte.right] })
    })
    t.chk('iPhone: Feld und Knöpfe bleiben in der Karte', lage.every(([, drin]) => drin), lage)
    const px = await p.evaluate(() => getComputedStyle(document.getElementById('newUserPassword')).fontSize)
    t.chk('iPhone: Passwortfeld mit 16px (kein Safari-Zoom)', px === '16px', px)
    if (shot) await p.screenshot({ path: `${shot}/passwort-erzeugt-iphone.png`, clip: { x: 0, y: 0, width: 390, height: 640 } })
    t.chk('iPhone: keine JS-Fehler', p.fehler.length === 0, p.fehler)
    await ctx.close()
    await browser.close()
  },
}
