// Erweiterungen: Schnittstelle (Chat senden, Online-Status, Accounts, Verwaltungs-Skript, Discord-Teile)
const EXT = `module.exports = (api) => {
  api.app.get('/api/test-ext', api.requireOwner, (req, res) => {
    res.json({
      online: api.isAccountOnline('alpha'),
      accounts: api.getAccounts().map((a) => a.username),
      hatDiscord: !!api.discordClient,
      hatRollen: typeof api.hasAllowedRole === 'function',
      farben: Object.keys(api.colors),
    })
  })
  api.app.post('/api/test-ext/senden', api.requireOwner, (req, res) => {
    const r = api.sendChatMessage(req.body.account, req.body.text)
    api.logChat(req.body.account, '(Erweiterung) ' + req.body.text)
    api.auditWeb(req, 'Test-Erweiterung', req.body.account)
    res.json(r)
  })
  api.addAdminScript('window.__testExt = 1')
  api.addCommandChannel('EXTRA')
}`
const fs = require('fs')
const path = require('path')
const beispiel = (n) => fs.readFileSync(path.join(__dirname, '../../beispiele/erweiterungen', n), 'utf8')
// Version 2: Starten/Stoppen, Chat aller Server, async-Fehler
const EXT2 = `module.exports = async (api) => {
  const alle = []; const standard = []
  api.onChat((e) => { alle.push(e) }, { alleServer: true })
  api.onChat((e) => { standard.push(e) })
  api.onChat(async () => { throw new Error('async kaputt') })
  api.app.get('/api/test-neu', api.requireOwner, (req, res) => res.json({ alle, standard, name: api.name, felder: Object.keys(api) }))
  api.app.post('/api/test-neu', api.requireOwner, (req, res) => res.json(api[req.body.was](req.body.name, req.body.server)))
}
module.exports.apiVersion = 2`
// Alles, was ERWEITERUNGEN.md verspricht. Fehlt hier nach einer Änderung etwas, gehen Erweiterungen
// anderer Leute kaputt - dann nicht den Test anpassen, sondern die Schnittstelle.
const VERSPROCHEN = ['app', 'requireOwner', 'requireAdmin', 'auditWeb', 'onChat', 'addAdminScript', 'sendChatMessage', 'logChat', 'getAccounts', 'isAccountOnline',
  'getServers', 'colors', 'discordClient', 'botChannelId', 'addCommandChannel', 'hasAllowedRole', 'denyWithoutRole', 'logInteractionProblem', 'auditDiscord',
  'apiVersion', 'name', 'startAccount', 'stopAccount']

