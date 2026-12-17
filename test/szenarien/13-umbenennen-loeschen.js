// Name bei Minecraft geändert: der Manager benennt den Account beim nächsten Login selbst um
// (kurz trennen, umbenennen, neu verbinden) und nimmt alle Zustände mit (Statistik, Auto-Chat,
// Rechte, Login). Danach: Löschen eines laufenden Accounts.
module.exports = {
  name: 'Automatisch umbenennen und Löschen',
  accounts: [{ username: 'alpha' }, { username: 'bravo' }, { username: 'charlie' }, { username: '.delta' }],
  async run (t) {
    for (const n of ['alpha', 'bravo', 'charlie']) {
      await t.warteBis(() => t.java(n), 30000)
      t.java(n).angemeldet() // Name bei Minecraft = Name in der Liste -> nichts passiert
      t.java(n).einloggen()
    }
    t.chk('Bedrock: Login-Speicher über den festen Schlüssel', await t.warteBis(() => t.bedrock('delta'), 60000))
    t.bedrock('delta').angemeldet('Delta') // nur andere Groß-/Kleinschreibung -> bleibt
    t.bedrock('delta').spawn()
    await t.api('POST', '/api/users', { username: 'paul', password: 'geheim123', role: 'user', allowedAccounts: ['bravo', 'charlie'] })
    await t.api('POST', '/api/accounts/bravo/autochat', { text: '/afk', delaySeconds: 1 })
    await t.warte(10 * 60 * 1000)
    const vorher = (await t.liste()).find((a) => a.username === 'bravo').uptimeMs
    t.chk('Online-Zeit läuft', vorher >= 9 * 60 * 1000, vorher)
    t.chk('Gleicher Name: nichts umbenannt', (await t.liste()).map((a) => a.username).join() === 'alpha,bravo,charlie,.delta' &&
      t.javaAlle('alpha').length === 1 && t.bedrockAlle('delta').length === 1, (await t.liste()).map((a) => a.username))

    // ---- bravo heißt bei Minecraft jetzt bravo2 ----
    await t.api('POST', '/api/stop/bravo')
    await t.api('POST', '/api/start/bravo')
    t.chk('bravo verbindet neu', await t.warteBis(() => t.javaAlle('bravo').length === 2, 30000))
    const alterBot = t.java('bravo')
    alterBot.angemeldet('bravo2')
    alterBot.einloggen()
    await t.warte(5000)
    t.chk('Erst einmal online lassen', !alterBot.beendet && (await t.liste()).some((a) => a.username === 'bravo'))
    t.chk('Kurz danach: getrennt und umbenannt', await t.warteBis(async () => (await t.liste()).some((a) => a.username === 'bravo2'), 30000))
    t.chk('...der alte Bot wurde getrennt', alterBot.beendet)
    const neu = (await t.liste()).find((a) => a.username === 'bravo2')
    t.chk('Online-Zeit zieht mit um', neu && neu.uptimeMs >= vorher, neu)
    t.chk('Kein alter Eintrag mehr', !(await t.liste()).some((a) => a.username === 'bravo'))
    t.chk('Rechte ziehen mit um', (await t.liste('paul')).map((a) => a.username).sort().join() === 'bravo2,charlie', await t.liste('paul'))
    const accB = t.datei('accounts.json').find((a) => a.username === 'bravo2')
    t.chk('Gespeicherter Login bleibt, nicht als gestoppt gemerkt', accB && accB.authCacheId === 'bravo' && !accB.stopped, accB)
    t.chk('Log: umbenannt mit Grund', t.logEnthaelt(/\[bravo2\] --- Account umbenannt von bravo zu bravo2 \(Name bei Minecraft geändert\) ---/))
    t.chk('Discord: "heißt jetzt"', await t.warteBis(() => t.discord.nachrichten('MELDUNGEN').map(t.discord.text).some((m) => /bravo heißt jetzt bravo2/.test(m)), 5000))
    const audit1 = (await t.api('GET', '/api/audit')).data.entries
    t.chk('Protokoll: automatisch umbenannt', audit1.some((e) => e.src === 'system' && e.action === 'Account automatisch umbenannt' && e.target === 'bravo' && /bravo2/.test(e.detail)), audit1.slice(0, 3))
    t.chk('Verbindet sich von selbst neu (alter Login-Speicher)', await t.warteBis(() => t.javaAlle('bravo').length === 3, 30000))
    t.java('bravo').angemeldet('bravo2')
    t.java('bravo').einloggen()
    await t.warte(3000)
    t.chk('Wieder online unter neuem Namen', (await t.status('bravo2')) === 'online', await t.status('bravo2'))
    t.chk('Auto-Chat bleibt', t.java('bravo').gesendet.includes('/afk'), t.java('bravo').gesendet)
    await t.warte(30000)
    t.chk('Nur einmal umbenannt, kein weiterer Neustart', t.javaAlle('bravo').length === 3 && !t.java('bravo').beendet)

    // ---- Name schon vergeben: nicht umbenennen, einmal warnen ----
    const m0 = t.discord.nachrichten('MELDUNGEN').length
    for (let i = 0; i < 2; i++) {
      await t.api('POST', '/api/stop/charlie')
      await t.api('POST', '/api/start/charlie')
      await t.warteBis(() => t.javaAlle('charlie').length === 2 + i, 30000)
      t.java('charlie').angemeldet('alpha')
      t.java('charlie').einloggen()
      await t.warte(20000)
    }
    const warnungen = t.discord.nachrichten('MELDUNGEN').slice(m0).map(t.discord.text).filter((m) => /charlie heißt bei Minecraft jetzt alpha/.test(m))
    t.chk('Name vergeben: einmal gewarnt', warnungen.length === 1 && /schon einen Account „alpha“/.test(warnungen[0]), warnungen)
    t.chk('...nichts umbenannt, charlie bleibt online', (await t.liste()).map((a) => a.username).join() === 'alpha,bravo2,charlie,.delta' && (await t.status('charlie')) === 'online' && !t.java('charlie').beendet)

    // ---- Bedrock: Gamertag geändert ----
    const nDelta = t.bedrockAlle('delta').length
    await t.api('POST', '/api/stop/.delta')
    await t.api('POST', '/api/start/.delta')
    t.chk('.delta verbindet neu', await t.warteBis(() => t.bedrockAlle('delta').length === nDelta + 1, 60000))
    const alterClient = t.bedrock('delta')
    alterClient.angemeldet('Delta Neu')
    alterClient.spawn()
    t.chk('Bedrock: umbenannt wie im Spiel (Punkt, _ statt Leerzeichen)', await t.warteBis(async () => (await t.liste()).some((a) => a.username === '.Delta_Neu'), 30000), (await t.liste()).map((a) => a.username))
    t.chk('...alter Client getrennt', alterClient._closed)
    const accD = t.datei('accounts.json').find((a) => a.username === '.Delta_Neu')
    t.chk('...Login-Speicher bleibt beim alten Schlüssel', accD && accD.bedrockCacheId === 'delta', accD)
    t.chk('...verbindet sich neu mit demselben Login', await t.warteBis(() => t.bedrockAlle('delta').length === nDelta + 2, 60000))
    t.bedrock('delta').angemeldet('Delta Neu')
    t.bedrock('delta').spawn()
    await t.warte(20000)
    t.chk('...online, kein weiteres Umbenennen', (await t.status('.Delta_Neu')) === 'online' && t.bedrockAlle('delta').length === nDelta + 2)

    // Umbenennen per Hand gibt es nicht mehr
    const r0 = await t.api('POST', '/api/accounts/alpha/rename', { newUsername: 'alpha9' })
    t.chk('Kein Umbenennen per Hand mehr', r0.status === 404 && !(await t.liste()).some((a) => a.username === 'alpha9'), r0.status)

    // Löschen eines laufenden Accounts
    const r = await t.api('DELETE', '/api/accounts/charlie')
    t.chk('Löschen klappt', r.status === 200, r)
    t.chk('Bot wird beendet', await t.warteBis(() => t.java('charlie').beendet, 5000))
    t.chk('Aus accounts.json entfernt', !t.datei('accounts.json').some((a) => a.username === 'charlie'))
    t.chk('Aus den Rechten entfernt', (await t.liste('paul')).map((a) => a.username).join() === 'bravo2')
    const anzahl = t.javaAlle('charlie').length
    await t.warte(3 * 60 * 1000)
    t.chk('Kein Reconnect nach dem Löschen', t.javaAlle('charlie').length === anzahl)
  },
}
