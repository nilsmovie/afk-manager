// Dashboard-Nutzer (Rolle user) mit einer Discord-Nutzer-ID oder Rollen-ID verknüpfen: Wer im Discord
// diese ID bzw. Rolle hat, darf genau die Accounts dieses Nutzers im Bot-Kanal bedienen (!start, !stop,
// !mc, !list, Start-Knopf) - nicht mehr. Volle Rechte bleiben bei DISCORD_ALLOWED_ROLE_IDS.
const MAX = '123456789012345678' // Discord-Nutzer-ID von "max"
const ROLLE = '223456789012345678' // Discord-Rolle des Teams
const FREMD = '323456789012345678' // irgendein Discord-Mitglied

module.exports = {
  name: 'Discord: Nutzer mit Discord-ID oder Rolle verknüpfen',
  env: { DISCORD_ALLOWED_ROLE_IDS: 'MOD' },
  accounts: [{ username: 'alpha', preferredChatSource: true }, { username: 'bravo' }, { username: 'charlie' }],
  async run (t) {
    for (const n of ['alpha', 'bravo', 'charlie']) {
      await t.warteBis(() => t.java(n), 20000)
      t.java(n).einloggen()
    }
    t.chk('Alle online', await t.warteBis(async () => (await t.liste()).every((a) => a.status === 'online'), 20000))

    // ---------- Verwaltung (API) ----------
    let r = await t.api('POST', '/api/users', { username: 'max', password: 'geheim123', role: 'user', allowedAccounts: ['alpha'], discordUserIds: 'abc' })
    t.chk('Keine Ziffern -> abgelehnt', r.status === 400 && /keine Discord-ID/.test(r.data.error), r)
    r = await t.api('POST', '/api/users', { username: 'max', password: 'geheim123', role: 'user', allowedAccounts: ['alpha'], discordUserIds: Array.from({ length: 11 }, (_, i) => `1234567890123456${10 + i}`) })
    t.chk('Mehr als 10 -> abgelehnt', r.status === 400 && /höchstens/.test(r.data.error), r)
    r = await t.api('POST', '/api/users', { username: 'max', password: 'geheim123', role: 'user', allowedAccounts: ['alpha'], discordUserIds: ` ${MAX}, ${MAX} ` })
    t.chk('Anlegen mit Discord-Nutzer-ID (Text, doppelt, Leerzeichen)', r.status === 200 && JSON.stringify(r.data.discordUserIds) === JSON.stringify([MAX]), r)
    r = await t.api('POST', '/api/users', { username: 'team', password: 'geheim123', role: 'user', allowedAccounts: ['bravo', 'charlie'], discordRoleIds: [ROLLE] })
    t.chk('Anlegen mit Discord-Rollen-ID', r.status === 200 && JSON.stringify(r.data.discordRoleIds) === JSON.stringify([ROLLE]), r)
    r = await t.api('POST', '/api/users', { username: 'chef', password: 'geheim123', role: 'admin', discordUserIds: [FREMD] })
    let liste = (await t.api('GET', '/api/users')).data
    const u = (n) => liste.find((x) => x.username === n)
    t.chk('Admins bekommen keine Verknüpfung (haben ihre Rechte über die Rollen)', r.status === 200 && u('chef') && u('chef').discordUserIds.length === 0, u('chef'))
    t.chk('Liste zeigt die Verknüpfungen', u('max').discordUserIds[0] === MAX && u('team').discordRoleIds[0] === ROLLE)
    t.chk('Gespeichert in users.json', t.datei('users.json').some((x) => x.username === 'max' && x.discordUserIds[0] === MAX))
    const audit0 = (await t.api('GET', '/api/audit')).data.entries
    t.chk('Protokoll: Anlegen mit Discord-ID', audit0.some((e) => e.action === 'Benutzer angelegt' && e.target === 'max' && new RegExp(`Discord: Nutzer ${MAX}`).test(e.detail || '')))

    // ---------- Discord: über die Nutzer-ID ----------
    const alsMax = { rollen: false, id: MAX, autor: 'max_dc' }
    let b = t.discord.befehl('!stop alpha', alsMax)
    await t.warte(800)
    t.chk('Verknüpft (Nutzer-ID): eigenen Account stoppen', (await t.status('alpha')) === 'gestoppt' && b.reaktionen.includes('✅'), b)
    b = t.discord.befehl('!stop bravo', alsMax)
    await t.warte(800)
    t.chk('Fremden Account stoppen -> abgelehnt, nur eigene Accounts im Hinweis', (await t.status('bravo')) === 'online' && /darfst du nicht bedienen/.test(b.antworten[0] || '') && /Deine Accounts: alpha/.test(b.antworten[0] || '') && !/bravo, charlie|charlie/.test(b.antworten[0] || ''), b.antworten)
    const nAlpha = t.javaAlle('alpha').length
    b = t.discord.befehl('!start alpha', alsMax)
    t.chk('Eigenen Account starten', await t.warteBis(() => t.javaAlle('alpha').length === nAlpha + 1, 5000))
    t.java('alpha').einloggen()
    await t.warteBis(async () => (await t.status('alpha')) === 'online', 10000)
    b = t.discord.befehl('!mc alpha hallo aus discord', alsMax)
    await t.warte(800)
    t.chk('Über den eigenen Account schreiben', t.java('alpha').gesendet.includes('hallo aus discord') && b.reaktionen.includes('✅'), t.java('alpha').gesendet)
    b = t.discord.befehl('!mc bravo hallo', alsMax)
    await t.warte(800)
    t.chk('Über fremden Account schreiben -> abgelehnt', !t.java('bravo').gesendet.includes('hallo') && /darfst du nicht schreiben/.test(b.antworten[0] || ''), b.antworten)
    for (const cmd of ['!rename alpha alpha2', '!add delta', '!primary alpha']) {
      b = t.discord.befehl(cmd, alsMax)
      await t.warte(500)
      t.chk(`${cmd.split(' ')[0]} -> nicht erlaubt`, /Das darfst du nicht/.test(b.antworten[0] || ''), b.antworten)
    }
    t.chk('...und nichts geändert', !t.datei('accounts.json').some((a) => a.username === 'delta' || a.username === 'alpha2'))
    b = t.discord.befehl('!list', alsMax)
    await t.warte(500)
    t.chk('!list erlaubt (holt die Übersicht nach unten)', !b.antworten.some((x) => /darfst|Berechtigung/.test(x)), b.antworten)

    // ---------- Discord: über die Rolle ----------
    const alsTeam = { rollen: [ROLLE], id: FREMD, autor: 'teamler' }
    b = t.discord.befehl('!stop all', alsTeam)
    await t.warte(1000)
    t.chk('Verknüpft (Rolle): "!stop all" stoppt nur die eigenen Accounts', (await t.status('bravo')) === 'gestoppt' && (await t.status('charlie')) === 'gestoppt' && (await t.status('alpha')) === 'online')
    b = t.discord.befehl('!stop alpha', alsTeam)
    await t.warte(800)
    t.chk('Rolle: fremder Account -> abgelehnt', (await t.status('alpha')) === 'online' && /darfst du nicht/.test(b.antworten[0] || ''), b.antworten)
    b = t.discord.befehl('!start bravo', { rollen: ['999999999999999999'], id: FREMD })
    await t.warte(800)
    t.chk('Andere Rolle, keine Verknüpfung -> keine Berechtigung (wie bisher)', /keine Berechtigung/.test(b.antworten[0] || ''), b.antworten)

    // ---------- Start-Knopf (z.B. bei "anderswo eingeloggt") ----------
    const msg = { id: 'knopf1', channelId: 'BEFEHLE', content: 'charlie ist anderswo eingeloggt' }
    const nCharlie = t.javaAlle('charlie').length
    let a = t.discord.knopf('start_charlie', msg, alsMax)
    await t.warte(800)
    t.chk('Start-Knopf für fremden Account -> abgelehnt', t.javaAlle('charlie').length === nCharlie && a.some((x) => /keine Berechtigung/.test(JSON.stringify(x))), a)
    a = t.discord.knopf('start_charlie', msg, alsTeam)
    t.chk('Start-Knopf für eigenen Account -> startet', await t.warteBis(() => t.javaAlle('charlie').length === nCharlie + 1, 5000), a)
    t.java('charlie').einloggen()

    // ---------- Volle Rechte unverändert ----------
    b = t.discord.befehl('!stop charlie', { rollen: ['MOD'], id: FREMD })
    await t.warte(800)
    t.chk('Mit erlaubter Rolle: alles wie bisher', (await t.status('charlie')) === 'gestoppt' && b.reaktionen.includes('✅'))

    // ---------- Protokoll ----------
    const audit = (await t.api('GET', '/api/audit')).data.entries
    t.chk('Protokoll: Aktion mit Dashboard-Nutzer', audit.some((e) => e.src === 'discord' && e.action === 'Gestoppt' && e.target === 'alpha' && /als Dashboard-Nutzer „max“/.test(e.detail || '')) &&
      audit.some((e) => e.action === 'Gestartet (Knopf)' && e.target === 'charlie' && /„team“/.test(e.detail || '')), audit.slice(0, 12).map((e) => `${e.action} ${e.target || ''}: ${e.detail || ''}`))
    t.chk('Protokoll: Abgelehntes', audit.some((e) => e.action === 'Befehl abgelehnt (nur eigene Accounts)') && audit.some((e) => e.action === 'Befehl abgelehnt (nicht der eigene Account)' && e.target === 'bravo'))

    // ---------- Ändern ----------
    r = await t.api('PUT', '/api/users/max', { discordUserIds: '' })
    t.chk('Verknüpfung entfernen', r.status === 200 && r.data.discordUserIds.length === 0, r)
    b = t.discord.befehl('!stop alpha', alsMax)
    await t.warte(800)
    t.chk('Danach: keine Berechtigung mehr', (await t.status('alpha')) === 'online' && /keine Berechtigung/.test(b.antworten[0] || ''), b.antworten)
    r = await t.api('PUT', '/api/users/max', { discordUserIds: `${MAX} 1` })
    t.chk('Ändern mit ungültiger ID -> abgelehnt, nichts geändert', r.status === 400 && (await t.api('GET', '/api/users')).data.find((x) => x.username === 'max').discordUserIds.length === 0, r)
    await t.api('PUT', '/api/users/max', { discordUserIds: [MAX] })
    t.chk('Admin darf User-Verknüpfungen ändern', (await t.api('PUT', '/api/users/team', { discordRoleIds: [ROLLE, FREMD] }, 'chef')).status === 200)
    t.chk('User darf keine Benutzer ändern', (await t.api('PUT', '/api/users/team', { discordRoleIds: [] }, 'max')).status === 403)
    r = await t.api('PUT', '/api/users/team', { role: 'admin' })
    liste = (await t.api('GET', '/api/users')).data
    t.chk('Wird der Nutzer Admin: Verknüpfung weg', r.status === 200 && u('team').discordRoleIds.length === 0 && !t.datei('users.json').find((x) => x.username === 'team').discordRoleIds, u('team'))
    const audit2 = (await t.api('GET', '/api/audit')).data.entries
    t.chk('Protokoll: Änderungen', audit2.some((e) => e.action === 'Benutzer geändert' && e.target === 'max' && /Discord-Nutzer: \(keine\)/.test(e.detail || '')) && audit2.some((e) => e.action === 'Benutzer geändert' && e.target === 'team' && /Discord-Verknüpfung entfernt/.test(e.detail || '')))

    // ---------- Verwaltung im Browser ----------
    let playwright
    try { playwright = require('playwright') } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
    const browser = await playwright.chromium.launch()
    const base = `http://127.0.0.1:${process.env.PORT}`
    const shot = process.env.TEST_SCREENSHOTS
    for (const [breite, mobil] of [[1280, false], [390, true]]) {
      const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
      const ctx = await browser.newContext({ viewport: { width: breite, height: 1400 }, isMobile: mobil, hasTouch: mobil })
      await ctx.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctx.newPage()
      const fehler = []
      p.on('pageerror', (err) => fehler.push(err.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/admin`)
      await p.waitForSelector('#newUserName')
      const ww = `(${breite}px)`
      t.chk(`Browser ${ww}: Felder beim Anlegen (Rolle User)`, await p.isVisible('#newUserDiscordUsers') && await p.isVisible('#newUserDiscordRoles'))
      await p.selectOption('#newUserRole', 'admin')
      t.chk(`Browser ${ww}: bei Admin ausgeblendet`, !(await p.isVisible('#newUserDiscordUsers')))
      await p.selectOption('#newUserRole', 'user')
      const name = `dc${breite}`
      await p.fill('#newUserName', name)
      await p.fill('#newUserPassword', 'geheim12345')
      await p.fill('#newUserDiscordUsers', MAX)
      await p.fill('#newUserDiscordRoles', `${ROLLE}, ${FREMD}`)
      await p.click('button:has-text("+ Benutzer anlegen")')
      await t.warteBis(() => p.locator('.user-row .user-name', { hasText: name }).count().then((n) => n === 1), 10000)
      let neu = (await t.api('GET', '/api/users')).data.find((x) => x.username === name)
      t.chk(`Browser ${ww}: angelegt mit Nutzer- und Rollen-IDs`, neu && neu.discordUserIds[0] === MAX && neu.discordRoleIds.join() === `${ROLLE},${FREMD}`, neu)
      const zeile = p.locator('.user-row', { has: p.locator('.user-name', { hasText: name }) })
      t.chk(`Browser ${ww}: Liste zeigt "Discord: Nutzer …, Rolle …"`, /Discord: Nutzer 123456789012345678, Rolle 223456789012345678/.test(await zeile.textContent()))
      await zeile.locator('button:has-text("Bearbeiten")').click()
      t.chk(`Browser ${ww}: Bearbeiten vorausgefüllt`, (await p.inputValue(`#editDiscordUsers-${name}`)) === MAX)
      await p.fill(`#editDiscordUsers-${name}`, 'falsch')
      await zeile.locator('button:has-text("Speichern")').click()
      t.chk(`Browser ${ww}: ungültige ID -> Fehlermeldung`, await t.warteBis(() => p.textContent(`#editError-${name}`).then((x) => /keine Discord-ID/.test(x)), 5000))
      await p.fill(`#editDiscordUsers-${name}`, '')
      await zeile.locator('button:has-text("Speichern")').click()
      await t.warteBis(async () => (await t.api('GET', '/api/users')).data.find((x) => x.username === name).discordUserIds.length === 0, 5000)
      neu = (await t.api('GET', '/api/users')).data.find((x) => x.username === name)
      t.chk(`Browser ${ww}: Nutzer-ID entfernt, Rollen bleiben`, neu.discordUserIds.length === 0 && neu.discordRoleIds.length === 2, neu)
      t.chk(`Browser ${ww}: kein seitliches Scrollen`, (await p.evaluate(() => document.documentElement.scrollWidth)) <= breite)
      if (shot) await p.screenshot({ path: `${shot}/discord-verknuepfung-${breite}.png`, fullPage: true })
      t.chk(`Browser ${ww}: keine Fehler auf der Seite`, fehler.length === 0, fehler)
      await ctx.close()
    }
    await browser.close()
  },
}
