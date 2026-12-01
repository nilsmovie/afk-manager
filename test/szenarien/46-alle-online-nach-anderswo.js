// "Alle Accounts wieder online" nach Stoppen/"anderswo eingeloggt": Wird ein gestoppter Account
// wieder gestartet und sind alle da, kommt die Meldung - immer, egal wie lange er aus war (nur nach
// einem Neustart des Managers fasst das die Start-Meldung zusammen). Solange er gestoppt ist, zählt
// er nicht mit (ein Sammel-Kick bekommt trotzdem sein "Alle wieder online"). "Anderswo eingeloggt"
// bleibt über einen Neustart erhalten (Start-Meldung nennt ihn so).
module.exports = {
  name: 'Alle wieder online nach "anderswo eingeloggt"',
  phasen: 2,
  accounts: [
    { username: 'alpha', everJoined: true, notifyElsewhere: true },
    { username: 'bravo', everJoined: true, notifyElsewhere: false },
    { username: 'charlie', everJoined: true },
  ],
  async run (t) {
    const meldungen = () => t.discord.nachrichten('MELDUNGEN').map(t.discord.text)
    const alleOnline = async () => (await t.liste()).every((a) => a.status === 'online')
    const neu = (v) => meldungen().slice(v)
    const wiederOnline = (v) => neu(v).some((m) => /🟢 Alle Accounts wieder online \(mc\.test\) 3\/3 Accounts sind verbunden\.$/.test(m))
    const einloggen = async (n) => {
      t.chk(`${n} verbindet`, await t.warteBis(() => t.java(n) && !t.java(n).beendet && !t.java(n).drin, 60000))
      t.java(n).einloggen()
      t.chk(`${n} online`, await t.warteBis(async () => (await t.status(n)) === 'online', 10000))
    }
    const anderswo = (n) => t.java(n).kick(JSON.stringify({ translate: 'multiplayer.disconnect.duplicate_login' }))

    if (t.PHASE === 2) {
      t.chk('Neustart: alpha bleibt aus (anderswo eingeloggt)', (t.datei('accounts.json').find((a) => a.username === 'alpha') || {}).stoppedElsewhere === true)
      t.chk('Neustart: Start-Meldung nennt "anderswo eingeloggt"', await t.warteBis(() => meldungen().some((m) => /AFK-Manager gestartet/.test(m) && /2 Account\(s\) werden automatisch gestartet, 1 anderswo eingeloggt\./.test(m)), 60000), meldungen().filter((m) => /gestartet/.test(m)))
      await einloggen('bravo')
      await einloggen('charlie')
      t.chk('Start-Meldung: alle (anderen) online, alpha als "anderswo eingeloggt"', await t.warteBis(() => meldungen().some((m) => /AFK-Manager gestartet – alle Accounts online/.test(m) && /, 1 anderswo eingeloggt\./.test(m) && /✅ \*\*mc\.test\*\*: 2\/2 online \(\+1 anderswo eingeloggt\)/.test(m)), 60000), meldungen().filter((m) => /gestartet/.test(m)))
      const v = meldungen().length
      await t.warte(12 * 60 * 1000)
      t.chk('Bis dahin kein "Alle wieder online" (alpha fehlt ja noch)', !neu(v).some((m) => /Alle Accounts wieder online/.test(m)), neu(v))
      await t.api('POST', '/api/start/alpha')
      await einloggen('alpha')
      t.chk('alpha zurück: "Alle Accounts wieder online (mc.test)"', await t.warteBis(() => wiederOnline(v), 10000), neu(v))
      t.chk('accounts.json: alpha nicht mehr gestoppt', !t.datei('accounts.json').find((a) => a.username === 'alpha').stopped && !t.datei('accounts.json').find((a) => a.username === 'alpha').stoppedElsewhere)
      return
    }

    for (const n of ['alpha', 'bravo', 'charlie']) await einloggen(n)
    t.chk('Start fertig', await t.warteBis(() => meldungen().some((m) => /alle Accounts online/.test(m)), 60000))

    // 1) Wie heute früh: anderswo eingeloggt, 40 Minuten gespielt, dann per Knopf gestartet
    let v = meldungen().length
    anderswo('alpha')
    t.chk('Meldung "anderswo eingeloggt"', await t.warteBis(() => neu(v).some((m) => /alpha\*\* ist anderswo eingeloggt/.test(m)), 5000), neu(v))
    t.chk('accounts.json: gestoppt wegen "anderswo"', await t.warteBis(() => { const a = t.datei('accounts.json').find((x) => x.username === 'alpha'); return a.stopped === true && a.stoppedElsewhere === true }, 5000))
    await t.warte(40 * 60 * 1000)
    t.chk('Währenddessen kein "Alle wieder online"', !neu(v).some((m) => /Alle Accounts wieder online/.test(m)), neu(v))
    const notice = t.datei('accounts.json').find((a) => a.username === 'alpha').elsewhereNotice
    const msg = t.discord.nachrichten('MELDUNGEN').find((m) => m.id === notice.messageId)
    t.discord.knopf('start_alpha', msg)
    await einloggen('alpha')
    t.chk('Nach dem Knopf: "Alle Accounts wieder online (mc.test)"', await t.warteBis(() => wiederOnline(v), 10000), neu(v))
    t.chk('...genau einmal', neu(v).filter((m) => /Alle Accounts wieder online/.test(m)).length === 1)
    t.chk('accounts.json: wieder normal', !t.datei('accounts.json').find((a) => a.username === 'alpha').stoppedElsewhere)

    // 2) Kurz anderswo (2 Minuten): Es gab eine Meldung -> danach auch "Alle wieder online"
    v = meldungen().length
    anderswo('alpha')
    await t.warte(2 * 60 * 1000)
    await t.api('POST', '/api/start/alpha')
    await einloggen('alpha')
    t.chk('Kurz anderswo (mit Meldung): danach "Alle wieder online"', await t.warteBis(() => wiederOnline(v), 10000), neu(v))

    // 3) Ohne Glocke (keine "anderswo"-Meldung), nur 3 Minuten: wieder gestartet -> Meldung
    v = meldungen().length
    anderswo('bravo')
    await t.warte(3 * 60 * 1000)
    t.chk('Ohne Glocke: keine "anderswo"-Meldung', !neu(v).some((m) => /bravo\*\* ist anderswo/.test(m)), neu(v))
    await t.api('POST', '/api/start/bravo')
    await einloggen('bravo')
    t.chk('Ohne Glocke, 3 Minuten, wieder gestartet: "Alle wieder online"', await t.warteBis(() => wiederOnline(v), 10000), neu(v))

    // 4) Mit dem Stop-Knopf gestoppt: beim Stoppen keine Meldung, beim Wiederstarten "Alle wieder online"
    v = meldungen().length
    await t.api('POST', '/api/stop/charlie')
    await t.warte(30 * 1000)
    t.chk('Stoppen eines Accounts: keine Meldung', neu(v).length === 0, neu(v))
    await t.api('POST', '/api/start/charlie')
    await einloggen('charlie')
    t.chk('Selbst gestoppt, nach 30 Sekunden wieder gestartet: "Alle wieder online"', await t.warteBis(() => wiederOnline(v), 10000), neu(v))
    t.chk('...genau einmal', neu(v).filter((m) => /Alle Accounts wieder online/.test(m)).length === 1, neu(v))
    v = meldungen().length
    await t.api('POST', '/api/stop/charlie')
    await t.warte(12 * 60 * 1000)
    await t.api('POST', '/api/start/charlie')
    await einloggen('charlie')
    t.chk('Selbst gestoppt, nach 12 Minuten wieder gestartet: "Alle wieder online"', await t.warteBis(() => wiederOnline(v), 10000), neu(v))

    // Gestoppte zählen nicht mit, solange sie gestoppt sind: Sammel-Kick -> trotzdem "Alle wieder online"
    v = meldungen().length
    await t.api('POST', '/api/stop/charlie')
    await t.warte(5000)
    for (const n of ['alpha', 'bravo']) t.java(n).kick(JSON.stringify({ text: 'Server startet neu' }))
    for (const n of ['alpha', 'bravo']) await einloggen(n)
    t.chk('Sammel-Kick mit gestopptem Account: "Alle wieder online (1 gestoppt)"', await t.warteBis(() => neu(v).some((m) => /🟢 Alle Accounts wieder online \(mc\.test\) 2\/2 Accounts sind verbunden\. \(1 gestoppt\)/.test(m)), 30000), neu(v))
    v = meldungen().length
    await t.api('POST', '/api/start/charlie')
    await einloggen('charlie')
    t.chk('...und nach dem Starten nochmal mit 3/3', await t.warteBis(() => wiederOnline(v), 10000), neu(v))

    // 5) Anderswo, dann mit dem Stop-Knopf aus: nichts mehr offen, kein spätes "Alle wieder online"
    v = meldungen().length
    anderswo('alpha')
    await t.warte(60 * 1000)
    await t.api('POST', '/api/stop/alpha')
    t.chk('Stop-Knopf macht aus "anderswo" ein normales Stoppen', await t.warteBis(() => { const a = t.datei('accounts.json').find((x) => x.username === 'alpha'); return a.stopped === true && !a.stoppedElsewhere }, 5000))
    t.java('charlie').trennen()
    await t.warte(20 * 1000)
    await einloggen('charlie')
    await t.warte(5000)
    t.chk('Danach kurzer Wackler: kein verspätetes "Alle wieder online"', !neu(v).some((m) => /Alle Accounts wieder online/.test(m)), neu(v))

    // Für Phase 2: alpha wieder starten und dann anderswo eingeloggt lassen
    await t.api('POST', '/api/start/alpha')
    await einloggen('alpha')
    anderswo('alpha')
    await t.warteBis(() => t.datei('accounts.json').find((a) => a.username === 'alpha').stoppedElsewhere === true, 5000)
    await t.warte(65 * 1000)
  },
}
