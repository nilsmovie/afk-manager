// Auswahlfeld unter der Account-Übersicht im Discord: Auswählen stoppt einen Account, der an ist, und
// startet einen, der aus ist. Auch auf weiteren Servern, mit denselben Rechten wie !start / !stop,
// und es passiert immer das, was im Eintrag stand (nie aus Versehen das Gegenteil).
const KANAL = 'BEFEHLE'
const MAX = '123456789012345678' // Discord-Nutzer-ID, mit dem Dashboard-Nutzer "max" verknüpft
const viele = Array.from({ length: 24 }, (_, i) => ({ username: `lager${String(i + 1).padStart(2, '0')}`, everJoined: true, stopped: true }))

module.exports = {
  name: 'Discord: Accounts per Auswahlfeld starten und stoppen',
  env: { DISCORD_STATUS_MESSAGE: '1', DISCORD_ALLOWED_ROLE_IDS: 'MOD' },
  accounts: [{ username: 'alpha', everJoined: true }, { username: 'bravo', everJoined: true }, { username: 'charlie', everJoined: true, stopped: true }, { username: '.bed', everJoined: true }, ...viele],
  dateien: {
    'servers.json': { version: 1, defaultServer: { autoChatTemplate: [] }, servers: [{ id: 'lobby', name: 'Lobby', host: 'lobby.test', javaPort: 25570, bedrockPort: null, autoChatTemplate: [] }] },
    'verbindungen.json': { version: 1, connections: [{ username: 'alpha', server: 'lobby', everJoined: true }] },
  },
  async run (t) {
    const uebersicht = () => t.discord.nachrichten(KANAL).filter((m) => (m.embeds || []).some((e) => /Account-Übersicht/.test(e.title || ''))).pop()
    const felder = () => { const m = uebersicht(); return ((m && m.components) || []).map((r) => r.components[0]) }
    const eintraege = () => felder().flatMap((f) => f.options)
    const eintrag = (key) => eintraege().find((o) => o.value.replace(/^(start|stop):/, '') === key)
    const lobby = async () => (await t.liste()).find((a) => a.username === 'alpha').connections[0].status
    const waehle = (wert, opts = {}) => t.discord.auswahl(uebersicht(), wert, { rollen: ['MOD'], ...opts })
    const wartet = (key, aktion, ms = 3000) => t.warteBis(() => eintrag(key).value === `${aktion}:${key}`, ms)
    const nurSelbst = (a) => a.length === 1 && a[0].flags === 64

    await t.alleEinloggenBis(async () => (await t.status('alpha')) === 'online' && (await t.status('bravo')) === 'online' && (await t.status('.bed')) === 'online' && (await lobby()) === 'online', 300000)
    t.chk('Übersicht hat Auswahlfelder', await t.warteBis(() => felder().length === 2 && eintrag('bravo') && eintrag('bravo').description === 'Stoppen – gerade: online' && eintrag('alpha@lobby').value.startsWith('stop'), 60000), felder())

    // ---------- Aufbau ----------
    t.chk('Alle Accounts in der Reihenfolge der Liste, weitere Server direkt darunter', eintraege().slice(0, 6).map((o) => `${o.emoji.name} ${o.label} ${o.value}`).join('|') ===
      '🟢 alpha stop:alpha|🟢 alpha (Lobby) stop:alpha@lobby|🟢 bravo stop:bravo|⚪ charlie start:charlie|🟢 .bed stop:.bed|⚪ lager01 start:lager01' && eintraege().length === 29, eintraege().slice(0, 6))
    t.chk('Mehr als 25: zweites Feld, mit Bereich beschriftet', felder()[0].options.length === 25 && felder()[1].options.length === 4 && /\(1–25\)/.test(felder()[0].placeholder) && /\(26–29\)/.test(felder()[1].placeholder), felder().map((f) => [f.placeholder, f.options.length]))
    t.chk('Discord-Grenzen eingehalten (Längen, eindeutige Werte und Kennungen)', felder().every((f) => f.options.every((o) => o.label.length <= 100 && o.value.length <= 100 && o.description.length <= 100)) && new Set(eintraege().map((o) => o.value)).size === 29 && new Set(felder().map((f) => f.custom_id)).size === 2)

    // ---------- Stoppen und Starten ----------
    const m0 = uebersicht()
    const anzahl = t.discord.nachrichten(KANAL).length
    const kennung = felder()[0].custom_id
    let r = waehle('stop:bravo')
    t.chk('Online ausgewählt -> gestoppt', await t.warteBis(async () => (await t.status('bravo')) === 'gestoppt', 3000) && r.bestaetigt)
    t.chk('Übersicht zeigt es sofort: ⚪, jetzt "Starten"', await wartet('bravo', 'start', 1500) && eintrag('bravo').description === 'Starten – gerade: gestoppt' && /⚪ \*\*bravo\*\* — gestoppt/.test(t.discord.text(uebersicht())), eintrag('bravo'))
    t.chk('Dieselbe Nachricht, keine neue, keine Antwort im Kanal', uebersicht().id === m0.id && t.discord.nachrichten(KANAL).length === anzahl && r.antworten.length === 0, r.antworten)
    t.chk('Kennung ist neu (Discord zeigt das Feld wieder leer)', felder()[0].custom_id !== kennung, felder()[0].custom_id)
    t.chk('Bleibt gestoppt (wie mit !stop)', t.datei('accounts.json').find((a) => a.username === 'bravo').stopped === true)
    t.chk('Die anderen laufen weiter', (await t.status('alpha')) === 'online' && (await t.status('.bed')) === 'online')
    let n = t.javaAlle('bravo').length
    r = waehle('start:bravo')
    t.chk('Gestoppt ausgewählt -> startet', await t.warteBis(() => t.javaAlle('bravo').length === n + 1, 20000))
    t.chk('Verbindet noch: gilt schon als an ("Stoppen")', await wartet('bravo', 'stop'), eintrag('bravo'))
    await t.alleEinloggenBis(async () => (await t.status('bravo')) === 'online', 60000)
    t.chk('Wieder online: Eintrag läuft mit', await t.warteBis(() => eintrag('bravo').emoji.name === '🟢', 20000), eintrag('bravo'))
    waehle('stop:alpha@lobby')
    t.chk('Weiterer Server einzeln: nur dort gestoppt', await t.warteBis(async () => (await lobby()) === 'gestoppt', 3000) && (await t.status('alpha')) === 'online' && await wartet('alpha@lobby', 'start'))
    waehle('stop:.bed')
    t.chk('Bedrock-Account stoppen', await t.warteBis(async () => (await t.status('.bed')) === 'gestoppt', 3000))
    n = t.javaAlle('lager24').length
    waehle('start:lager24', { feld: 1 })
    t.chk('Zweites Feld geht genauso', await t.warteBis(() => t.javaAlle('lager24').length === n + 1, 60000))
    waehle('stop:lager24', { feld: 1 })
    await t.warteBis(async () => (await t.status('lager24')) === 'gestoppt', 3000)
    // mehrere schnell hintereinander
    const edits = uebersicht().edits || 0
    for (const k of ['lager01', 'lager02', 'lager03']) waehle(`start:${k}`)
    t.chk('Drei schnell hintereinander: alle drei an', await t.warteBis(() => ['lager01', 'lager02', 'lager03'].every((k) => eintrag(k).value === `stop:${k}`), 5000))
    for (const k of ['lager01', 'lager02', 'lager03']) waehle(`stop:${k}`)
    await t.warteBis(() => ['lager01', 'lager02', 'lager03'].every((k) => eintrag(k).value === `start:${k}`), 5000)
    t.chk('...mit wenigen Bearbeitungen', (uebersicht().edits || 0) - edits <= 8, (uebersicht().edits || 0) - edits)

    // ---------- Veraltete Übersicht: nie das Gegenteil ----------
    r = waehle('stop:charlie')
    t.chk('Schon gestoppt: Hinweis nur für den, der geklickt hat, bleibt gestoppt', await t.warteBis(() => nurSelbst(r.antworten), 3000) && /schon gestoppt/.test(r.antworten[0].content) && (await t.status('charlie')) === 'gestoppt', r.antworten)
    n = t.javaAlle('alpha').length
    r = waehle('start:alpha')
    t.chk('Schon online: Hinweis, keine neue Verbindung', await t.warteBis(() => nurSelbst(r.antworten), 3000) && /schon gestartet/.test(r.antworten[0].content) && (await t.status('alpha')) === 'online' && t.javaAlle('alpha').length === n, r.antworten)
    r = waehle('start:gibtsnicht')
    t.chk('Account gibt es nicht mehr: Hinweis', await t.warteBis(() => nurSelbst(r.antworten), 3000) && /nicht mehr/.test(r.antworten[0].content), r.antworten)
    r = waehle('quatsch')
    await t.warte(500)
    t.chk('Unbekannter Wert: nichts passiert', !r.bestaetigt && r.antworten.length === 0)

    // ---------- Rechte ----------
    r = waehle('stop:alpha', { rollen: false })
    t.chk('Ohne erlaubte Rolle: abgelehnt', await t.warteBis(() => nurSelbst(r.antworten), 3000) && /keine Berechtigung/.test(r.antworten[0].content) && (await t.status('alpha')) === 'online' && !r.bestaetigt, r.antworten)
    await t.api('POST', '/api/users', { username: 'max', password: 'geheim123', role: 'user', allowedAccounts: ['bravo'], discordUserIds: MAX })
    const alsMax = { rollen: false, id: MAX, autor: 'max_dc' }
    r = waehle('stop:alpha', alsMax)
    t.chk('Verknüpfter Nutzer: fremder Account abgelehnt', await t.warteBis(() => nurSelbst(r.antworten), 3000) && /darfst du nicht bedienen/.test(r.antworten[0].content) && /Deine Accounts: bravo/.test(r.antworten[0].content) && (await t.status('alpha')) === 'online', r.antworten)
    r = waehle('stop:bravo', alsMax)
    t.chk('Verknüpfter Nutzer: eigener Account geht', await t.warteBis(async () => (await t.status('bravo')) === 'gestoppt', 3000) && r.antworten.length === 0)

    // ---------- Discord nimmt die Antwort nicht an ----------
    n = t.javaAlle('bravo').length
    r = waehle('start:bravo', { gescheitert: 40060 })
    await t.warte(3000)
    t.chk('Andere Instanz hat schon geantwortet: hier passiert nichts', t.javaAlle('bravo').length === n && (await t.status('bravo')) === 'gestoppt')
    r = waehle('start:bravo', { gescheitert: 10062 })
    t.chk('Zu spät geantwortet: startet trotzdem', await t.warteBis(() => t.javaAlle('bravo').length === n + 1, 20000) && t.logEnthaelt(/Discord-Klick \(Auswahlfeld bravo\) kam zu spät an/))
    await t.alleEinloggenBis(async () => (await t.status('bravo')) === 'online', 60000)

    // ---------- Andere Nachricht (Antwort auf !list, wenn die Übersicht ausgeschaltet ist) ----------
    const v = uebersicht()
    r = t.discord.auswahl({ ...v, id: 'andere' }, 'stop:bravo', { rollen: ['MOD'] })
    t.chk('Auswahl in einer anderen Übersicht: genau die wird aktualisiert', await t.warteBis(() => r.bearbeitet.length === 1, 3000) && r.bearbeitet[0].components[0].components[0].options.some((o) => o.value === 'start:bravo') && /⚪ \*\*bravo\*\*/.test(r.bearbeitet[0].embeds[0].description), r.bearbeitet.length)

    // ---------- Pausiert = nicht mehr im Feld ----------
    await t.api('POST', '/api/accounts/charlie/pause')
    t.chk('Pausierter Account verschwindet aus dem Feld', await t.warteBis(() => !eintrag('charlie') && eintraege().length === 28, 20000), eintraege().length)

    // ---------- Protokoll ----------
    const audit = (await t.api('GET', '/api/audit?limit=200')).data.entries.filter((e) => e.src === 'discord')
    t.chk('Protokoll: gestartet, gestoppt, mit Dashboard-Nutzer', audit.some((e) => e.action === 'Gestoppt (Auswahl)' && e.target === 'alpha@lobby') && audit.some((e) => e.action === 'Gestartet (Auswahl)' && e.target === 'bravo') && audit.some((e) => e.action === 'Gestoppt (Auswahl)' && e.target === 'bravo' && /als Dashboard-Nutzer „max“/.test(e.detail || '')), audit.slice(0, 8))
    t.chk('Protokoll: Abgelehntes', audit.some((e) => e.action === 'Klick abgelehnt (keine Berechtigung)' && /stop alpha/.test(e.detail || '')) && audit.some((e) => e.action === 'Klick abgelehnt (nicht der eigene Account)' && e.target === 'alpha'))
  },
}
