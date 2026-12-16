// Strikte Warteschlange: immer nur ein Account verbindet sich - der naechste erst, wenn der Login
// 10 s gehalten hat. Fliegt einer kurz nach dem Login wieder raus (z.B. "Wartungsarbeiten" beim
// Server-Neustart), zaehlt das als gescheitert. Kick-Meldungen kommen pro Ausfall nur einmal.
module.exports = {
  name: 'Strikte Warteschlange und einmalige Kick-Meldungen',
  accounts: [{ username: 'alpha' }, { username: 'bravo' }, { username: 'charlie' }],
  env: { MC_QUEUE_HOLD_MAX_FAILS: '3' },
  async run (t) {
    const meldungen = () => t.discord.nachrichten('MELDUNGEN').map(t.discord.text)
    const kicks = (name, ab) => meldungen().slice(ab).filter((m) => new RegExp(`${name} wurde gekickt`).test(m))
    const wartung = JSON.stringify({ text: 'Derzeit werden Wartungsarbeiten durchgeführt' })

    // Waehrend des ganzen Tests: nie mehr als ein Verbindungsversuch gleichzeitig
    let maxGleichzeitig = 0
    let wer = ''
    const aufpasser = setInterval(() => {
      const offen = t.javaBots.filter((b) => !b.drin && !b.beendet)
      if (offen.length > maxGleichzeitig) { maxGleichzeitig = offen.length; wer = offen.map((b) => b.username).join(', ') }
    }, 5)

    t.chk('Start: zuerst nur alpha', await t.warteBis(() => t.java('alpha'), 5000) && t.javaBots.length === 1)

    // 1) alpha kommt rein und fliegt nach 3 s wieder raus -> gescheitert, bravo wartet
    const m0 = meldungen().length
    t.java('alpha').einloggen()
    await t.warte(3000)
    t.chk('Direkt nach dem Login startet bravo noch nicht', !t.java('bravo'))
    t.java('alpha').kick(wartung)
    await t.warte(9000)
    t.chk('Kick-Meldung für alpha kommt', kicks('alpha', m0).length === 1, meldungen().slice(m0))
    t.chk('Status: erneuter Versuch in 60s', /Erneuter Versuch in 60s/.test(await t.status('alpha')), await t.status('alpha'))
    t.chk('Im Log: die anderen warten', t.logEnthaelt(/\[alpha\].*erneuter Versuch in 60s \(die anderen warten so lange\)/))
    await t.warte(40000)
    t.chk('Während alpha wartet, versucht sich niemand anders', !t.java('bravo') && !t.java('charlie'), t.javaBots.map((b) => b.username))
    t.chk('Nach 60 s ist wieder alpha dran', await t.warteBis(() => t.javaAlle('alpha').length === 2, 30000))

    // 2) Gleicher Ausfall nochmal (wieder kurz drin, wieder raus): keine zweite Meldung
    const m1 = meldungen().length
    t.java('alpha').einloggen()
    await t.warte(2000)
    t.java('alpha').kick(wartung)
    await t.warte(9000)
    t.chk('Zweiter Kick ohne stabilen Login: keine neue Meldung', kicks('alpha', m1).length === 0, meldungen().slice(m1))
    t.chk('...das steht im Log', t.logEnthaelt(/Kick-Meldung fuer alpha uebersprungen/))
    t.chk('bravo wartet weiter', !t.java('bravo'))

    // 3) Dritter Fehlschlag (MC_QUEUE_HOLD_MAX_FAILS=3): alpha laesst den anderen den Vortritt.
    //    bravo kommt trotzdem erst 5 s nach alphas letztem Versuch (Mindestabstand).
    t.chk('Dritter Versuch von alpha', await t.warteBis(() => t.javaAlle('alpha').length === 3, 70000))
    const alphaVersuch = t.zeit.jetzt()
    await t.warte(1000)
    t.java('alpha').trennen()
    let bravoZeit = null
    const bravoKam = await t.warteBis(() => { if (t.java('bravo')) { bravoZeit = t.zeit.jetzt(); return true } return false }, 20000)
    t.chk('Nach 3 Fehlschlägen ist bravo dran', bravoKam)
    t.chk('...frühestens 5 s nach alphas Versuch', bravoZeit && bravoZeit - alphaVersuch >= 4900, bravoZeit && `${Math.round((bravoZeit - alphaVersuch) / 100) / 10} s`)
    t.chk('Im Log: Vortritt', t.logEnthaelt(/\[alpha\].*3 Versuche hintereinander gescheitert - erst sind die anderen wartenden Accounts dran/))
    t.chk('Status von alpha', /Vortritt/.test(await t.status('alpha')), await t.status('alpha'))

    // bravo haelt -> dann charlie (vor alpha, der hinten ansteht), dann alpha
    const bravoLogin = t.zeit.jetzt()
    t.java('bravo').einloggen()
    let charlieZeit = null
    const charlieKam = await t.warteBis(() => { if (t.java('charlie')) { charlieZeit = t.zeit.jetzt(); return true } return false }, 30000)
    t.chk('Dann charlie (nicht der zurückgestellte alpha)', charlieKam && t.javaAlle('alpha').length === 3)
    t.chk('charlie erst, nachdem bravo 10 s gehalten hat', charlieZeit && charlieZeit - bravoLogin >= 9500, charlieZeit && `${Math.round((charlieZeit - bravoLogin) / 100) / 10} s`)
    t.java('charlie').einloggen()
    t.chk('Danach wieder alpha', await t.warteBis(() => t.javaAlle('alpha').length === 4, 90000))
    t.java('alpha').einloggen()
    t.chk('Alle online', await t.warteBis(async () => (await t.liste()).every((a) => a.status === 'online'), 5000))

    // 4) alpha bleibt jetzt 2 Minuten am Stueck online -> ein neuer Kick ist wieder eine Meldung wert
    await t.warte(130000)
    const m2 = meldungen().length
    t.java('alpha').kick(JSON.stringify({ text: 'Du warst zu lange AFK' }))
    await t.warte(9000)
    t.chk('Nach 2 Min. stabil online: Kick wird wieder gemeldet', kicks('alpha', m2).length === 1, meldungen().slice(m2))
    t.chk('alpha reconnectet', await t.warteBis(() => t.javaAlle('alpha').length === 5, 30000))
    t.java('alpha').einloggen()
    await t.warte(15000)

    // 5) bravo: gemeldet, kurz drin, wieder raus (keine Meldung) - dann selbst Start gedrueckt:
    //    der naechste Kick wird wieder gemeldet
    const m3 = meldungen().length
    t.java('bravo').kick(wartung)
    await t.warte(9000)
    t.chk('bravo: erste Meldung', kicks('bravo', m3).length === 1, meldungen().slice(m3))
    t.chk('bravo reconnectet', await t.warteBis(() => t.javaAlle('bravo').length === 2, 30000))
    t.java('bravo').einloggen()
    await t.warte(2000)
    const m4 = meldungen().length
    t.java('bravo').kick(wartung)
    await t.warte(9000)
    t.chk('bravo: zweiter Kick gleich nach dem Login nicht gemeldet', kicks('bravo', m4).length === 0, meldungen().slice(m4))
    await t.api('POST', '/api/stop/bravo')
    await t.warte(1000)
    await t.api('POST', '/api/start/bravo')
    t.chk('Start gedrückt: bravo verbindet sofort', await t.warteBis(() => t.javaAlle('bravo').length === 3, 10000))
    t.java('bravo').einloggen()
    await t.warte(2000)
    t.java('bravo').kick(wartung)
    await t.warte(9000)
    t.chk('Nach eigenem Start wird der Kick wieder gemeldet', kicks('bravo', m4).length === 1, meldungen().slice(m4))

    clearInterval(aufpasser)
    t.chk('Nie zwei Verbindungsversuche gleichzeitig', maxGleichzeitig <= 1, `${maxGleichzeitig} (${wer})`)
  },
}
