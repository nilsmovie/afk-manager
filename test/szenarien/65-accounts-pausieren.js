// Accounts pausieren: überall weg wie entfernt, aber der gespeicherte Login bleibt. Zurückholen in
// der Verwaltung bringt Einstellungen, Rechte, weitere Server und den Platz in der Liste zurück.
// Dazu: Login monatlich erneuern (hier alle ~29 Minuten Testzeit), Neustart, Oberfläche.
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

module.exports = {
  name: 'Accounts pausieren und zurückholen',
  phasen: 2,
  env: { MC_PAUSED_LOGIN_REFRESH_DAYS: '0.02', DISCORD_STATUS_MESSAGE: '0' },
  accounts: [
    { username: 'alpha', everJoined: true, preferredChatSource: true },
    { username: 'bravo', everJoined: true, authCacheId: 'altbravo', autoChat: [{ text: '/afk', delaySeconds: 1 }], notifyElsewhere: false },
    { username: 'charlie', everJoined: true },
    { username: '.delta', everJoined: true },
    { username: 'echo', everJoined: true },
  ],
  async run (t) {
    const namen = async (als) => (await t.liste(als)).map((a) => a.username).join(',')
    const pausierte = async () => (await t.api('GET', '/api/paused-accounts')).data.accounts
    const einer = async (n) => (await pausierte()).find((p) => p.username === n)
    const pause = (n, als) => t.api('POST', `/api/accounts/${encodeURIComponent(n)}/pause`, undefined, als)
    const zurueck = (n, als) => t.api('POST', `/api/paused-accounts/${encodeURIComponent(n)}/restore`, undefined, als)
    // Login-Dateien wie von prismarine-auth
    const cache = path.join(t.lauf, '.minecraft', 'nmp-cache')
    const datei = (id, art = 'live') => path.join(cache, id.startsWith('.') ? 'bedrock' : '', `${crypto.createHash('sha1').update(id.replace(/^\./, ''), 'binary').digest('hex').slice(0, 6)}_${art}-cache.json`)
    const login = (id) => { try { return JSON.parse(fs.readFileSync(datei(id), 'utf8')).token } catch (_) { return null } }
    const schreibeLogin = (id, obtainedOn) => {
      fs.mkdirSync(path.dirname(datei(id)), { recursive: true })
      fs.writeFileSync(datei(id), JSON.stringify({ token: { access_token: 'A-' + id, refresh_token: 'R-' + id, expires_in: 86400, obtainedOn } }))
      fs.writeFileSync(datei(id, 'xbl'), '{}')
    }

    // Microsoft: nur die Anfragen zum Erneuern abfangen, nichts geht ins Internet
    const echt = global.fetch
    const anfragen = []
    let antwort = () => { throw new Error('unerwartet') }
    global.fetch = async (url, opts) => {
      if (!/live\.com|microsoft|xbox/i.test(String(url))) return echt(url, opts)
      const p = new URLSearchParams(opts.body)
      anfragen.push({ url: String(url), token: p.get('refresh_token'), grant: p.get('grant_type'), client: p.get('client_id') })
      const r = antwort(p.get('refresh_token'))
      return { ok: r.status === 200, status: r.status, json: async () => r.body }
    }

    if (t.PHASE === 2) {
      // ---------- Neustart ----------
      t.chk('Neustart: Pausierte bleiben pausiert', (await pausierte()).map((p) => p.username).sort().join() === 'bravo,echo' && (await t.liste()).length === 0, { p: await pausierte(), l: await namen() })
      await t.warte(3 * 60 * 1000)
      t.chk('...und starten nicht', t.javaBots.length === 0, t.javaBots.map((b) => b.username))
      let r = await zurueck('bravo')
      t.chk('Zurückholen in die leere Liste: wird Chat-Quelle', r.status === 200 && (await t.liste())[0].username === 'bravo' && t.datei('accounts.json')[0].preferredChatSource === true, t.datei('accounts.json'))
      await t.api('POST', '/api/start/bravo')
      t.chk('Startet mit dem alten Login-Speicher', await t.warteBis(() => t.java('altbravo'), 30000))
      t.java('altbravo').einloggen()
      t.chk('...und ist online', await t.warteBis(async () => (await t.status('bravo')) === 'online', 10000))

      // ---------- Oberfläche ----------
      let playwright
      try { playwright = require('playwright') } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
      const zr = Number(process.env.TEST_ZEITRAFFER || 40)
      const shot = process.env.TEST_SCREENSHOTS
      const base = `http://127.0.0.1:${process.env.PORT}`
      const res = await echt(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
      const browser = await playwright.chromium.launch()
      const iphone = { ...playwright.devices['iPhone 13'] }
      delete iphone.defaultBrowserType
      const ctx = await browser.newContext(iphone)
      await ctx.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctx.newPage()
      const fehler = []
      p.on('pageerror', (e) => fehler.push(e.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/`)
      const kreuz = 'button[title="Entfernen"]'
      await p.waitForSelector(kreuz, { timeout: 10000 * zr })
      await p.click(kreuz)
      const knoepfe = await p.$$eval('#msgBox .msg-actions button', (els) => els.filter((e) => e.getClientRects().length).map((e) => { const q = e.getBoundingClientRect(); return { text: e.textContent, l: q.left, r: q.right, t: Math.round(q.top) } }))
      const breite = await p.evaluate(() => window.innerWidth)
      t.chk('Entfernen-Fenster: Abbrechen, Pausieren, Entfernen (am Handy ganz im Bild)', knoepfe.map((x) => x.text).join() === 'Abbrechen,Pausieren,Entfernen' && knoepfe.every((x) => x.l >= 0 && x.r <= breite && x.t === knoepfe[0].t), knoepfe)
      if (shot) await p.screenshot({ path: `${shot}/pausieren-fenster.png` })
      await p.click('#msgCancel')
      await t.warte(2000)
      t.chk('Abbrechen: nichts passiert', (await namen()) === 'bravo' && !t.java('altbravo').beendet)
      await p.click(kreuz)
      await p.click('#msgAlt')
      t.chk('Pausieren: Account weg', await t.warteBis(async () => (await namen()) === '' && t.java('altbravo').beendet, 20000), await namen())
      t.chk('...Login-Dateien noch da', fs.existsSync(datei('altbravo')))
      await p.waitForFunction(() => !document.querySelector('button[title="Entfernen"]'), null, { timeout: 5000 * zr })
      // andere Ja/Nein-Fenster haben keinen dritten Knopf
      t.chk('Andere Fenster ohne dritten Knopf', await p.evaluate(() => { showConfirm('Test?'); const weg = document.getElementById('msgAlt').style.display === 'none'; finishDialog(false); return weg }))
      await p.goto(`${base}/admin`)
      await p.waitForSelector('#pausedList .user-row', { timeout: 10000 * zr })
      const text = await p.$eval('#pausedCard', (e) => e.innerText)
      t.chk('Verwaltung: Bereich "Pausierte Accounts" mit beiden', /Pausierte Accounts/.test(text) && /bravo/.test(text) && /echo/.test(text) && /Pausiert seit \d\d\.\d\d\.\d{4} von nils/.test(text) && /Login gespeichert/.test(text), text)
      if (shot) await (await p.$('#pausedCard')).screenshot({ path: `${shot}/pausieren-verwaltung.png` })
      const zeile = (n) => p.locator('#pausedList .user-row', { hasText: n })
      await zeile('bravo').getByText('Zurückholen').click()
      await p.waitForSelector('#msgOverlay.open', { timeout: 5000 * zr })
      t.chk('Zurückholen: Hinweis, dass er gestoppt bleibt', /bravo ist wieder in der Liste.*gestoppt/.test(await p.textContent('#msgText')), await p.textContent('#msgText'))
      await p.click('#msgOk')
      t.chk('...wieder in der Liste, gestoppt', (await t.status('bravo')) === 'gestoppt')
      t.chk('...bei den Benutzern auswählbar', await p.evaluate(() => !!document.querySelector('#newUserAccountChecklist input[value="bravo"]')))
      await zeile('echo').getByText('Endgültig löschen').click()
      await p.click('#msgOk')
      await p.waitForFunction(() => /kein Account pausiert/.test(document.getElementById('pausedList').textContent), null, { timeout: 5000 * zr })
      t.chk('Endgültig löschen: weg samt Login', (await pausierte()).length === 0 && !fs.existsSync(datei('echo')) && !fs.existsSync(datei('echo', 'xbl')) && fs.existsSync(datei('altbravo')))
      t.chk('Keine JS-Fehler', fehler.length === 0, fehler)
      await browser.close()
      return
    }

    // ---------- Vorbereitung ----------
    let r = await t.api('POST', '/api/servers', { name: 'Lobby', id: 'lobby', host: 'lobby.test', javaPort: 25570 })
    await t.api('POST', '/api/accounts/bravo/connections', { server: 'lobby' })
    await t.api('POST', '/api/users', { username: 'paul', password: 'geheim123', role: 'user', allowedAccounts: ['bravo', 'charlie'] })
    await t.api('POST', '/api/users', { username: 'otto', password: 'geheim123', role: 'user', allowedAccounts: ['bravo'] })
    await t.alleEinloggenBis(async () => { const l = await t.liste(); return l.length === 5 && l.every((a) => a.status === 'online' && a.connections.every((c) => c.status === 'online')) }, 400000)
    t.chk('Alle online, auch bravo auf der Lobby', (await t.liste()).every((a) => a.connections.every((c) => c.status === 'online')), (await t.liste()).map((a) => [a.username, a.status]))
    const jetzt = t.zeit.jetzt()
    for (const id of ['alpha', 'altbravo', 'charlie', '.delta', 'echo']) schreibeLogin(id, jetzt)

    // ---------- Rechte ----------
    r = await pause('bravo', 'paul')
    t.chk('User darf nicht pausieren', r.status === 403 && (await namen()).includes('bravo'), r)
    t.chk('User sieht die pausierten nicht, darf nicht zurückholen oder löschen', (await t.api('GET', '/api/paused-accounts', undefined, 'paul')).status === 403 && (await zurueck('bravo', 'paul')).status === 403 && (await t.api('DELETE', '/api/paused-accounts/bravo', undefined, 'paul')).status === 403)
    t.chk('Unbekannter Account: 404', (await pause('zulu')).status === 404 && (await zurueck('bravo')).status === 404)

    // ---------- Pausieren ----------
    const nBots = t.javaBots.length
    const offene = t.javaBots.filter((b) => b.opts.username === 'altbravo' && !b.beendet)
    r = await pause('bravo')
    t.chk('Pausiert: beide Verbindungen getrennt', r.status === 200 && offene.length === 2 && await t.warteBis(() => offene.every((b) => b.beendet), 5000), r)
    t.chk('...weg aus der Liste und accounts.json', (await namen()) === 'alpha,charlie,.delta,echo' && !t.datei('accounts.json').some((a) => a.username === 'bravo') && !t.datei('verbindungen.json').connections.some((c) => c.username === 'bravo'), await namen())
    t.chk('...auch für paul', (await namen('paul')) === 'charlie', await namen('paul'))
    t.chk('...Login-Dateien bleiben', !!login('altbravo') && fs.existsSync(datei('altbravo', 'xbl')))
    let b = t.discord.befehl('!list')
    await t.warte(1000)
    t.chk('...nicht in der Discord-Übersicht', b.antworten.length === 1 && /alpha/.test(b.antworten[0]) && !/bravo/.test(b.antworten[0]), b.antworten)
    b = t.discord.befehl('!start bravo')
    await t.warte(1000)
    await t.api('POST', '/api/stop/charlie')
    await t.api('POST', '/api/start-all')
    await t.warteBis(() => t.javaAlle('charlie').length === 2, 30000)
    t.java('charlie').einloggen()
    await t.warte(3 * 60 * 1000)
    t.chk('"Alle starten" und !start starten ihn nicht, kein Reconnect', t.javaBots.length === nBots + 1 && t.javaAlle('altbravo').length === 2, t.javaBots.slice(nBots).map((x) => x.username))
    let p = await einer('bravo')
    t.chk('Steht bei den pausierten (von wem, Server, Login)', p && p.pausedBy === 'nils' && p.servers.join() === 'Lobby' && p.login === 'ok' && p.loginOkAt === jetzt, p)
    const roh = JSON.stringify((await t.api('GET', '/api/paused-accounts')).data)
    t.chk('Kein Token und kein Login-Schlüssel in der Antwort', !/altbravo|R-|A-/.test(roh), roh)

    // ---------- Hinzufügen mit gleichem Namen ----------
    r = await t.api('POST', '/api/accounts', { username: 'BRAVO' })
    t.chk('Neu hinzufügen: Hinweis aufs Zurückholen', r.status === 409 && /pausiert.*Verwaltung/.test(r.data.error), r)
    b = t.discord.befehl('!add bravo')
    await t.warte(500)
    t.chk('!add: derselbe Hinweis', /pausiert/.test(b.antworten[0] || '') && !(await namen()).includes('bravo'), b.antworten)
    // Neuer Account mit dem früheren Namen: eigener Login-Schlüssel, Löschen lässt den pausierten Login in Ruhe
    await t.api('POST', '/api/accounts', { username: 'altbravo' })
    t.chk('Früherer Name eines pausierten: eigener Login-Schlüssel', t.datei('accounts.json').find((a) => a.username === 'altbravo').authCacheId === 'altbravo#2')
    await t.api('DELETE', '/api/accounts/altbravo')
    t.chk('...Löschen lässt den Login des pausierten in Ruhe', !!login('altbravo'))

    // ---------- Login erneuern ----------
    await pause('.delta')
    t.chk('Vor Ablauf der Frist keine Anfrage an Microsoft', anfragen.length === 0, anfragen)
    antwort = () => { throw new Error('fetch failed') }
    t.chk('Frist erreicht: Erneuern wird versucht', await t.warteBis(() => anfragen.some((a) => a.token === 'R-altbravo'), 60 * 60 * 1000))
    await t.warte(5000)
    p = await einer('bravo')
    t.chk('Netzwerkfehler: Login gilt weiter, wird später nochmal versucht', p.login === 'ok' && /fetch failed/.test(p.loginError) && login('altbravo').refresh_token === 'R-altbravo', p)
    antwort = (tok) => (/delta/.test(tok) ? { status: 400, body: { error: 'invalid_grant', error_description: 'expired' } } : { status: 200, body: { access_token: 'A-neu', refresh_token: 'R-neu', expires_in: 86400 } })
    t.chk('Nächster Versuch: Login erneuert und gespeichert', await t.warteBis(() => (login('altbravo') || {}).refresh_token === 'R-neu', 60 * 60 * 1000), login('altbravo'))
    await t.warte(5000)
    p = await einer('bravo')
    t.chk('...Zeitpunkt neu, Fehler weg', p.login === 'ok' && p.loginOkAt > jetzt && p.loginError === '' && login('altbravo').obtainedOn > jetzt, p)
    const an = anfragen.find((a) => a.token === 'R-altbravo')
    t.chk('...mit der richtigen Anfrage', an.grant === 'refresh_token' && an.client === '00000000441cc96b' && /oauth20_token/.test(an.url), an)
    t.chk('Abgelehnt (Bedrock): "Login abgelaufen"', await t.warteBis(async () => (await einer('.delta')).login === 'expired', 60 * 60 * 1000), await einer('.delta'))
    const nDelta = anfragen.filter((a) => a.token === 'R-.delta').length
    t.chk('...steht im Protokoll', (await t.api('GET', '/api/audit')).data.entries.some((e) => e.action === 'Login eines pausierten Accounts abgelaufen' && e.target === '.delta'))
    await t.warte(40 * 60 * 1000)
    t.chk('...danach keine weiteren Anfragen für ihn', anfragen.filter((a) => a.token === 'R-.delta').length === nDelta && nDelta >= 1)
    t.chk('Nur pausierte werden erneuert, keiner startet dabei', !anfragen.some((a) => /alpha|charlie|echo/.test(a.token)) && t.javaAlle('altbravo').length === 2, anfragen.map((a) => a.token))

    // ---------- Reihenfolge und Chat-Quelle ----------
    r = await pause('alpha')
    t.chk('Chat-Quelle pausiert: ein anderer übernimmt', (await t.api('GET', '/api/chat-state')).data.primary === 'charlie' && t.datei('accounts.json').filter((a) => a.preferredChatSource).map((a) => a.username).join() === 'charlie', (await t.api('GET', '/api/chat-state')).data.primary)
    await t.api('DELETE', '/api/users/otto')
    await t.api('POST', '/api/users', { username: 'otto', password: 'geheim123', role: 'user', allowedAccounts: [] })
    r = await zurueck('bravo')
    t.chk('Zurückgeholt an den alten Platz (alpha noch pausiert)', r.status === 200 && r.data.loginExpired === false && (await namen()) === 'bravo,charlie,echo', { r, l: await namen() })
    r = await zurueck('alpha')
    t.chk('alpha wieder ganz oben', (await namen()) === 'alpha,bravo,charlie,echo', await namen())
    r = await zurueck('.delta')
    t.chk('.delta zwischen charlie und echo, Login abgelaufen gemeldet', (await namen()) === 'alpha,bravo,charlie,.delta,echo' && r.data.loginExpired === true, { r, l: await namen() })
    const acc = t.datei('accounts.json').find((a) => a.username === 'bravo')
    t.chk('Einstellungen wie vorher', acc.authCacheId === 'altbravo' && acc.autoChat[0].text === '/afk' && acc.notifyElsewhere === false && acc.everJoined === true, acc)
    t.chk('Bleibt gestoppt, auch auf der Lobby', (await t.status('bravo')) === 'gestoppt' && t.datei('verbindungen.json').connections.some((c) => c.username === 'bravo' && c.server === 'lobby' && c.stopped === true))
    t.chk('Rechte: paul hat ihn wieder, ein neuer Benutzer mit altem Namen nicht', (await namen('paul')) === 'bravo,charlie' && (await namen('otto')) === '', { paul: await namen('paul'), otto: await namen('otto') })
    await t.warte(60000)
    t.chk('Startet nicht von selbst', t.javaAlle('altbravo').length === 2)
    await t.api('POST', '/api/start/bravo')
    t.chk('Start: verbindet mit dem alten Login-Speicher', await t.warteBis(() => t.javaAlle('altbravo').length === 3, 30000))
    t.java('altbravo').einloggen()
    await t.warte(3000)
    t.chk('...online, Auto-Chat läuft', (await t.status('bravo')) === 'online' && t.java('altbravo').gesendet.includes('/afk'), t.java('altbravo').gesendet)
    const audit = (await t.api('GET', '/api/audit')).data.entries
    t.chk('Protokoll: pausiert und zurückgeholt', ['Account pausiert', 'Account zurückgeholt'].every((x) => audit.some((e) => e.action === x && e.target === 'bravo' && e.who === 'nils')))
    t.chk('Keine Protokoll-Meldung in Discord', !t.discord.nachrichten().some((m) => /pausiert/.test(t.discord.text(m)) && /Protokoll/.test(t.discord.text(m))))

    // ---------- Endgültig löschen, letzter Account ----------
    await pause('charlie')
    r = await t.api('DELETE', '/api/paused-accounts/charlie')
    t.chk('Endgültig löschen: samt Login, andere Logins bleiben', r.status === 200 && !login('charlie') && !fs.existsSync(datei('charlie', 'xbl')) && !!login('alpha') && !!login('altbravo'))
    await t.api('DELETE', '/api/accounts/alpha')
    t.chk('Entfernen löscht den Login weiterhin', !login('alpha'))
    await t.api('DELETE', `/api/accounts/${encodeURIComponent('.delta')}`)
    await pause('echo')
    await pause('bravo')
    t.chk('Auch der letzte Account lässt sich pausieren', (await namen()) === '' && t.datei('accounts.json').length === 0, t.datei('accounts.json'))
    // Neustart mit kaputter Datei: die Sicherung gilt, die kaputte wird aufgehoben
    fs.writeFileSync(path.join(t.lauf, 'pausierte-accounts.json'), '{"version":1,"acc')

    // Diese Dateien dürfen nie ins Repo
    const repo = path.join(__dirname, '..', '..')
    const ignoriert = (f) => { try { execFileSync('git', ['check-ignore', '-q', f], { cwd: repo }); return true } catch (_) { return false } }
    t.chk('.gitignore: pausierte Accounts kommen nie ins Repo', ['pausierte-accounts.json', 'pausierte-accounts.backup.json', 'pausierte-accounts.json.tmp', 'pausierte-accounts.json.vorher'].every(ignoriert))
  },
}