module.exports = {
  name: 'Erweiterungs-Schnittstelle',
  accounts: [{ username: 'alpha' }, { username: '.bedrock' }],
  dateien: { 'erweiterungen/test.js': EXT, 'erweiterungen/kaputt.js': 'throw new Error("Tippfehler")',
    'erweiterungen/neu.js': EXT2,
    'erweiterungen/zukunft.js': 'module.exports = () => {}; module.exports.apiVersion = 99',
    'erweiterungen/leer.js': 'const x = 1',
    'erweiterungen/_aus.js': 'throw new Error("darf nicht geladen werden")',
    'erweiterungen/antwort.js': beispiel('antwort.js'),
    'erweiterungen/nachtpause.js': beispiel('nachtpause.js'),
    'erweiterungen/knopf.js': beispiel('knopf.js'),
    'servers.json': { version: 1, defaultServer: { autoChatTemplate: [] }, servers: [{ id: 'lobby', name: 'Lobby', host: 'lobby.test', javaPort: 25570, bedrockPort: null, autoChatTemplate: [] }] },
    'verbindungen.json': { version: 1, connections: [{ username: 'alpha', server: 'lobby', everJoined: true }] },
  },
  env: { NACHTPAUSE_ACCOUNTS: 'alpha', NACHTPAUSE_VON: '02:00', NACHTPAUSE_BIS: '02:03' },
  async run (t) {
    t.chk('Erweiterung geladen', t.logEnthaelt(/Erweiterung geladen: test\.js/))
    t.chk('Kaputte Erweiterung: nur Fehlermeldung', t.logEnthaelt(/Erweiterung kaputt\.js konnte nicht geladen werden/))
    await t.warteBis(() => t.java('alpha'), 20000)
    let r = await t.api('GET', '/api/test-ext')
    t.chk('Offline erkannt', r.data.online === false)
    t.java('alpha').einloggen()
    await t.warte(1000)
    r = await t.api('GET', '/api/test-ext')
    t.chk('Online erkannt, Accounts, Discord-Teile', r.data.online === true && r.data.accounts.join() === 'alpha,.bedrock' && r.data.hatDiscord && r.data.hatRollen && r.data.farben.includes('danger'), r.data)
    r = await t.api('POST', '/api/test-ext/senden', { account: 'alpha', text: '/p mute x' })
    t.chk('Senden über einen Account', r.data.ok === true && t.java('alpha').gesendet.includes('/p mute x'), r.data)
    r = await t.api('POST', '/api/test-ext/senden', { account: '.bedrock', text: 'x' })
    t.chk('Senden über nicht verbundenen Account: Fehler statt Absturz', r.data.ok === false)
    const skript = await t.api('GET', '/erweiterungen/admin.js')
    t.chk('Verwaltungs-Skript für den Owner', /__testExt/.test(skript.data))
    await t.api('POST', '/api/users', { username: 'toni', password: 'geheim123', role: 'admin', allowedAccounts: [] })
    t.chk('...nicht für Admins', (await t.api('GET', '/erweiterungen/admin.js', undefined, 'toni')).data === '')
    const b = t.discord.befehl('!list', { kanal: 'EXTRA' })
    await t.warte(500)
    t.chk('Freigegebener Kanal nimmt Befehle an', b.antworten.length === 1)
    const b2 = t.discord.befehl('!list', { kanal: 'FREMD' })
    await t.warte(500)
    t.chk('Fremder Kanal nicht', b2.antworten.length === 0)

    // ---------- Laden ----------
    t.chk('Zu neue Erweiterung: klare Meldung', t.logEnthaelt(/Erweiterung zukunft\.js konnte nicht geladen werden.*braucht Version 99/))
    t.chk('Datei ohne Funktion: klare Meldung', t.logEnthaelt(/Erweiterung leer\.js konnte nicht geladen werden.*exportiert keine Funktion/))
    t.chk('"_" davor = ausgeschaltet', !t.logEnthaelt(/_aus\.js/))
    const neu = async () => (await t.api('GET', '/api/test-neu')).data
    const d = await neu()
    t.chk('Alles aus ERWEITERUNGEN.md ist da', VERSPROCHEN.every((f) => d.felder.includes(f)) && d.name === 'neu', VERSPROCHEN.filter((f) => !d.felder.includes(f)))
    const doku = fs.readFileSync(path.join(__dirname, '../../ERWEITERUNGEN.md'), 'utf8')
    t.chk('Alles in ERWEITERUNGEN.md beschrieben', d.felder.every((f) => new RegExp('`' + f + '[`(]').test(doku)), d.felder.filter((f) => !new RegExp('`' + f + '[`(]').test(doku)))

    // ---------- Chat aller Server, Beispiel antwort.js ----------
    const lobby = () => t.javaBots.filter((x) => x.opts.host === 'lobby.test').pop()
    const lobbyStatus = async () => (await t.liste()).find((a) => a.username === 'alpha').connections[0].status
    await t.alleEinloggenBis(async () => (await lobbyStatus()) === 'online' && (await t.status('alpha')) === 'online', 200000)
    lobby().chatEmpfangen('Bob: !hallo aus der Lobby')
    await t.warteBis(async () => (await neu()).alle.some((e) => /Lobby/.test(e.text)), 5000)
    const c = await neu()
    const zeile = c.alle.find((e) => /aus der Lobby/.test(e.text))
    t.chk('Chat vom weiteren Server nur mit alleServer', zeile && zeile.account === 'alpha' && zeile.server === 'lobby' && !c.standard.some((e) => /aus der Lobby/.test(e.text)), c)
    t.chk('Beispiel antwort.js antwortet auf demselben Server', lobby().gesendet.includes('Hallo zurück!') && !t.javaBots.some((x) => x.opts.host !== 'lobby.test' && x.gesendet.includes('Hallo zurück!')))
    const std = t.javaBots.filter((x) => x.opts.host !== 'lobby.test' && x.username === 'alpha').pop()
    std.chatEmpfangen('Eve: normaler Chat')
    t.chk('Standardserver: beide bekommen ihn', await t.warteBis(async () => { const x = await neu(); return x.alle.some((e) => /normaler Chat/.test(e.text)) && x.standard.some((e) => /normaler Chat/.test(e.text)) }, 5000))
    t.chk('Fehler in async-Funktion abgefangen', t.logEnthaelt(/Erweiterung \(Chat\) Fehler: async kaputt/))

    // ---------- Starten / Stoppen ----------
    const ruf = async (was, name, server) => (await t.api('POST', '/api/test-neu', { was, name, server })).data
    t.chk('stopAccount auf einem weiteren Server', (await ruf('stopAccount', 'alpha', 'lobby')).ok && (await lobbyStatus()) === 'gestoppt' && (await t.status('alpha')) === 'online')
    t.chk('startAccount', (await ruf('startAccount', 'alpha', 'lobby')).ok && (await lobbyStatus()) !== 'gestoppt')
    t.chk('Unbekannter Account: Fehler statt Absturz', (await ruf('startAccount', 'niemand')).ok === false && (await ruf('stopAccount')).ok === false)
    const audit = (await t.api('GET', '/api/audit')).data.entries
    t.chk('Protokoll nennt die Erweiterung', audit.some((e) => e.who === 'Erweiterung neu' && e.action === 'Gestoppt' && e.target === 'alpha@lobby'))

    // ---------- Beispiel knopf.js ----------
    r = await t.api('POST', '/api/ext/knopf/senden', { text: 'an alle' })
    t.chk('Beispiel knopf.js sendet', r.data.anzahl >= 1 && std.gesendet.includes('an alle'), r.data)
    t.chk('...nur für den Owner', (await t.api('POST', '/api/ext/knopf/senden', { text: 'x' }, 'toni')).status === 403)
    let chromium
    try { ({ chromium } = require('playwright')) } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)') }
    if (chromium) {
      const zr = Math.max(1, Number(process.env.TEST_ZEITRAFFER || 40))
      const base = `http://127.0.0.1:${process.env.PORT}`
      const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
      const browser = await chromium.launch()
      const ctx = await browser.newContext()
      await ctx.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctx.newPage()
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/admin`)
      await p.fill('#extKnopf input', 'aus der Karte', { timeout: 8000 * zr })
      await p.click('#extKnopf button')
      t.chk('Beispiel knopf.js: Karte in der Verwaltung geht', await p.waitForFunction(() => /Gesendet über/.test(document.querySelector('#extKnopf span').textContent), null, { timeout: 5000 * zr }).then(() => true, () => false) && std.gesendet.includes('aus der Karte'))
      await browser.close()
    }

    // ---------- Beispiel nachtpause.js ----------
    const nacht = new Date(t.zeit.jetzt()); nacht.setDate(nacht.getDate() + 1); nacht.setHours(1, 59, 30, 0)
    t.zeit.setze(nacht)
    t.chk('Beispiel nachtpause.js stoppt', await t.warteBis(async () => (await t.status('alpha')) === 'gestoppt', 120000))
    t.chk('...und startet wieder', await t.warteBis(async () => (await t.status('alpha')) !== 'gestoppt', 300000))
  },
}
