// Java: Verbindung OHNE Kick-Meldung beendet (z.B. "read ECONNRESET") - bevor der Account wieder
// dran ist, schaut er in die Spielerliste der anderen Java-Bots auf demselben Server:
//  - gerade neu dazugekommen -> wie "anderswo eingeloggt" (gestoppt, Meldung, Chat-Quelle weicht aus)
//  - alter Eintrag bleibt stehen -> Reconnect wartet; verschwindet er -> Reconnect;
//    steht er nach 1 Minute noch -> wie "anderswo eingeloggt"
//  - nicht drin / Kick mit Meldung / kein anderer Bot auf dem Server -> Reconnect wie bisher
//  - Start-Knopf und Stop wirken sofort
const UUID = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'

module.exports = {
  name: 'Spielerliste vor dem Reconnect ("anderswo eingeloggt" ohne Meldung)',
  accounts: [
    { username: 'alpha', everJoined: true, preferredChatSource: true, notifyElsewhere: true },
    { username: 'bravo', everJoined: true, notifyElsewhere: true },
    { username: 'charlie', everJoined: true },
  ],
  async run (t) {
    const bot = (host, user) => t.javaBots.filter((b) => b.opts.host === host && b.username === user).slice(-1)[0]
    const einloggen = async (n) => {
      t.chk(`${n} verbindet`, await t.warteBis(() => t.java(n) && !t.java(n).beendet && !t.java(n).drin, 90000))
      t.java(n).einloggen()
      t.chk(`${n} online`, await t.warteBis(async () => (await t.status(n)) === 'online', 10000))
    }
    // Startliste wie nach dem Login (ohne playerJoined - das wäre mineflayers Erstbefüllung)
    const liste = (b, namen) => { b.players = {}; for (const n of namen) b.players[n] = { username: n, uuid: null } }
    const beobachter = () => ['bravo', 'charlie'].map((n) => t.java(n))
    const versuche = (n) => t.javaAlle(n).length
    const elsewhere = () => (t.datei('accounts.json').find((a) => a.username === 'alpha') || {}).stoppedElsewhere === true
    const chatQuelle = async () => (await t.api('GET', '/api/chat-state')).data.primary

    for (const n of ['alpha', 'bravo', 'charlie']) await einloggen(n)
    for (const n of ['alpha', 'bravo', 'charlie']) liste(t.java(n), ['alpha', 'bravo', 'charlie'])
    await t.warte(3 * 60 * 1000)
    t.chk('Chat-Quelle ist alpha', (await chatQuelle()) === 'alpha')

    // 1) Der Fall vom 6.12.: Reset ohne Meldung, gleich danach loggt sich jemand mit dem Account ein.
    //    Name/UUID kommen vom Server (Login), nicht vom Cache-Schlüssel.
    let a = t.java('alpha')
    a._client.username = 'Alpha_MC'
    a._client.uuid = UUID
    for (const b of beobachter()) { delete b.players.alpha; b.players.Alpha_MC = { username: 'Alpha_MC', uuid: UUID } }
    let v = versuche('alpha')
    const meldungenVorher = t.discord.nachrichten('MELDUNGEN').length
    a.fehler('read ECONNRESET', 'ECONNRESET')
    a.trennen()
    for (const b of beobachter()) { b.spielerWeg('Alpha_MC'); b.spielerDazu('Alpha_MC', UUID.replace(/-/g, '').toUpperCase()) }
    t.chk('1: Log-Zeile beim Ende wie bisher', await t.warteBis(() => t.logEnthaelt(/\[alpha\] --- Verbindung beendet \(vom Server oder unterwegs abgebrochen \(read ECONNRESET\), nach \d+\.\d min\), Reconnect-Versuch in 10s ---/), 5000))
    t.chk('1: als "anderswo eingeloggt" erkannt', await t.warteBis(() => t.logEnthaelt(/\[alpha\] --- Alpha_MC ist laut Spielerliste der anderen Bots auf dem Server \(gerade neu dazugekommen\) - Account scheint anderswo eingeloggt zu sein, kein Auto-Reconnect/), 30000))
    await t.warte(90 * 1000)
    t.chk('1: kein Reconnect', versuche('alpha') === v, versuche('alpha') - v)
    t.chk('1: Status gestoppt', (await t.status('alpha')) === 'gestoppt', await t.status('alpha'))
    t.chk('1: bleibt auch nach Neustart aus (wie duplicate_login)', elsewhere())
    const neueMeldungen = t.discord.nachrichten('MELDUNGEN').slice(meldungenVorher)
    t.chk('1: Discord-Meldung mit Start-Knopf', neueMeldungen.some((m) => /alpha\*\* ist anderswo eingeloggt/.test(m.content) && JSON.stringify(m.components).includes('start_alpha')), neueMeldungen.map(t.discord.text))
    t.chk('1: Chat-Quelle weicht auf bravo aus', (await chatQuelle()) === 'bravo')

    // Start im Dashboard: startet sofort, obwohl der Name noch in der Liste steht
    await t.api('POST', '/api/start/alpha')
    t.chk('Start-Knopf: verbindet trotz Eintrag', await t.warteBis(() => versuche('alpha') === v + 1, 10000))
    await einloggen('alpha')
    t.chk('Start-Knopf: Chat-Quelle wieder alpha', await t.warteBis(async () => (await chatQuelle()) === 'alpha', 5000))
    for (const b of beobachter()) liste(b, ['alpha', 'bravo', 'charlie'])
    await t.warte(60 * 1000)

    // 2) Ohne Kick-Meldung beendet, Name verschwindet aus der Liste -> Reconnect wie bisher (10 s)
    v = versuche('alpha')
    t.java('alpha').trennen()
    for (const b of beobachter()) b.spielerWeg('alpha')
    t.chk('2: Reconnect', await t.warteBis(() => versuche('alpha') === v + 1, 20000))
    t.chk('2: ohne Warten auf die Liste', !t.logEnthaelt(/\[alpha\] --- alpha steht noch in der Spielerliste/))
    await einloggen('alpha')
    for (const b of beobachter()) liste(b, ['alpha', 'bravo', 'charlie'])
    await t.warte(60 * 1000)

    // 3) Alter Eintrag bleibt stehen (Server hat den Abbruch noch nicht bemerkt) und verschwindet nach 25 s
    v = versuche('alpha')
    t.java('alpha').trennen()
    t.chk('3: Reconnect wartet', await t.warteBis(() => t.logEnthaelt(/\[alpha\] --- alpha steht noch in der Spielerliste der anderen Bots - Reconnect wartet/), 20000))
    t.chk('3: Status zeigt das Warten', /Spielerliste/.test(await t.status('alpha')), await t.status('alpha'))
    await t.warte(10 * 1000)
    t.chk('3: solange kein Reconnect', versuche('alpha') === v)
    for (const b of beobachter()) b.spielerWeg('alpha')
    t.chk('3: Eintrag weg -> Reconnect', await t.warteBis(() => versuche('alpha') === v + 1, 10000))
    t.chk('3: Log "nicht mehr in der Spielerliste"', t.logEnthaelt(/\[alpha\] --- alpha ist nicht mehr in der Spielerliste - Reconnect ---/))
    t.chk('3: nicht als anderswo markiert', !elsewhere())
    await einloggen('alpha')
    for (const b of beobachter()) liste(b, ['alpha', 'bravo', 'charlie'])
    await t.warte(60 * 1000)

    // 4) Kick MIT Meldung: keine Prüfung, auch wenn der Name noch in der Liste steht
    v = versuche('alpha')
    t.java('alpha').kick(JSON.stringify({ text: 'Du warst zu lange AFK' }))
    t.chk('4: Kick mit Meldung -> Reconnect', await t.warteBis(() => versuche('alpha') === v + 1, 20000))
    await einloggen('alpha')
    for (const b of beobachter()) liste(b, ['alpha', 'bravo', 'charlie'])
    await t.warte(60 * 1000)

    // 5) Stop, während er auf die Liste wartet: bleibt aus, keine Meldung "anderswo"
    let vorher = t.discord.nachrichten('MELDUNGEN').length
    v = versuche('alpha')
    t.java('alpha').trennen()
    t.chk('5: wartet', await t.warteBis(async () => /Spielerliste/.test(await t.status('alpha')), 20000))
    await t.api('POST', '/api/stop/alpha')
    await t.warte(90 * 1000)
    t.chk('5: kein Reconnect nach Stop', versuche('alpha') === v)
    t.chk('5: gestoppt, nicht "anderswo"', (await t.status('alpha')) === 'gestoppt' && !elsewhere())
    t.chk('5: keine Meldung "anderswo eingeloggt"', !t.discord.nachrichten('MELDUNGEN').slice(vorher).some((m) => /anderswo/.test(t.discord.text(m))))
    await t.api('POST', '/api/start/alpha')
    await einloggen('alpha')
    for (const b of beobachter()) liste(b, ['alpha', 'bravo', 'charlie'])
    await t.warte(60 * 1000)

    // 6) Eintrag bleibt eine Minute stehen -> wie "anderswo eingeloggt" (bravo: ohne Chat-Quelle)
    vorher = t.discord.nachrichten('MELDUNGEN').length
    v = versuche('bravo')
    for (const n of ['alpha', 'charlie']) liste(t.java(n), ['alpha', 'bravo', 'charlie'])
    t.java('bravo').trennen()
    t.chk('6: wartet zuerst', await t.warteBis(() => t.logEnthaelt(/\[bravo\] --- bravo steht noch in der Spielerliste/), 20000))
    t.chk('6: nach einer Minute "anderswo eingeloggt"', await t.warteBis(() => t.logEnthaelt(/\[bravo\] --- bravo ist laut Spielerliste der anderen Bots auf dem Server \(steht seit \d+ s nach dem Abbruch noch drin\) - Account scheint anderswo eingeloggt zu sein/), 90000))
    t.chk('6: kein Reconnect', versuche('bravo') === v)
    t.chk('6: Discord-Meldung', t.discord.nachrichten('MELDUNGEN').slice(vorher).some((m) => /bravo\*\* ist anderswo eingeloggt/.test(m.content)))
    await t.api('POST', '/api/start/bravo')
    await einloggen('bravo')
    liste(t.java('bravo'), ['alpha', 'bravo', 'charlie'])

    // 7) Nur Bots auf ANDEREN Servern sehen den Namen -> zählt nicht, Reconnect wie bisher
    t.chk('7: Server anlegen', (await t.api('POST', '/api/servers', { name: 'Lobby', id: 'lobby', host: 'lobby.test', javaPort: 25570 })).status === 200)
    t.chk('7: Verbindung anlegen', (await t.api('POST', '/api/accounts/charlie/connections', { server: 'lobby' })).status === 200)
    t.chk('7: charlie@lobby verbindet', await t.warteBis(() => bot('lobby.test', 'charlie'), 90000))
    bot('lobby.test', 'charlie').einloggen()
    liste(bot('lobby.test', 'charlie'), ['alpha', 'charlie'])
    await t.api('POST', '/api/stop/bravo')
    await t.api('POST', '/api/stop/charlie')
    await t.warte(60 * 1000)
    const wartezeilen = () => t.log.filter((z) => /\[alpha\] --- alpha steht noch in der Spielerliste/.test(z)).length
    const w = wartezeilen()
    v = versuche('alpha')
    t.java('alpha').trennen()
    t.chk('7: Reconnect', await t.warteBis(() => versuche('alpha') === v + 1, 20000))
    t.chk('7: kein Warten wegen eines anderen Servers', wartezeilen() === w, wartezeilen() - w)
  },
}
