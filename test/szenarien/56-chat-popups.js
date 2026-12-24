// Popups im Chat (Hover-Text wie im Spiel): Text, Item, Spieler; Format bis 1.21.4 (hoverEvent)
// und ab 1.21.5 (hover_event); ein Popup über mehrere farbige Teile; Sicherheit; Anzeige am
// Computer (Maus) und am Handy (Antippen). Emojis in Javas Schreibweise (Schwert im Stats-Popup)
// und Stellen, die beim Anklicken einen Befehl in die Eingabe legen (suggest_command).
const path = require('path')
module.exports = {
  name: 'Chat-Popups',
  accounts: [{ username: 'alpha', everJoined: true }],
  async run (t) {
    await t.alleEinloggenBis(async () => (await t.status('alpha')) === 'online', 60000)
    const ChatMessage = require(path.join(t.lauf, 'node_modules', 'prismarine-chat'))('1.21.4')
    const bot = t.java('alpha')
    const sag = (text, json) => bot.chatEmpfangen(text, new ChatMessage(json))

    // bis 1.21.4: hoverEvent mit contents; Popup über mehrere farbige Teile (Kinder erben es)
    sag('[Clan] Bob: hallo', { text: '', extra: [
      { text: '[Clan] ', color: 'gray', hoverEvent: { action: 'show_text', contents: { text: 'Clan: ', color: 'gold', extra: [{ text: 'Die Wölfe', color: 'aqua', bold: true }, { text: '\nMitglieder: 12' }] } },
        extra: [] },
      { text: '', hoverEvent: { action: 'show_text', contents: [{ text: 'Rang: ' }, { text: 'VIP', color: 'gold' }] }, extra: [{ text: 'Bo', color: 'green' }, { text: 'b', color: 'dark_green' }] },
      { text: ': hallo' },
    ] })
    // ab 1.21.5: hover_event mit value; Item und Spieler
    sag('Ich zeige: [Schwert] und Bob', { text: 'Ich zeige: ', extra: [
      { text: '[Schwert]', color: 'aqua', hover_event: { action: 'show_item', id: 'minecraft:diamond_sword', count: 1, components: { 'minecraft:custom_name': { text: 'Excalibur', color: 'gold' }, 'minecraft:lore': [{ text: 'Uralt', color: 'gray' }, 'Zeile 2'] } } },
      { text: ' und ' },
      { text: 'Bob', hover_event: { action: 'show_entity', id: 'minecraft:player', uuid: '01234567-89ab-cdef-0123-456789abcdef', name: { text: 'Bob', color: 'green' } } },
      { text: ' / ' },
      { text: 'Tipp', hover_event: { action: 'show_text', value: { text: 'Neu: §6gold§r und normal' } } },
    ] })
    // bis 1.21.4: show_item mit contents, show_entity mit type/id
    sag('alt: [Brot] Zombie', { text: '', extra: [
      { text: '[Brot]', hoverEvent: { action: 'show_item', contents: { id: 'minecraft:bread', count: 5 } } },
      { text: ' Zombie', hoverEvent: { action: 'show_entity', contents: { type: 'minecraft:zombie', id: '11111111-2222-3333-4444-555555555555' } } },
    ] })
    // Wie auf ClashSMP (Stats am Namen, ab 1.21.5 als NBT): Text ohne eigenen Stil in einer gemischten
    // Liste kommt als { "": "..." }, Symbole aus der eigenen Schrift des Servers als Zeichen im privaten Bereich
    sag('Matsch: hi', { text: '', extra: [
      { text: 'Matsch', hover_event: { action: 'show_text', value: { text: '', extra: [
        { '': "MrMatschbirne's Stats\n" },
        { text: '\uE001', color: 'light_purple', font: 'clash:icons' }, { '': ' Rang: ' }, { text: '[Spieler]', color: 'gray' }, { '': '\n' },
        { text: '\uE002', color: 'green', font: 'clash:icons' }, { '': ' Geld: ' }, { text: '$113.43M', color: 'green' }, { '': '\n' },
        { text: '\uE003', color: 'red', font: 'clash:icons' }, { '': ' Kills: ' }, { text: '224', color: 'red' },
      ] } } },
      { text: ': hi' },
    ] })
    // Sicherheit: HTML im Popup, kaputte Farbe, Popup im Popup wird nicht verschachtelt
    sag('böse', { text: 'böse', hoverEvent: { action: 'show_text', contents: { text: '<img src=x onerror=window.__xss=1>', color: 'red;background:url(x)', hoverEvent: { action: 'show_text', contents: 'innen' } } } })
    // Schwert im Popup: als echtes Paket, der Text so geschrieben, wie Java es tut (jedes Emoji als
    // zwei Hälften mit je 3 Bytes). Früher standen dort 6 kaputte Zeichen.
    const mc = require(path.join(t.lauf, 'node_modules', 'minecraft-protocol'))
    const nbt = require(path.join(t.lauf, 'node_modules', 'prismarine-nbt'))
    const T = nbt.string
    const paket = mc.createSerializer({ state: 'play', isServer: true, version: '1.21.11' }).createPacketBuffer({ name: 'system_chat', params: { isActionBar: false, content: nbt.comp({
      text: T('Leonark: gg'),
      hover_event: nbt.comp({ action: T('show_text'), value: nbt.comp({ text: T('@@@@@@ Kills: '), color: T('red'), extra: nbt.list(nbt.comp([{ text: T('16') }])) }) }),
      click_event: nbt.comp({ action: T('suggest_command'), command: T('/msg .Leonark456 ') }),
    }) } })
    Buffer.from('eda0bdedb7a1', 'hex').copy(paket, paket.indexOf('@@@@@@')) // U+1F5E1 wie von Java
    const gelesen = mc.createDeserializer({ state: 'play', isServer: false, version: '1.21.11' }).parsePacketBuffer(paket).data.params.content
    const CM21 = require(path.join(t.lauf, 'node_modules', 'prismarine-chat'))('1.21.11')
    bot.chatEmpfangen('Leonark: gg', CM21.fromNotch(gelesen))

    // Klick legt einen Befehl in die Eingabe: altes und neues Format, Kinder erben ihn, andere Aktionen nicht
    sag('[TPA] Bob möchte zu dir', { text: '', extra: [
      { text: '[TPA] ', clickEvent: { action: 'suggest_command', value: '/tpaccept Bob' }, extra: [{ text: 'Bo', color: 'green' }, { text: 'b', color: 'aqua' }, { text: ' [Link]', clickEvent: { action: 'open_url', value: 'https://example.org' } }] },
      { text: ' [Sofort]', color: 'red', clickEvent: { action: 'run_command', value: '/spawn' } },
      { text: ' möchte zu dir' },
    ] })
    sag('Klickböse', { text: 'Klickböse', click_event: { action: 'suggest_command', command: '/say "><img src=x onerror=window.__xss=1>\n§c' + 'x'.repeat(400) } })
    // ohne Popup und ohne Farbe: keine Stücke (wie bisher)
    sag('schlicht', { text: 'schlicht' })
    await t.warte(3000)

    const h = (await t.api('GET', '/api/chat-state')).data.history
    const find = (re) => h.find((x) => re.test(x.text))
    const clan = find(/\[Clan\] Bob/)
    const segs = clan && clan.segs
    const seg = (txt) => segs.find((x) => x.t.includes(txt))
    t.chk('Clan: Popup am [Clan]-Teil', seg('[Clan]') && seg('[Clan]').h && seg('[Clan]').h.k === 'text', segs)
    t.chk('Clan: Popup-Text mit Farben und Zeilenumbruch', seg('[Clan]') && JSON.stringify(seg('[Clan]').h.segs).includes('Die Wölfe') && seg('[Clan]').h.segs.some((x) => x.c === '#55FFFF' && x.b) && seg('[Clan]').h.segs.some((x) => x.t.includes('\nMitglieder: 12')), seg('[Clan]') && seg('[Clan]').h)
    const bo = segs && segs.findIndex((x) => x.t === 'Bo')
    t.chk('Name in zwei Farben: erstes Stück hat das Popup, zweites verweist darauf', bo >= 0 && segs[bo].h && segs[bo].h.k === 'text' && segs[bo + 1].t === 'b' && segs[bo + 1].h === bo, segs)
    t.chk('Teil ohne Popup hat keins', seg(': hallo') && seg(': hallo').h === undefined)
    const zeig = find(/Ich zeige/)
    const s2 = zeig && zeig.segs
    const sw = s2 && s2.find((x) => x.t === '[Schwert]')
    t.chk('1.21.5: Item-Popup (Art, eigener Name, Beschreibung)', sw && sw.h && sw.h.k === 'item' && sw.h.id === 'diamond_sword' && JSON.stringify(sw.h.name).includes('Excalibur') && sw.h.lore.length === 2, sw && sw.h)
    const bob = s2 && s2.find((x) => x.t === 'Bob')
    t.chk('1.21.5: Spieler-Popup (Name, Art, UUID)', bob && bob.h && bob.h.k === 'entity' && bob.h.type === 'player' && bob.h.uuid === '01234567-89ab-cdef-0123-456789abcdef' && JSON.stringify(bob.h.name).includes('Bob'), bob && bob.h)
    const tipp = s2 && s2.find((x) => x.t === 'Tipp')
    t.chk('1.21.5: Text-Popup mit §-Codes', tipp && tipp.h && tipp.h.segs.some((x) => x.t === 'gold' && x.c === '#FFAA00'), tipp && tipp.h)
    const alt = find(/alt: \[Brot\]/)
    const brot = alt && alt.segs.find((x) => x.t === '[Brot]')
    t.chk('bis 1.21.4: Item mit Anzahl', brot && brot.h && brot.h.k === 'item' && brot.h.id === 'bread' && brot.h.count === 5, brot && brot.h)
    const zombie = alt && alt.segs.find((x) => x.t === ' Zombie')
    t.chk('bis 1.21.4: Wesen mit Art und UUID', zombie && zombie.h && zombie.h.k === 'entity' && zombie.h.type === 'zombie' && zombie.h.uuid === '11111111-2222-3333-4444-555555555555', zombie && zombie.h)
    const matsch = find(/^Matsch: hi$/)
    const mh = matsch && matsch.segs && matsch.segs[0].h
    const mtext = mh && mh.segs ? mh.segs.map((x) => x.t).join('') : ''
    t.chk('Stats-Popup: Überschrift, Beschriftungen und Zeilen (Text in { "": ... })', /^MrMatschbirne's Stats\n.* Rang: \[Spieler\]\n.* Geld: \$113\.43M\n.* Kills: 224$/s.test(mtext), mtext)
    const boese = find(/^böse$/)
    const bh = boese && boese.segs && boese.segs[0].h
    t.chk('Sicherheit: Text bleibt Text, kaputte Farbe weg, kein Popup im Popup', bh && bh.segs[0].t.includes('<img') && bh.segs.every((x) => !x.c && x.h === undefined), bh)
    t.chk('Ohne Popup und Farbe: keine Stücke', !find(/^schlicht$/).segs)
    const leo = find(/^Leonark: gg$/)
    const leoText = leo && leo.segs && leo.segs[0].h && leo.segs[0].h.segs.map((x) => x.t).join('')
    t.chk('Schwert im Popup richtig gelesen (Javas Schreibweise)', leoText === '\u{1F5E1} Kills: 16', leoText)
    t.chk('Klick 1.21.5: Befehl für die Eingabe', leo && leo.segs[0].q === '/msg .Leonark456 ', leo && leo.segs)
    const tpa = find(/^\[TPA\] Bob/)
    const q = (txt) => { const x = tpa.segs.find((y) => y.t.includes(txt)); return x && (typeof x.q === 'number' ? tpa.segs[x.q].q : x.q) }
    t.chk('Klick bis 1.21.4: Teil und Teile darin', q('[TPA]') === '/tpaccept Bob' && q('Bo') === '/tpaccept Bob' && tpa.segs.find((x) => x.t === 'b').q === 0, tpa.segs)
    t.chk('Andere Klick-Aktionen (Link, Sofort-Befehl): nichts für die Eingabe', q('[Link]') === undefined && q('[Sofort]') === undefined && q('möchte') === undefined, tpa.segs)
    const kb = find(/^Klickböse$/)
    t.chk('Klick-Text: ohne Steuerzeichen und §, höchstens 256 Zeichen', kb.segs[0].q.length === 256 && !/[\n§]/.test(kb.segs[0].q), kb.segs)

    // ---------- Browser ----------
    let playwright
    try { playwright = require('playwright') } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
    const { chromium, devices } = playwright
    const base = `http://127.0.0.1:${process.env.PORT}`
    const shot = process.env.TEST_SCREENSHOTS
    const browser = await chromium.launch()
    const keks = async () => {
      const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
      return [{ name: k, value: v, domain: '127.0.0.1', path: '/' }]
    }
    const seite = async (opts) => {
      const ctx = await browser.newContext(opts)
      await ctx.addCookies(await keks())
      const p = await ctx.newPage()
      p.fehler = []
      p.on('pageerror', (e) => p.fehler.push(e.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/`)
      await p.waitForSelector('#chatlog .chat-hov', { timeout: 400000 })
      return { ctx, p }
    }
    const popup = (p) => p.evaluate(() => { const el = document.getElementById('chatHover'); const r = el.getBoundingClientRect(); return { hidden: el.hidden, text: el.textContent, html: el.innerHTML, l: r.left, r: r.right, t: r.top, b: r.bottom, vw: window.innerWidth, vh: window.innerHeight } })
    const stelle = async (p, txt) => (await p.evaluateHandle((x) => [...document.querySelectorAll('#chatlog .chat-hov')].find((e) => e.textContent === x), txt)).asElement()

    // Computer
    let { ctx, p } = await seite({ viewport: { width: 1280, height: 900 } })
    t.chk('Computer: Stellen mit Popup gepunktet unterstrichen', await p.$eval('#chatlog .chat-hov', (el) => getComputedStyle(el).textDecorationStyle === 'dotted'))
    t.chk('Computer: Teile ohne Popup nicht markiert', await p.evaluate(() => ![...document.querySelectorAll('#chatlog .chat-hov')].some((e) => e.textContent.includes(': hallo') || e.textContent === 'schlicht')))
    await (await stelle(p, '[Clan] ')).hover()
    let k = await popup(p)
    t.chk('Maus auf [Clan]: Popup mit Text', !k.hidden && /Clan: Die Wölfe/.test(k.text) && /Mitglieder: 12/.test(k.text), k.text)
    t.chk('... ganz im Bild', k.l >= 0 && k.t >= 0 && k.r <= k.vw && k.b <= k.vh, k)
    if (shot) await p.screenshot({ path: `${shot}/chat-popup.png` })
    await (await stelle(p, 'b')).hover()
    t.chk('Zweite Farbe des Namens: dasselbe Popup', /Rang: VIP/.test((await popup(p)).text))
    await (await stelle(p, '[Schwert]')).hover()
    k = await popup(p)
    t.chk('Item-Popup: Name, Beschreibung, Art', !k.hidden && /Excalibur/.test(k.text) && /Uralt/.test(k.text) && /minecraft:diamond_sword/.test(k.text), k.text)
    await (await stelle(p, 'Bob')).hover()
    t.chk('Spieler-Popup: Name und UUID', /Bob/.test((await popup(p)).text) && /01234567-89ab/.test((await popup(p)).text))
    await (await stelle(p, 'böse')).hover()
    t.chk('Kein eingeschleustes HTML', await p.evaluate(() => !window.__xss && !document.querySelector('#chatHover img[src="x"]')))
    await (await stelle(p, 'Matsch')).hover()
    k = await popup(p)
    const zeilen = await p.evaluate(() => { const el = document.getElementById('chatHover'); return Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)) })
    t.chk('Stats-Popup: 4 Zeilen wie im Spiel, nichts gequetscht', /MrMatschbirne's Stats/.test(k.text) && /Rang: \[Spieler\]/.test(k.text) && /Geld: \$113\.43M/.test(k.text) && zeilen >= 4, { text: k.text, zeilen })
    t.chk('Stats-Popup: Symbole aus der Server-Schrift weggelassen (keine Kästchen)', !/[\uE000-\uF8FF]/.test(k.text))
    if (shot) await (await p.$('#chatHover')).screenshot({ path: `${shot}/chat-popup-stats.png` })
    await p.mouse.move(5, 5)
    t.chk('Maus weg: Popup weg', (await popup(p)).hidden)
    // Klick hält es offen, Klick woanders schließt
    await (await stelle(p, 'Tipp')).click()
    await p.mouse.move(5, 5)
    t.chk('Angeklickt: bleibt offen', !(await popup(p)).hidden && /gold und normal/.test((await popup(p)).text))
    await p.mouse.click(5, 5)
    t.chk('Klick woanders: zu', (await popup(p)).hidden)
    // Klick auf eine Stelle mit Befehl: liegt in der Eingabe, abgeschickt wird nichts
    const eingabe = (p) => p.evaluate(() => { const i = document.getElementById('chatInput'); return { wert: i.value, fokus: document.activeElement === i, ende: i.selectionStart === i.value.length } })
    const befehlsStelle = async (p, txt) => (await p.evaluateHandle((x) => [...document.querySelectorAll('#chatlog .chat-cmd')].find((e) => e.textContent === x), txt)).asElement()
    const gesendet = bot.gesendet.length
    await p.fill('#chatInput', 'angefangen')
    await (await befehlsStelle(p, 'b')).click()
    let ein = await eingabe(p)
    t.chk('Klick: Befehl steht in der Eingabe, Cursor am Ende', ein.wert === '/tpaccept Bob' && ein.fokus && ein.ende, ein)
    await p.waitForTimeout(300)
    t.chk('...und wird nicht von selbst abgeschickt', bot.gesendet.length === gesendet, bot.gesendet)
    await p.keyboard.press('Enter')
    t.chk('Enter schickt ihn ab', await t.warteBis(() => bot.gesendet.includes('/tpaccept Bob'), 20000), bot.gesendet)
    await p.waitForFunction(() => document.getElementById('chatInput').value === '')
    await (await befehlsStelle(p, 'Leonark: gg')).hover()
    k = await popup(p)
    t.chk('Name mit Popup und Klick: Popup beim Draufzeigen mit Schwert', !k.hidden && k.text === '\u{1F5E1} Kills: 16', k.text)
    if (shot) await (await p.$('#chatHover')).screenshot({ path: `${shot}/chat-popup-schwert.png` })
    await (await befehlsStelle(p, 'Leonark: gg')).click()
    t.chk('...Klick legt den Befehl in die Eingabe (Leerzeichen am Ende bleibt)', (await eingabe(p)).wert === '/msg .Leonark456 ', await eingabe(p))
    await p.fill('#chatInput', '')
    await (await befehlsStelle(p, 'Klickböse')).click()
    t.chk('Kein eingeschleustes HTML über den Klick-Text', (await eingabe(p)).wert.startsWith('/say "><img') && await p.evaluate(() => !window.__xss && !document.querySelector('#chatlog img')))
    t.chk('Link und Sofort-Befehl sind nicht anklickbar', await p.evaluate(() => ![...document.querySelectorAll('#chatlog .chat-cmd')].some((e) => /Link|Sofort/.test(e.textContent))))
    // Text markieren (zum Kopieren) ist kein Klick
    await p.fill('#chatInput', 'bleibt')
    const box = await (await befehlsStelle(p, 'Leonark: gg')).boundingBox()
    await p.mouse.move(box.x + 2, box.y + box.height / 2)
    await p.mouse.down()
    await p.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 4 })
    await p.mouse.up()
    t.chk('Text markieren ändert die Eingabe nicht', (await eingabe(p)).wert === 'bleibt', await eingabe(p))
    t.chk('Computer: keine JS-Fehler', p.fehler.length === 0, p.fehler)
    await ctx.close()

    // Handy
    const iphone = { ...devices['iPhone 13'] }
    delete iphone.defaultBrowserType
    ;({ ctx, p } = await seite(iphone))
    await (await stelle(p, '[Schwert]')).tap()
    k = await popup(p)
    t.chk('Handy: Antippen zeigt das Popup', !k.hidden && /Excalibur/.test(k.text), k)
    t.chk('Handy: ganz im Bild', k.l >= 0 && k.r <= k.vw && k.t >= 0 && k.b <= k.vh, k)
    if (shot) await p.screenshot({ path: `${shot}/chat-popup-handy.png` })
    await (await stelle(p, '[Schwert]')).tap()
    t.chk('Handy: nochmal antippen schließt', (await popup(p)).hidden)
    await (await stelle(p, 'Bob')).tap()
    await p.tap('h2')
    t.chk('Handy: woanders antippen schließt', (await popup(p)).hidden)
    await (await befehlsStelle(p, 'Leonark: gg')).tap()
    k = await popup(p)
    t.chk('Handy: erstes Antippen zeigt Popup und Hinweis, Eingabe bleibt leer', /Kills: 16/.test(k.text) && /Nochmal antippen: \/msg \.Leonark456/.test(k.text) && (await eingabe(p)).wert === '', k.text)
    if (shot) await p.screenshot({ path: `${shot}/chat-klick-handy.png` })
    await (await befehlsStelle(p, 'Leonark: gg')).tap()
    t.chk('Handy: zweites Antippen legt den Befehl in die Eingabe', (await eingabe(p)).wert === '/msg .Leonark456 ' && (await popup(p)).hidden, await eingabe(p))
    await (await befehlsStelle(p, '[TPA] ')).tap()
    t.chk('Handy: ohne Popup reicht einmal antippen', (await eingabe(p)).wert === '/tpaccept Bob', await eingabe(p))
    t.chk('Handy: keine JS-Fehler', p.fehler.length === 0, p.fehler)
    await ctx.close()
    await browser.close()
  },
}
