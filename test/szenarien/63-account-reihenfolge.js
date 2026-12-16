// Reihenfolge der Accounts im Dashboard ändern: gilt für die Liste, die Discord-Übersicht und die
// Reconnect-Warteschlange (oben zuerst) - auch für Accounts, die schon warten.
module.exports = {
  name: 'Account-Reihenfolge ändern',
  env: { DISCORD_STATUS_MESSAGE: '0' }, // !list antwortet dann direkt mit der Übersicht
  accounts: [{ username: 'alpha', preferredChatSource: true }, { username: 'bravo' }, { username: 'charlie' }],
  async run (t) {
    for (const n of ['alpha', 'bravo', 'charlie']) {
      await t.warteBis(() => t.java(n), 30000)
      t.java(n).einloggen()
    }
    t.chk('Alle online', await t.warteBis(async () => (await t.liste()).every((a) => a.status === 'online'), 20000))
    const reihe = async () => (await t.liste()).map((a) => a.username).join(',')

    // ---------- API ----------
    let r = await t.api('POST', '/api/accounts/order', { order: ['charlie', 'alpha', 'bravo'] })
    t.chk('Neue Reihenfolge gespeichert', r.status === 200 && (await reihe()) === 'charlie,alpha,bravo' && t.datei('accounts.json').map((a) => a.username).join(',') === 'charlie,alpha,bravo', { r: r.data, liste: await reihe() })
    for (const [was, order, code] of [
      ['ein Account fehlt', ['charlie', 'alpha'], 409],
      ['doppelt', ['charlie', 'alpha', 'alpha'], 409],
      ['unbekannt', ['charlie', 'alpha', 'zulu'], 409],
      ['keine Liste', 'charlie,alpha,bravo', 400],
    ]) {
      r = await t.api('POST', '/api/accounts/order', { order })
      t.chk(`Ungültig (${was}) -> ${code}, nichts geändert`, r.status === code && (await reihe()) === 'charlie,alpha,bravo', r)
    }
    await t.api('POST', '/api/users', { username: 'paul', password: 'geheim123', role: 'user', allowedAccounts: ['alpha', 'bravo'] })
    r = await t.api('POST', '/api/accounts/order', { order: ['alpha', 'bravo', 'charlie'] }, 'paul')
    t.chk('User darf die Reihenfolge nicht ändern', r.status === 403 && (await reihe()) === 'charlie,alpha,bravo')
    t.chk('User sieht seine Accounts in der neuen Reihenfolge', (await t.liste('paul')).map((a) => a.username).join(',') === 'alpha,bravo')
    const audit = (await t.api('GET', '/api/audit')).data.entries
    t.chk('Protokoll', audit.some((e) => e.action === 'Account-Reihenfolge geändert' && e.detail === 'charlie, alpha, bravo'))

    // ---------- Reconnect nach einem Massen-Kick in der neuen Reihenfolge ----------
    const vorher = { alpha: t.javaAlle('alpha').length, bravo: t.javaAlle('bravo').length, charlie: t.javaAlle('charlie').length }
    for (const n of ['alpha', 'bravo', 'charlie']) t.java(n).kick('Server closed')
    const erster = await t.warteBis(() => ['alpha', 'bravo', 'charlie'].some((n) => t.javaAlle(n).length > vorher[n]), 120000)
    const wer = ['alpha', 'bravo', 'charlie'].filter((n) => t.javaAlle(n).length > vorher[n])
    t.chk('Nach dem Kick verbindet zuerst der oberste (charlie)', erster && wer.join() === 'charlie', wer)
    // Während der Warteschlange umsortieren: bravo vor alpha
    r = await t.api('POST', '/api/accounts/order', { order: ['charlie', 'bravo', 'alpha'] })
    t.java('charlie').einloggen()
    await t.warteBis(() => t.javaAlle('alpha').length > vorher.alpha || t.javaAlle('bravo').length > vorher.bravo, 60000)
    const zweiter = ['alpha', 'bravo'].filter((n) => t.javaAlle(n).length > vorher[n])
    t.chk('Umsortieren während der Warteschlange wirkt sofort (bravo vor alpha)', r.status === 200 && zweiter.join() === 'bravo', zweiter)
    t.java('bravo').einloggen()
    t.chk('Dann alpha', await t.warteBis(() => t.javaAlle('alpha').length > vorher.alpha, 60000))
    t.java('alpha').einloggen()
    t.chk('Wieder alle online', await t.warteBis(async () => (await t.liste()).every((a) => a.status === 'online'), 20000))

    // ---------- Discord-Übersicht in der neuen Reihenfolge ----------
    const b = t.discord.befehl('!list')
    await t.warte(800)
    const status = b.antworten[0] || ''
    t.chk('Discord-Übersicht: charlie, bravo, alpha', status.indexOf('charlie') < status.indexOf('bravo') && status.indexOf('bravo') < status.indexOf('alpha'), status.slice(0, 300))

    // ---------- Im Browser ----------
    let playwright
    try { playwright = require('playwright') } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
    const browser = await playwright.chromium.launch()
    const base = `http://127.0.0.1:${process.env.PORT}`
    const zr = Math.max(1, Number(process.env.TEST_ZEITRAFFER || 40))
    const shot = process.env.TEST_SCREENSHOTS
    for (const [breite, mobil] of [[1280, false], [390, true]]) {
      const ww = `(${breite}px)`
      const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
      const ctx = await browser.newContext({ viewport: { width: breite, height: 1300 }, isMobile: mobil, hasTouch: mobil })
      await ctx.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctx.newPage()
      const fehler = []
      p.on('pageerror', (err) => fehler.push(err.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/`)
      const namen = () => p.$$eval('#accountList .account-row .account-name-line strong', (els) => els.map((e) => e.textContent).join(','))
      await p.waitForFunction(() => document.querySelectorAll('#accountList .account-row').length === 3, null, { timeout: 10000 * zr })
      t.chk(`Browser ${ww}: Liste in der gespeicherten Reihenfolge, Knopf "Reihenfolge" sichtbar`, (await namen()) === 'charlie,bravo,alpha' && await p.isVisible('#accSortBtn'))
      await p.click('#accSortBtn')
      t.chk(`Browser ${ww}: Sortiermodus mit Platz-Nummern und Hinweis`, await p.isVisible('#accSortHint') && (await p.$$('#accountList .sort-pos')).length === 3 && (await p.textContent('#accSortBtn')).includes('Fertig'))
      t.chk(`Browser ${ww}: ganz oben kein "Hoch", ganz unten kein "Runter"`, await p.$eval('#accountList .account-row:first-child button:has-text("Hoch")', (b) => b.disabled) && await p.$eval('#accountList .account-row:last-child button:has-text("Runter")', (b) => b.disabled))
      // alpha (unten) eins hoch
      await p.click('#accountList .account-row:last-child button:has-text("Hoch")')
      t.chk(`Browser ${ww}: "Hoch" verschiebt (Liste und Server)`, await p.waitForFunction(() => Array.from(document.querySelectorAll('#accountList .account-name-line strong')).map((e) => e.textContent).join(',') === 'charlie,alpha,bravo', null, { timeout: 8000 * zr }).then(() => true, () => false) && (await reihe()) === 'charlie,alpha,bravo')
      t.chk(`Browser ${ww}: bleibt nach dem Neuzeichnen im Sortiermodus`, (await p.$$('#accountList .sort-pos')).length === 3)
      t.chk(`Browser ${ww}: kein seitliches Scrollen`, (await p.evaluate(() => document.documentElement.scrollWidth)) <= breite)
      if (shot) await (await p.$('#accountList')).screenshot({ path: `${shot}/reihenfolge-${breite}.png` })
      await p.click('#accountList .account-row:nth-child(2) button:has-text("Runter")')
      await p.waitForFunction(() => Array.from(document.querySelectorAll('#accountList .account-name-line strong')).map((e) => e.textContent).join(',') === 'charlie,bravo,alpha', null, { timeout: 8000 * zr }).catch(() => {})
      t.chk(`Browser ${ww}: "Runter" verschiebt zurück`, (await reihe()) === 'charlie,bravo,alpha')
      await p.click('#accSortBtn')
      t.chk(`Browser ${ww}: "Fertig" zeigt wieder die normalen Knöpfe`, !(await p.isVisible('#accSortHint')) && (await p.$$('#accountList .sort-pos')).length === 0 && (await p.$$('#accountList .account-row button:has-text("Start")')).length >= 3)
      t.chk(`Browser ${ww}: keine Fehler auf der Seite`, fehler.length === 0, fehler)
      await ctx.close()
    }
    // User: kein Knopf
    const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'paul', password: 'geheim123' }) })
    const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } })
    await ctx.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
    const p = await ctx.newPage()
    await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
    await p.goto(`${base}/`)
    await p.waitForFunction(() => document.querySelectorAll('#accountList .account-row').length === 2, null, { timeout: 10000 * zr })
    t.chk('Browser: User sieht keinen Knopf "Reihenfolge"', !(await p.isVisible('#accSortBtn')))
    await browser.close()
  },
}
