// Status-Nachricht im Discord: eine Account-Übersicht, die immer ganz unten im Bot-Kanal steht.
// Phase 1: erscheint beim Start, wird bei Statuswechseln bearbeitet (nicht neu geschickt), kommt
//          nach 5 anderen Nachrichten und kurzer Ruhe stumm neu (alte wird gelöscht), bei Dauer-
//          Geschreibsel spätestens nach 60 s; kein Hin-und-her mit den eigenen Nachrichten;
//          !list holt sie sofort; von Hand gelöscht -> kommt wieder; Discord-Störung und fehlende
//          Rechte; Bearbeitungen werden gebündelt. Die Meldungen gehen hier in denselben Kanal.
// Phase 2: nach einem Neustart wird die alte gelöscht und eine neue geschickt; beim Beenden
//          (SIGTERM) steht danach "AFK-Manager ist aus" drin.
// Phase 3: die "aus"-Nachricht wird beim nächsten Start ersetzt.
const path = require('path')
const fs = require('fs')
const KANAL = 'BEFEHLE'
const istUebersicht = (m) => (m.embeds || []).some((e) => /Account-Übersicht|AFK-Manager ist aus/.test(e.title || ''))

module.exports = {
  name: 'Status-Nachricht im Discord',
  phasen: 3,
  env: { DISCORD_STATUS_MESSAGE: '1', DISCORD_NOTIFY_CHANNEL_ID: KANAL },
  accounts: [{ username: 'alpha', everJoined: true }, { username: 'bravo', everJoined: true }],
  async run (t) {
    const sichtbar = () => t.discord.nachrichten(KANAL).filter(istUebersicht)
    const geloescht = () => t.discord.geloescht(KANAL).filter(istUebersicht)
    const aktuell = () => sichtbar()[0]
    const titel = () => { const m = aktuell(); return m ? m.embeds[0].title : '' }
    const text = () => { const m = aktuell(); return m ? t.discord.text(m) : '' }
    const alleBisher = () => t.discord.nachrichten(KANAL).length + t.discord.geloescht(KANAL).length
    // wartet, bis eine NEUE Übersicht (andere ID als vorher) unten steht
    const neuUnten = async (alteId, ms) => t.warteBis(() => sichtbar().length === 1 && aktuell().id !== alteId, ms)
    // ID der Übersicht am Ende einer Phase merken (die Datei des Servers ist beim Start der
    // nächsten Phase schon überschrieben, wenn das Szenario losläuft)
    const merkeDatei = path.join(t.lauf, '.status-id-vorher')
    const merke = () => fs.writeFileSync(merkeDatei, aktuell().id)
    const gemerkt = () => { try { return fs.readFileSync(merkeDatei, 'utf8').trim() } catch (_) { return null } }
    const ruhig = async () => {
      // bis sich nichts mehr tut: 20 s (Spielzeit) lang keine neue Nachricht im Kanal
      let n = -1
      for (let i = 0; i < 30; i++) {
        const jetzt = alleBisher()
        if (jetzt === n) return true
        n = jetzt
        await t.warte(20000)
      }
      return false
    }

    if (t.PHASE === 1) {
      t.chk('Übersicht erscheint im Bot-Kanal', await t.warteBis(() => sichtbar().length === 1, 60000), sichtbar().length)
      t.chk('Konsole: Hinweis, wo sie steht', await t.warteBis(() => t.logEnthaelt(/Discord-Status: Übersicht steht immer unten in Kanal BEFEHLE/), 5000))
      await t.alleEinloggenBis(async () => (await t.status('alpha')) === 'online' && (await t.status('bravo')) === 'online')
      t.chk('Beide online -> Übersicht zeigt (2/2 online)', await t.warteBis(() => /\(2\/2 online\)/.test(titel()) && /🟢 \*\*alpha\*\*.*online/.test(text()) && /🟢 \*\*bravo\*\*/.test(text()), 60000), text())
      const m0 = aktuell()
      t.chk('Fußzeile und Uhrzeit', m0.embeds[0].footer && /Aktualisiert sich von selbst/.test(m0.embeds[0].footer.text) && !!m0.embeds[0].timestamp, m0.embeds[0])
      t.chk('Chat-Quelle markiert', /\*\*alpha\*\* \*\(Chat-Quelle\)\*/.test(text()), text())
      t.chk('Start-Meldung + Übersicht: Kanal kommt zur Ruhe', await ruhig())
      t.chk('Immer genau eine Übersicht sichtbar', sichtbar().length === 1, sichtbar().map((m) => m.id))

      // ---- Statuswechsel: bearbeiten, nicht neu schicken ----
      let vorher = aktuell()
      let anzahl = alleBisher()
      await t.api('POST', '/api/stop/bravo')
      t.chk('bravo gestoppt -> Übersicht bearbeitet (1/2, ⚪ bravo)', await t.warteBis(() => /\(1\/2 online\)/.test(titel()) && /⚪ \*\*bravo\*\* — gestoppt/.test(text()), 30000), text())
      t.chk('... dieselbe Nachricht, keine neue', aktuell().id === vorher.id && alleBisher() === anzahl && (aktuell().edits || 0) > (vorher.edits || 0), { vorher: vorher.id, jetzt: aktuell().id, anzahl, jetztAnzahl: alleBisher() })
      const stempelVorher = vorher.embeds[0].timestamp
      t.chk('... Uhrzeit "Stand" neu', aktuell().embeds[0].timestamp !== stempelVorher, [stempelVorher, aktuell().embeds[0].timestamp])
      await t.api('POST', '/api/start/bravo')
      await t.alleEinloggenBis(async () => (await t.status('bravo')) === 'online')
      t.chk('bravo wieder online -> (2/2)', await t.warteBis(() => /\(2\/2 online\)/.test(titel()), 30000), titel())
      t.chk('... immer noch dieselbe Nachricht', aktuell().id === vorher.id, aktuell().id)
      t.chk('Kanal ruhig', await ruhig())

      // ---- Erst nach 5 anderen Nachrichten (+ kurzer Ruhe) neu unten, alte gelöscht ----
      // (Die Start-Meldungen im Kanal zählen schon mit - mit !list frisch anfangen)
      vorher = aktuell()
      t.discord.befehl('!list')
      t.chk('frisch per !list', await neuUnten(vorher.id, 3000))
      await ruhig()
      vorher = aktuell()
      const schreibe = async (anzahl, wort = 'nachricht') => { for (let i = 0; i < anzahl; i++) { t.discord.befehl(`${wort} ${i + 1}`); await t.warte(1000) } }
      await schreibe(4, 'hallo')
      await t.warte(20000)
      t.chk('4 Nachrichten: bleibt, wo sie ist', aktuell().id === vorher.id)
      t.discord.befehl('hallo 5')
      await t.warte(5000)
      t.chk('5. Nachricht: 5 s danach noch die alte (wartet auf Ruhe)', aktuell().id === vorher.id)
      t.chk('... nach ~10 s neu unten', await neuUnten(vorher.id, 15000), aktuell().id)
      t.chk('... alte gelöscht', geloescht().some((m) => m.id === vorher.id))
      t.chk('... stumm geschickt (keine Push-Benachrichtigung)', aktuell().flags === 4096, aktuell().flags)
      t.chk('... Inhalt gleich (2/2 online)', /\(2\/2 online\)/.test(titel()), titel())
      t.chk('... ID gemerkt (discord-status.json)', (t.datei('discord-status.json') || {}).messageId === aktuell().id, t.datei('discord-status.json'))

      // ---- Kein Hin und Her: die eigene neue Nachricht löst nichts aus ----
      vorher = aktuell()
      anzahl = alleBisher()
      await t.warte(120000)
      t.chk('2 Minuten Ruhe: kein erneutes Schicken', aktuell().id === vorher.id && alleBisher() === anzahl, { anzahl, jetzt: alleBisher() })

      // ---- Der Zähler fängt nach dem Neu-Schicken von vorn an ----
      vorher = aktuell()
      await schreibe(3)
      await t.warte(20000)
      t.chk('Danach 3 Nachrichten: bleibt', aktuell().id === vorher.id)
      await schreibe(2)
      t.chk('... 2 weitere (zusammen 5): neu unten', await neuUnten(vorher.id, 20000))

      // ---- Befehl + Antwort des Bots zählen zusammen als eine Nachricht ----
      await ruhig()
      vorher = aktuell()
      t.discord.befehl('eine Nachricht')
      await t.warte(1000)
      const c1 = t.discord.befehl('!mc')
      await t.warte(1000)
      const c2 = t.discord.befehl('!mc')
      await t.warte(1000)
      t.chk('Befehle wurden beantwortet', c1.antworten.length === 1 && c2.antworten.length === 1, [c1.antworten, c2.antworten])
      await t.warte(20000)
      t.chk('1 Nachricht + 2 Befehle (mit Antworten): bleibt', aktuell().id === vorher.id)
      await schreibe(2)
      t.chk('... 2 weitere (zusammen 5): neu unten', await neuUnten(vorher.id, 20000))

      // ---- 5 Nachrichten kurz hintereinander: nur einmal neu ----
      await ruhig()
      vorher = aktuell()
      const geloeschtVorher = geloescht().length
      for (let i = 0; i < 7; i++) { t.discord.befehl(`schnell ${i}`); await t.warte(4000) }
      t.chk('während geschrieben wird: bleibt, wo sie ist', aktuell().id === vorher.id)
      t.chk('danach: einmal neu unten', await neuUnten(vorher.id, 15000))
      await t.warte(30000)
      t.chk('... genau einmal (eine alte gelöscht)', geloescht().length === geloeschtVorher + 1 && sichtbar().length === 1, { vorher: geloeschtVorher, jetzt: geloescht().length })

      // ---- Dauer-Geschreibsel: nach 5 Nachrichten spätestens 60 s später trotzdem nach unten ----
      vorher = aktuell()
      let zwischendurch = false
      for (let i = 0; i < 18; i++) {
        t.discord.befehl(`spam ${i}`)
        await t.warte(5000)
        if (aktuell().id !== vorher.id) zwischendurch = true
      }
      t.chk('Dauer-Geschreibsel (90 s): kommt zwischendurch nach unten', zwischendurch)
      t.chk('... aber nicht ständig (höchstens 2x)', geloescht().length - geloeschtVorher - 1 <= 2 && sichtbar().length === 1, geloescht().length - geloeschtVorher - 1)
      await ruhig()

      // ---- Andere Bots/Webhooks zählen mit ----
      vorher = aktuell()
      for (let i = 0; i < 5; i++) t.discord.fremdbot(`Nachricht ${i} von einem anderen Bot`)
      t.chk('5x anderer Bot -> neu unten', await neuUnten(vorher.id, 20000))

      // ---- !list holt sie sofort ----
      await ruhig()
      vorher = aktuell()
      const b = t.discord.befehl('!list')
      t.chk('!list: sofort neu unten (ohne 5 Nachrichten und Ruhe)', await neuUnten(vorher.id, 2000), aktuell().id)
      t.chk('!list: keine eigene Antwort mehr', b.antworten.length === 0, b.antworten)
      t.chk('!status geht genauso', await (async () => { const v = aktuell(); t.discord.befehl('!status'); return neuUnten(v.id, 2000) })())
      await ruhig()

      // ---- Von Hand gelöscht -> kommt wieder (auch ohne 5 Nachrichten) ----
      vorher = aktuell()
      t.discord.loeschen(vorher.id)
      t.chk('Von Hand gelöscht -> kommt nach kurzer Zeit wieder', await neuUnten(vorher.id, 20000) && sichtbar().length === 1)
      await ruhig()

      // ---- Discord-Störung: danach wieder genau eine ----
      vorher = aktuell()
      t.discord.offline('stoerung')
      await schreibe(5, 'während der Störung')
      await t.warte(40000)
      t.chk('Störung: alte bleibt stehen', aktuell().id === vorher.id)
      t.discord.offline(false)
      t.chk('Störung vorbei: neu unten, genau eine', await neuUnten(vorher.id, 90000) && sichtbar().length === 1, sichtbar().map((m) => m.id))
      await ruhig()

      // ---- Bot darf nicht schreiben: einmal Hinweis, Pause, !list versucht es sofort wieder ----
      vorher = aktuell()
      t.discord.kaputt(KANAL)
      await schreibe(6, 'ohne Rechte')
      await t.warte(60000)
      const hinweise = t.log.filter((z) => /Discord-Status: Senden in Kanal BEFEHLE geht nicht/.test(z)).length
      t.chk('Keine Rechte: genau ein Hinweis in der Konsole', hinweise === 1, hinweise)
      t.chk('Keine Rechte: alte bleibt', aktuell().id === vorher.id)
      t.discord.kaputt(KANAL, false)
      t.discord.befehl('!list')
      t.chk('Rechte wieder da + !list: sofort neu unten', await neuUnten(vorher.id, 3000))
      await ruhig()

      // ---- Bearbeitungen werden gebündelt (Modul direkt) ----
      const { createStatusMessage } = require(path.join(t.lauf, 'discord-status.js'))
      let n = 0
      const edits = []
      const fake = { channels: { fetch: async () => ({ send: async () => ({ id: 'x1' }), messages: { edit: async (id, p) => edits.push(p), delete: async () => {} } }) } }
      const sm = createStatusMessage({ client: fake, channelId: 'K', file: null, build: () => ({ embeds: [{ title: `n=${n}` }] }), log: () => {} })
      sm.start()
      await t.warte(2000)
      for (let i = 0; i < 25; i++) { n++; sm.changed(); await t.warte(300) }
      await t.warte(12000)
      t.chk('25 Änderungen in 7,5 s -> höchstens 3 Bearbeitungen', edits.length >= 1 && edits.length <= 3, edits.length)
      t.chk('... die letzte zeigt den neuesten Stand', edits.length && edits[edits.length - 1].embeds[0].title === 'n=25', edits.map((e) => e.embeds[0].title))
      await sm.shutdown({ title: 'aus' }, 1000)
      merke()
    }

    if (t.PHASE === 2) {
      const alt = gemerkt()
      t.chk('Neustart: alte ID bekannt', !!alt)
      t.chk('Neustart: alte gelöscht, neue unten', await t.warteBis(() => sichtbar().length === 1 && aktuell().id !== alt && geloescht().some((m) => m.id === alt), 60000), { alt, sichtbar: sichtbar().map((m) => m.id) })
      await t.alleEinloggenBis(async () => (await t.status('alpha')) === 'online' && (await t.status('bravo')) === 'online')
      t.chk('Neustart: zeigt (2/2 online)', await t.warteBis(() => /\(2\/2 online\)/.test(titel()), 60000), titel())
      await ruhig()

      // ---- Beenden (wie systemctl stop/restart): als "aus" markieren ----
      const id = aktuell().id
      const echtExit = process.exit
      let code = null
      process.exit = (c) => { code = c }
      try {
        process.emit('SIGTERM')
        t.chk('SIGTERM: Prozess wird beendet', await t.warteBis(() => code === 0, 10000), code)
      } finally {
        process.exit = echtExit
      }
      t.chk('SIGTERM: Übersicht zeigt "AFK-Manager ist aus"', aktuell() && aktuell().id === id && /AFK-Manager ist aus/.test(titel()), titel())
      t.chk('SIGTERM: kein Auswahlfeld mehr (niemand würde antworten)', (aktuell().components || []).length === 0, aktuell().components)
      // danach passiert nichts mehr (der Prozess wäre weg)
      t.discord.befehl('nach dem Beenden')
      await t.warte(30000)
      t.chk('nach dem Beenden: nichts Neues mehr', aktuell().id === id && /AFK-Manager ist aus/.test(titel()))
      merke()
    }

    if (t.PHASE === 3) {
      const alt = gemerkt()
      t.chk('Start nach dem Beenden: "aus"-Nachricht ersetzt', await t.warteBis(() => sichtbar().length === 1 && aktuell().id !== alt && /Account-Übersicht/.test(titel()) && geloescht().some((m) => m.id === alt), 60000), { alt, titel: titel() })
      t.chk('... Datei zeigt auf die neue', (t.datei('discord-status.json') || {}).messageId === aktuell().id)
      t.chk('... keine "aus"-Nachricht mehr sichtbar', !sichtbar().some((m) => /AFK-Manager ist aus/.test(m.embeds[0].title)))
    }
  },
}
