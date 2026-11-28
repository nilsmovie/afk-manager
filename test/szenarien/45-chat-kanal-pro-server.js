// Pro Server optional ein eigener Discord-Kanal für den Chat (Verwaltung -> Bearbeiten):
// weitere Server bekommen ihren Chat dann nach Discord (sonst nur im Dashboard), der
// Standardserver kann vom Kanal aus der .env abweichen. Nur über den Bot - kann er dort nicht
// schreiben, landet nichts im falschen Kanal. Teilen sich Server einen Kanal, steht der Server
// vorne dran. Prüfungen, Hinweis bei falschem Kanal, Rechte, Protokoll, bleibt nach Neustart.
const K_LOBBY = '111111111111111111'
const K_STD = '222222222222222222'
const K_KAPUTT = '333333333333333333'
module.exports = {
  name: 'Discord-Chat-Kanal pro Server',
  phasen: 2,
  accounts: [{ username: 'alpha', everJoined: true }],
  dateien: {
    'servers.json': { version: 1, defaultServer: { autoChatTemplate: [] }, servers: [
      { id: 'lobby', name: 'Lobby', host: 'lobby.test', javaPort: 25570, bedrockPort: null, autoChatTemplate: [] },
      { id: 'event', name: 'Event', host: 'event.test', javaPort: 25565, bedrockPort: null, autoChatTemplate: [] },
    ] },
    'verbindungen.json': { version: 1, connections: [
      { username: 'alpha', server: 'lobby', everJoined: true, autoChat: [] },
      { username: 'alpha', server: 'event', everJoined: true, autoChat: [] },
    ] },
  },
  async run (t) {
    const bot = (host) => t.javaBots.filter((b) => b.opts.host === host && b.username === 'alpha' && !b.beendet).slice(-1)[0]
    let nr = 0
    const sag = (host) => { const text = `Spieler${++nr}: hallo ${host} ${nr}`; bot(host).chatEmpfangen(text, { text }); return `hallo ${host} ${nr}` }
    const kanal = (id) => t.discord.nachrichten(id).map(t.discord.text).join('\n')
    const ueberall = () => ['CHAT', 'MELDUNGEN', K_LOBBY, K_STD, K_KAPUTT].map(kanal).join('\n')
    const kommtAn = (id, text) => t.warteBis(() => kanal(id).includes(text), 10000)
    const alleOnline = async () => (await t.liste()).every((a) => a.status === 'online' && (a.connections || []).every((c) => c.status === 'online'))
    const put = (id, body, als) => t.api('PUT', `/api/servers/${id}`, body, als)

    if (t.PHASE === 2) {
      t.chk('Neustart: Kanal bleibt in servers.json', t.datei('servers.json').servers.find((s) => s.id === 'lobby').chatChannelId === K_LOBBY)
      t.chk('Neustart: alle online', await t.alleEinloggenBis(alleOnline, 200000))
      const x = sag('lobby.test')
      t.chk('Neustart: Lobby-Chat geht weiter in seinen Kanal', await kommtAn(K_LOBBY, x), kanal(K_LOBBY).slice(-300))
      return
    }

    t.chk('Start: alle online', await t.alleEinloggenBis(alleOnline, 200000))
    await t.warte(3000)

    // Vorher: Standardserver -> CHAT (.env), Lobby nur im Dashboard
    let a = sag('mc.test')
    let b = sag('lobby.test')
    t.chk('Standardserver-Chat wie bisher im Kanal aus der .env', await kommtAn('CHAT', a))
    await t.warte(5000)
    t.chk('Lobby ohne Kanal: nicht in Discord', !ueberall().includes(b))

    // Prüfungen, Rechte
    await t.api('POST', '/api/users', { username: 'paul', password: 'geheim123', role: 'user', allowedAccounts: ['alpha'] })
    t.chk('User darf keinen Kanal eintragen', (await put('lobby', { chatChannelId: K_LOBBY }, 'paul')).status === 403)
    for (const [wert, name] of [['abc', 'Buchstaben'], ['123', 'zu kurz'], ['1'.repeat(23), 'zu lang'], [123456789012345678, 'Zahl statt Text'], ['<script>', 'HTML']]) {
      const r = await put('lobby', { chatChannelId: wert })
      t.chk(`Abgelehnt: ${name}`, r.status === 400 && /Kanal-ID/.test(r.data.error || ''), r.data)
    }
    t.chk('Abgelehnt: nichts gespeichert', !t.datei('servers.json').servers.find((s) => s.id === 'lobby').chatChannelId)

    // Lobby bekommt einen Kanal
    let r = await put('lobby', { chatChannelId: ` ${K_LOBBY} ` })
    t.chk('Lobby: Kanal gespeichert (ohne Hinweis)', r.status === 200 && r.data.server.chatChannelId === K_LOBBY && !r.data.warning, r.data)
    t.chk('servers.json: Kanal steht drin, Rest unverändert', (() => { const s = t.datei('servers.json').servers.find((x) => x.id === 'lobby'); return s.chatChannelId === K_LOBBY && s.host === 'lobby.test' && s.name === 'Lobby' })())
    b = sag('lobby.test')
    t.chk('Lobby-Chat kommt in seinen Kanal', await kommtAn(K_LOBBY, b), kanal(K_LOBBY))
    t.chk('...nicht in den Chat-Kanal des Standardservers', !kanal('CHAT').includes(b))
    t.chk('...ohne Servername davor (Kanal gehört nur der Lobby)', !/\*\*Lobby\*\*/.test(kanal(K_LOBBY)), kanal(K_LOBBY))
    const c = sag('event.test')
    await t.warte(5000)
    t.chk('Event ohne Kanal: weiter nicht in Discord', !ueberall().includes(c))
    a = sag('mc.test')
    t.chk('Standardserver weiter im .env-Kanal', await kommtAn('CHAT', a) && !kanal(K_LOBBY).includes(a))

    // Zwei Server teilen sich einen Kanal -> Servername vorne dran
    r = await put('event', { chatChannelId: K_LOBBY })
    t.chk('Event: gleicher Kanal wie Lobby', r.status === 200)
    const d = sag('event.test')
    const e = sag('lobby.test')
    t.chk('Geteilter Kanal: Servername vor der Zeile', await t.warteBis(() => /\*\*Event\*\* `\[[^\]]+\]` `Spieler\d+`: hallo event\.test/.test(kanal(K_LOBBY)) && /\*\*Lobby\*\* `\[[^\]]+\]` `Spieler\d+`: hallo lobby\.test/.test(kanal(K_LOBBY)), 10000), kanal(K_LOBBY).slice(-400))
    void d; void e

    // Standardserver: eigener Kanal statt .env, dann wieder leer
    r = await put('standard', { chatChannelId: K_STD })
    t.chk('Standardserver: eigener Kanal', r.status === 200 && r.data.server.chatChannelId === K_STD && t.datei('servers.json').defaultServer.chatChannelId === K_STD, r.data)
    a = sag('mc.test')
    t.chk('Standardserver-Chat im neuen Kanal, nicht mehr im .env-Kanal', await kommtAn(K_STD, a) && !kanal('CHAT').includes(a))
    r = await put('standard', { chatChannelId: '' })
    t.chk('Standardserver: Kanal geleert', r.status === 200 && r.data.server.chatChannelId === '' && !('chatChannelId' in t.datei('servers.json').defaultServer))
    a = sag('mc.test')
    t.chk('...wieder im Kanal aus der .env', await kommtAn('CHAT', a))

    // Kanal, in den der Bot nicht darf: Hinweis, und nichts landet woanders
    t.discord.kaputt(K_KAPUTT)
    r = await put('event', { chatChannelId: K_KAPUTT })
    t.chk('Falscher Kanal: gespeichert mit Hinweis', r.status === 200 && /findet diesen Kanal nicht/.test(r.data.warning || ''), r.data)
    const f = sag('event.test')
    await t.warte(8000)
    t.chk('Falscher Kanal: Zeile landet nirgends sonst (auch nicht bei den Meldungen)', !ueberall().includes(f))
    t.chk('Log: Hinweis auf die Rechte im Chat-Kanal', t.logEnthaelt(/Bot kann nicht in den Chat-Kanal 333333333333333333 schreiben \(Missing Access\) - der Chat dorthin pausiert 10 Minuten/))
    t.discord.kaputt(K_KAPUTT, false)
    r = await put('event', { chatChannelId: '' })
    t.chk('Event: Kanal wieder weg', r.status === 200 && !t.datei('servers.json').servers.find((s) => s.id === 'event').chatChannelId)

    // Protokoll
    const log = (await t.api('GET', '/api/audit')).data.entries
    t.chk('Protokoll: Chat-Kanal', log.some((x) => x.action === 'Server geändert' && /Chat-Kanal – → 111111111111111111/.test(x.detail)) && log.some((x) => /Chat-Kanal 222222222222222222 → –/.test(x.detail)), log.slice(0, 5).map((x) => x.detail))

    // Verwaltung im Browser
    let chromium
    try { ({ chromium } = require('playwright')) } catch (_) { chromium = null }
    if (chromium) {
      const browser = await chromium.launch()
      const res = await fetch(`http://127.0.0.1:${process.env.PORT}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
      const ctx = await browser.newContext({ viewport: { width: 390, height: 1400 } })
      await ctx.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctx.newPage()
      const fehler = []
      p.on('pageerror', (err) => fehler.push(err.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`http://127.0.0.1:${process.env.PORT}/admin`)
      await p.waitForSelector('#serverList .user-row')
      const std = p.locator('#serverList .user-row', { hasText: 'Standardserver' })
      await std.locator('button', { hasText: 'Bearbeiten' }).click()
      const stdFeld = std.locator('input[id^="srvEditChat-"]')
      t.chk('Verwaltung: Standardserver hat das Feld, Hinweis auf den .env-Kanal', (await stdFeld.inputValue()) === '' && /aus der \.env \(CHAT\)/.test(await std.textContent()))
      const ev = p.locator('#serverList .user-row', { hasText: 'Event' })
      await ev.locator('button', { hasText: 'Bearbeiten' }).click()
      await ev.locator('input[id^="srvEditChat-"]').fill(K_KAPUTT)
      t.discord.kaputt(K_KAPUTT)
      await ev.locator('button', { hasText: 'Speichern' }).click()
      t.chk('Verwaltung: Hinweis wird angezeigt', await p.waitForFunction(() => [...document.querySelectorAll('.warn-msg')].some((e) => /findet diesen Kanal nicht/.test(e.textContent)), null, { timeout: 8000 * 40 }).then(() => true, () => false))
      t.chk('Verwaltung: gespeichert', t.datei('servers.json').servers.find((s) => s.id === 'event').chatChannelId === K_KAPUTT)
      t.chk('Verwaltung: Liste zeigt den Kanal', /Chat in Discord-Kanal 333333333333333333/.test(await p.locator('#serverList .user-row', { hasText: 'Event' }).textContent()))
      t.discord.kaputt(K_KAPUTT, false)
      const lob = p.locator('#serverList .user-row', { hasText: 'Lobby' })
      await lob.locator('button', { hasText: 'Bearbeiten' }).click()
      await lob.locator('input[id^="srvEditChat-"]').fill('kein-kanal')
      await lob.locator('button', { hasText: 'Speichern' }).click()
      t.chk('Verwaltung: Fehler bei ungültiger ID', await p.waitForFunction(() => [...document.querySelectorAll('.error-msg')].some((e) => /Kanal-ID/.test(e.textContent)), null, { timeout: 5000 * 40 }).then(() => true, () => false))
      t.chk('Verwaltung: keine JS-Fehler', fehler.length === 0, fehler)
      await browser.close()
      await put('event', { chatChannelId: '' })
    } else {
      console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)')
    }
    await t.warte(65 * 1000)
  },
}
