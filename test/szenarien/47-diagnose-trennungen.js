// Diagnose bei Verbindungsabbrüchen:
//  - Java: Die Log-Zeile "Verbindung beendet (...)" nennt den Grund (gekickt, vom Server oder
//    unterwegs abgebrochen, Keepalive, ohne Meldung geschlossen ...) und wie lange er drin war
//  - Java: Lesefehler, nach dem die Verbindung hängen bleibt -> getrennt UND neu verbunden
//    (früher blieb der Account weg und stand weiter auf "online"); kein "Fataler Fehler" mehr
//  - Bedrock: Sichtweite standardmäßig 2; Thread-Auslastung in der Diagnose-Zeile und beim Abbruch
//  - Haupt-Thread: Auslastung in der 10-Minuten-Zeile; bei einem Hänger einmal ein CPU-Profil
//    (nicht in den ersten 10 Minuten, höchstens einmal pro Stunde)
const haengen = (ms) => { const ende = performance.now() + ms; while (performance.now() < ende) { /* blockiert absichtlich */ } }

module.exports = {
  name: 'Diagnose: Trennungsgründe, Reconnect nach Hänger, Profil',
  accounts: [{ username: 'alpha' }, { username: 'bravo' }, { username: 'charlie' }, { username: '.eins' }],
  async run (t) {
    // Hänger gleich nach dem Start: wird gemeldet, aber noch kein Profil (erste 10 Minuten)
    haengen(1500)
    t.chk('Früher Hänger wird gemeldet', await t.warteBis(() => t.logEnthaelt(/\[Diagnose\] Prozess hing bis zu \d+ ms/), 3 * 60 * 1000))
    await t.warte(30 * 1000)
    t.chk('...aber kein Profil in den ersten 10 Minuten', !t.logEnthaelt(/Hauptthread-Profil/))

    const einloggen = async (n) => {
      t.chk(`${n} verbindet`, await t.warteBis(() => t.java(n) && !t.java(n).beendet && !t.java(n).drin, 90000))
      t.java(n).einloggen()
      t.chk(`${n} online`, await t.warteBis(async () => (await t.status(n)) === 'online', 10000))
    }
    for (const n of ['alpha', 'bravo', 'charlie']) await einloggen(n)
    t.chk('Bedrock verbindet', await t.warteBis(() => t.bedrock('eins'), 60000))
    t.chk('Bedrock: Sichtweite standardmäßig 2', t.bedrock('eins').cfg.viewDistance === 2, t.bedrock('eins').cfg.viewDistance)
    t.bedrock('eins').spawn()
    t.chk('Bedrock online', await t.warteBis(async () => (await t.status('.eins')) === 'online', 10000))
    await t.warte(3 * 60 * 1000)

    // 1) Verbindung vom Server/unterwegs zurückgesetzt (so sah es am 1.12. aus): Grund + Dauer, Reconnect
    const versucheAlpha = t.javaAlle('alpha').length
    t.java('alpha').fehler('read ECONNRESET', 'ECONNRESET')
    t.java('alpha').trennen()
    t.chk('Reset: Grund und Dauer im Log', await t.warteBis(() => t.logEnthaelt(/\[alpha\] --- Verbindung beendet \(vom Server oder unterwegs abgebrochen \(read ECONNRESET\), nach [3-9]\.\d min\), Reconnect-Versuch in 10s ---/), 5000))
    t.chk('Reset: kein "Fataler Fehler" mehr', !t.logEnthaelt(/Fataler Fehler/))
    await einloggen('alpha')
    await t.warte(5000)
    t.chk('Reset: nur EIN neuer Versuch (kein zweiter durch den Fehler)', t.javaAlle('alpha').length === versucheAlpha + 1, { vorher: versucheAlpha, jetzt: t.javaAlle('alpha').length })

    // 2) Lesefehler, danach hängt die Verbindung (kein 'end'): getrennt und neu verbunden
    const versucheBravo = t.javaAlle('bravo').length
    const alt = t.java('bravo')
    alt.fehler('Parse error for play.toClient.entity_metadata (12 bytes, 0a0b0c...) : Read error')
    t.chk('Hänger nach Fehler: wird getrennt', await t.warteBis(() => alt.beendet, 10000))
    t.chk('...mit verständlicher Meldung', t.logEnthaelt(/\[bravo\] --- Verbindung reagiert nach dem Fehler nicht mehr - wird getrennt und neu aufgebaut ---/))
    t.chk('...und Grund in der Zeile', t.logEnthaelt(/\[bravo\] --- Verbindung beendet \(haengt nach Fehler: Parse error for play\.toClient\.entity_metadata .*: Read error, nach \d+\.\d min\), Reconnect-Versuch in 10s ---/))
    t.chk('...Dashboard zeigt nicht mehr "online"', (await t.status('bravo')) !== 'online', await t.status('bravo'))
    t.chk('...und er verbindet sich neu', await t.warteBis(() => t.javaAlle('bravo').length === versucheBravo + 1, 60000), t.javaAlle('bravo').length)
    await einloggen('bravo')

    // 3) Keepalive, Kick, ohne Meldung geschlossen
    const c = t.java('charlie')
    c.beendet = true
    c.emit('end', 'keepAliveError')
    t.chk('Keepalive: Grund im Log', await t.warteBis(() => t.logEnthaelt(/\[charlie\] --- Verbindung beendet \(Server hat 30 s lang kein Lebenszeichen geschickt, nach \d+\.\d min\)/), 5000))
    await einloggen('charlie')
    t.java('alpha').kick(JSON.stringify({ text: 'Du warst zu lange AFK' }))
    t.chk('Kick: Grund im Log', await t.warteBis(() => t.logEnthaelt(/\[alpha\] --- Verbindung beendet \(gekickt: Du warst zu lange AFK, nach \d+\.\d min\), Reconnect-Versuch/), 5000))
    // Der neue Versuch fliegt schon vor dem Login raus (z.B. Wartung): "vor dem Login", erneuter Versuch
    t.chk('alpha versucht es neu', await t.warteBis(() => t.java('alpha') && !t.java('alpha').beendet && !t.java('alpha').drin, 90000))
    t.java('alpha').kick(JSON.stringify({ text: 'Derzeit werden Wartungsarbeiten durchgeführt.' }))
    t.chk('Vor dem Login gekickt: "vor dem Login"', await t.warteBis(() => t.logEnthaelt(/\[alpha\] --- Verbindung beendet \(gekickt: Derzeit werden Wartungsarbeiten durchgeführt\., vor dem Login\), erneuter Versuch in 60s ---/), 5000))
    await einloggen('alpha')
    t.java('bravo').trennen()
    t.chk('Ohne Meldung geschlossen', await t.warteBis(() => t.logEnthaelt(/\[bravo\] --- Verbindung beendet \(Server hat die Verbindung ohne Meldung geschlossen, nach \d+\.\d min\)/), 5000))
    await einloggen('bravo')

    // 4) Stoppen: kein Grund/Reconnect-Text, kein neuer Versuch
    const ab4 = t.log.length
    await t.api('POST', '/api/stop/charlie')
    t.chk('Stop: gestoppt', await t.warteBis(async () => (await t.status('charlie')) === 'gestoppt', 5000), await t.status('charlie'))
    await t.warte(30 * 1000)
    t.chk('Stop: keine "Verbindung beendet (...)"-Zeile', !t.log.slice(ab4).some((z) => /\[charlie\] --- Verbindung beendet \(/.test(z)))
    t.chk('Stop: kein neuer Versuch', !t.java('charlie') || t.java('charlie').beendet)
    await t.api('POST', '/api/start/charlie')
    await einloggen('charlie')

    // 5) Auslastung: Haupt-Thread und Bedrock-Thread in der 10-Minuten-Zeile
    t.bedrock('eins').auslastung = 0.97
    const ab = t.log.length
    const zeile = /\[Diagnose\] RAM .*CPU \d+%, Hauptthread \d+%, \d+ Bots verbunden.*, Bedrock-Threads: \.eins 97%/
    t.chk('10-Minuten-Zeile mit Haupt-Thread und Bedrock-Threads', await t.warteBis(() => t.log.slice(ab).some((z) => zeile.test(z)), 12 * 60 * 1000), t.log.filter((z) => /\[Diagnose\] RAM/.test(z)).slice(-1))

    // Bedrock-Abbruch einer laufenden Verbindung: Thread-Auslastung steht in der Zeile
    t.bedrock('eins').schritt('webrtc-getrennt', { connectedForMs: 150000, lastDataAgoS: 0, msgs: 300000, reason: 'disconnected', events: ['SCTP-ABORT vom Server nach 150s'], iceState: 'closed', pcState: 'closed' })
    t.chk('Bedrock-Abbruch: Thread-Auslastung in der Zeile', t.logEnthaelt(/\[Diagnose\] \[\.eins\] NetherNet \(\?\) getrennt nach 2\.5 min \(disconnected\), letzte Daten vor 0s, 300000 Nachrichten, Thread 97%, Weg/))
    t.bedrock('eins').trennen()

    // 6) Hänger nach 10 Minuten: einmal ein Profil des Haupt-Threads. Damit es etwas zu messen gibt
    //    (die Messung selbst zählt nicht mit), arbeitet der Test währenddessen in kleinen Stücken.
    let fertig = false
    const arbeit = () => { if (fertig) return; JSON.parse(JSON.stringify(Array.from({ length: 3000 }, (_, i) => ({ i, s: 'x' + i })))); setImmediate(arbeit) }
    haengen(1500)
    arbeit()
    t.chk('Hänger: Profil des Haupt-Threads', await t.warteBis(() => t.logEnthaelt(/\[Diagnose\] Hauptthread-Profil \(10 s, nach einem Hänger von \d+ ms\): \d+ % beschäftigt - nach Bereich: /), 3 * 60 * 1000), t.log.filter((z) => /Hauptthread-Profil|Prozess hing/.test(z)))
    fertig = true
    t.chk('...mit den teuersten Funktionen', await t.warteBis(() => t.logEnthaelt(/\[Diagnose\] Hauptthread-Profil - teuerste Funktionen: .+ \d+(,\d)? %/), 30000), t.log.filter((z) => /Hauptthread-Profil/.test(z)))
    t.chk('...die Messung selbst zählt nicht mit', !t.log.some((z) => /Hauptthread-Profil.*cpu-profil\.js/.test(z)), t.log.filter((z) => /Hauptthread-Profil/.test(z)))
    await t.warte(60 * 1000)
    haengen(1500)
    await t.warte(3 * 60 * 1000)
    t.chk('Zweiter Hänger kurz danach: gemeldet, aber kein zweites Profil', t.log.filter((z) => /Prozess hing/.test(z)).length >= 3 && t.log.filter((z) => /Hauptthread-Profil \(/.test(z)).length === 1, t.log.filter((z) => /Hauptthread-Profil|Prozess hing/.test(z)))
  },
}
