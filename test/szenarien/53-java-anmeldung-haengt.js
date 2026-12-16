// Java-Account hängt beim Verbinden (wie ClashTub nach dem ClashSMP-Neustart am 12.12.2026):
//  A) Microsoft antwortet beim Anmelden mit "429 Too Many Requests" -> die Bibliothek baut keine
//     Verbindung auf und meldet nie ein Ende. Der Manager beendet den Versuch selbst und versucht es
//     nach 60 s erneut, statt für immer auf "verbinde..." zu stehen.
//  B) Die 60-s-Wiederholung eines gescheiterten Accounts drängelt sich nicht mehr vor einen Account,
//     der gerade verbindet (das schaltete dessen Sicherheitsnetz ab), sondern reiht sich ein. Wer
//     selbst Start drückt, während ein anderer nur seine 60 s absitzt, verbindet gleich.
//  C) Sicherheitsnetz pro Account: nach einer Code-Eingabe hängt die Verbindung -> nach 3 Minuten
//     neuer Versuch. Solange ein Code offen ist, zählt die Zeit nicht.
module.exports = {
  name: 'Java: hängende Anmeldung',
  accounts: [{ username: 'alpha', everJoined: true }, { username: 'bravo', everJoined: true }, { username: 'charlie', everJoined: true }],
  async run (t) {
    const versuche = (n) => t.javaAlle(n).length
    const verbindet = (n) => t.java(n) && !t.java(n).beendet && !t.java(n).drin
    const neuerVersuch = async (n, vorher, ms = 90000) => t.warteBis(() => versuche(n) > vorher && verbindet(n), ms)
    const status = async (n) => t.status(n)
    const einloggen = async (n) => {
      t.chk(`${n} verbindet`, await t.warteBis(() => verbindet(n), 90000))
      t.java(n).einloggen()
    }
    for (const n of ['alpha', 'bravo', 'charlie']) await einloggen(n)
    t.chk('Start: alle online', await t.warteBis(async () => (await t.liste()).every((a) => a.status === 'online'), 30000))

    // ---------- A) 429 bei der Anmeldung nach einem Server-Neustart ----------
    for (const n of ['alpha', 'bravo', 'charlie']) t.java(n).kick(JSON.stringify({ text: 'Der Server startet neu.' }))
    await einloggen('alpha')
    t.chk('A: bravo ist dran', await t.warteBis(() => verbindet('bravo'), 60000))
    const bravoVorher = versuche('bravo')
    t.java('bravo').anmeldungScheitert()
    t.chk('A: Versuch wird selbst beendet', await t.warteBis(() => t.logEnthaelt(/\[bravo\] --- Anmeldung gescheitert, bevor eine Verbindung zum Server bestand/), 10000))
    t.chk('A: Log-Zeile mit Grund und 60-s-Wiederholung', t.logEnthaelt(/\[bravo\] --- Verbindung beendet \(Anmeldung gescheitert: 429 Too Many Requests, vor dem Login\), erneuter Versuch in 60s/))
    t.chk('A: steht nicht mehr auf "verbinde..."', /Erneuter Versuch/.test(await status('bravo')), await status('bravo'))
    t.chk('A: nach ~60 s neuer Versuch', await neuerVersuch('bravo', bravoVorher), versuche('bravo'))
    t.java('bravo').einloggen()
    await einloggen('charlie')
    t.chk('A: am Ende alle online', await t.warteBis(async () => (await t.liste()).every((a) => a.status === 'online'), 30000), await t.liste())

    // ---------- B) Wiederholung drängelt sich nicht vor ----------
    // alpha fliegt raus und scheitert beim Wiederverbinden -> wartet 60 s
    t.java('alpha').kick(JSON.stringify({ text: 'Kurz weg' }))
    t.chk('B: alpha verbindet neu', await t.warteBis(() => verbindet('alpha'), 30000))
    t.java('alpha').kick(JSON.stringify({ text: 'Derzeit werden Wartungsarbeiten durchgeführt.' }))
    t.chk('B: alpha wartet 60 s', await t.warteBis(() => t.logEnthaelt(/\[alpha\] --- Verbindung beendet \(gekickt: Derzeit werden Wartungsarbeiten durchgeführt\., vor dem Login\), erneuter Versuch in 60s/), 10000))
    // währenddessen startet charlie neu (wie ein anderer Account, den die Warteschlange inzwischen nimmt) und hängt
    await t.warte(20000)
    await t.api('POST', '/api/stop/charlie')
    await t.warte(2000)
    const charlieVorher = versuche('charlie')
    await t.api('POST', '/api/start/charlie')
    t.chk('B: charlie verbindet', await neuerVersuch('charlie', charlieVorher, 10000))
    t.java('charlie').haengt()
    const alphaVorher = versuche('alpha')
    // alphas 60 s laufen ab, während charlie noch hängt
    t.chk('B: alpha reiht sich ein statt vorzudrängeln', await t.warteBis(() => t.logEnthaelt(/\[alpha\] --- erneuter Versuch wartet in der Warteschlange \(gerade verbindet charlie\)/), 60000))
    t.chk('B: ... und startet nicht dazwischen', versuche('alpha') === alphaVorher, versuche('alpha'))
    t.chk('B: charlies Sicherheitsnetz greift trotzdem (45 s)', await t.warteBis(() => t.logEnthaelt(/Sequenz-Sicherheitsnetz ausgeloest fuer charlie/), 40000))
    const charlie2 = versuche('charlie')
    // charlie behaelt nach dem Fehlschlag seinen Platz (60 s wartet keiner), danach entscheidet die Liste
    t.chk('B: danach ist alpha dran (Reihenfolge der Liste)', await neuerVersuch('alpha', alphaVorher, 90000), versuche('alpha'))
    t.chk('B: ... und charlie wartet so lange', versuche('charlie') === charlie2, versuche('charlie'))
    t.java('alpha').einloggen()
    t.chk('B: dann charlie neuer Versuch', await neuerVersuch('charlie', charlie2, 60000), versuche('charlie'))
    t.java('charlie').einloggen()
    t.chk('B: am Ende alle online', await t.warteBis(async () => (await t.liste()).every((a) => a.status === 'online'), 30000), await t.liste())

    // ---------- C) Sicherheitsnetz pro Account (3 Minuten), Code-Zeit zählt nicht ----------
    await t.api('POST', '/api/stop/charlie')
    await t.warte(2000)
    const c0 = versuche('charlie')
    await t.api('POST', '/api/start/charlie')
    t.chk('C: charlie verbindet', await neuerVersuch('charlie', c0, 10000))
    t.java('charlie').code()
    await t.warte(4 * 60 * 1000)
    t.chk('C: 4 Minuten mit offenem Code -> kein Abbruch', !t.logEnthaelt(/\[charlie\] --- nach 3 Minuten immer noch kein Login/) && versuche('charlie') === c0 + 1, versuche('charlie'))
    t.java('charlie').angemeldet() // Code eingegeben, Verbindung zum Server kommt aber nie
    t.java('charlie').haengt()
    t.chk('C: Status "verbinde..." nach der Code-Eingabe', await t.warteBis(async () => (await status('charlie')) === 'verbinde...', 5000), await status('charlie'))
    await t.warte(2 * 60 * 1000)
    t.chk('C: nach 2 Minuten noch kein Abbruch', !t.logEnthaelt(/\[charlie\] --- nach 3 Minuten immer noch kein Login/))
    t.chk('C: nach 3 Minuten abgebrochen', await t.warteBis(() => t.logEnthaelt(/\[charlie\] --- nach 3 Minuten immer noch kein Login - Verbindungsversuch wird abgebrochen und neu gestartet/), 90000))
    t.chk('C: ... mit Log-Zeile "Verbindung beendet (kein Login nach 3 Minuten"', t.logEnthaelt(/\[charlie\] --- Verbindung beendet \(kein Login nach 3 Minuten/))
    t.chk('C: neuer Versuch', await neuerVersuch('charlie', c0 + 1, 90000), versuche('charlie'))
    t.java('charlie').einloggen()
    t.chk('C: charlie online', await t.warteBis(async () => (await status('charlie')) === 'online', 10000), await status('charlie'))

    // Ein Fehler MIT Verbindung (z.B. ECONNRESET) läuft weiter wie bisher (Ende kommt von der Bibliothek)
    t.java('alpha').fehler('read ECONNRESET', 'ECONNRESET')
    t.java('alpha').trennen()
    await t.warte(3000)
    t.chk('Fehler mit Verbindung: kein "Anmeldung gescheitert"', !t.logEnthaelt(/\[alpha\] --- Anmeldung gescheitert/))
  },
}
