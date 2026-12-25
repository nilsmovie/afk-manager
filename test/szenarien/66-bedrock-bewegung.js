// Bedrock-Accounts bewegen sich selbst: Fallen nach einem Teleport (Bestätigung, Boden, abgebaute
// Blöcke), Rückstoß, Wasser, Leitern, eigene Blöcke des Servers, Platzhalter-Chunks, Bremse bei
// Zurücksetzen, Fahrzeuge, Tod - gegen einen Nachbau von Geyser (test/lib/geyser-nachbau.js) und mit
// echten Paketbytes. Dazu Schleichen, Links- und Rechtsklick über das Dashboard.
const EventEmitter = require('events')
const bewegung = require('../../bedrock-bewegung')
const bloecke = require('../../bedrock-bloecke')
const { GeyserNachbau, bytes } = require('../lib/geyser-nachbau')

const V = '1.26.60'
const LUFT = { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0 }
const item = (id, count = 1) => ({ network_id: id, count, metadata: 0, has_stack_id: false, block_runtime_id: 0, extra: { has_nbt: false, can_place_on: [], can_destroy: [] } })
const REGISTRY = [['diamond', 304], ['bread', 261], ['bow', 330]].map(([name, id]) => ({ name: `minecraft:${name}`, runtime_id: id }))
const rund = (n) => Math.round(n * 1000) / 1000

// Ein Account im Nachbau: Bedrock-Client (nur Bytes) <-> Geyser-Nachbau, Zeit von Hand
function aufbau ({ block, start = {}, chunks = true, pos = [8.5, 64.5, 8.5], spawn = true } = {}) {
  const b = bytes(V)
  let zeit = 1e12
  const client = new EventEmitter()
  client.options = { version: V }
  client.gelesen = []
  client.readPacket = (buf) => client.gelesen.push(buf)
  const gesendet = []
  let geyser
  client.queue = (name, params) => {
    gesendet.push([name, params])
    const p = b.lesen(b.schreiben(name, params)) // echte Bytes hin und zurück
    if (name === 'player_auth_input') geyser.eingabe(p.params)
  }
  const logs = []
  const meldungen = []
  const m = bewegung.anbinden(client, { log: (x) => logs.push(x), melden: (was, d) => meldungen.push([was, d]), takt: false, jetzt: () => zeit })
  geyser = new GeyserNachbau({ version: V, id: 7, senden: (name, params) => client.readPacket(b.schreiben(name, params)), block })
  client.emit('start_game', { entity_id: 7n, runtime_entity_id: 7n, rotation: { x: 0, z: 0 }, block_properties: [], block_network_ids_are_hashes: false, ...start })
  m.setzeTabelle(bloecke.tabelle(V))
  if (chunks) for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) geyser.chunk(x, z)
  if (spawn) client.emit('spawn')
  if (pos) geyser.teleport(...pos, 'reset')
  const w = {
    m, client, geyser, gesendet, logs, meldungen,
    ticks (n) { for (let i = 0; i < n; i++) { zeit += 50; m.tick() } return w },
    warte (ms) { zeit += ms; return w },
    y: () => rund(geyser.pos.y),
    eingaben: () => gesendet.filter(([n]) => n === 'player_auth_input').map(([, p]) => p),
    hat: (taste) => w.eingaben().filter((p) => p.input_data.includes(taste)).length,
  }
  return w
}

module.exports = {
  name: 'Bedrock: Fallen, Schleichen und Klicks',
  accounts: [{ username: 'java1', everJoined: true }, { username: '.eins', everJoined: true }],
  dateien: {
    'item-icons/de_de.json': JSON.stringify({ 'item.minecraft.diamond': 'Diamant', 'item.minecraft.bread': 'Brot', 'item.minecraft.bow': 'Bogen' }),
  },
  async run (t) {
    const tab = bloecke.tabelle(V)
    const nr = (name, k = 0) => tab.start[tab.namen.indexOf(name)] + k
    const flach = (oben = 'stone') => (x, y) => (y < 63 ? nr('stone') : y === 63 ? nr(oben) : nr('air'))

    // ---------- Daten ----------
    const proto = bewegung.protokoll(V)
    t.chk('Pakete dieser Version sind so aufgebaut wie erwartet', bewegung.pruefeAufbau(proto.types) === null, bewegung.pruefeAufbau(proto.types))
    const anders = JSON.parse(JSON.stringify(proto.types))
    anders.packet_player_auth_input[1].splice(3, 1)
    t.chk('Anders aufgebautes Paket fällt auf', bewegung.pruefeAufbau(anders) === 'packet_player_auth_input ist anders aufgebaut', bewegung.pruefeAufbau(anders))
    let sortiert = true
    for (let i = 1; i < tab.namen.length; i++) if (bloecke.fnv164(`minecraft:${tab.namen[i - 1]}`) >= bloecke.fnv164(`minecraft:${tab.namen[i]}`)) sortiert = false
    t.chk('Blocknummern: Reihenfolge = Hash der Namen (darauf bauen eigene Blöcke auf)', sortiert && tab.namen.length > 1000)
    t.chk('Blockdaten: Stein fest, Luft/Wasser/offenes Tor leer, Stufe halb', tab.boxen[tab.form[nr('stone')]].length === 1 && !tab.boxen[tab.form[nr('air')]].length && !tab.boxen[tab.form[nr('water')]].length && tab.boxen[tab.form[nr('smooth_stone_slab')]][0][4] === 0.5)
    t.chk('Tabellen liegen im geteilten Speicher (einmal für alle Accounts)', tab.form.buffer instanceof SharedArrayBuffer && tab.art.buffer instanceof SharedArrayBuffer)

    // ---------- Der gemeldete Fehler: nach dem Teleport in der Luft stehen ----------
    let w = aufbau({ block: flach() })
    w.ticks(1)
    t.chk('Teleport wird zuerst bestätigt (genau die geschickte Stelle)', w.geyser.java[0] && w.geyser.java[0].typ === 'bestaetigt' && w.geyser.offen === null && w.eingaben()[0].input_data.includes('handled_teleport'))
    w.ticks(30)
    t.chk('Danach fällt der Account auf den Boden', w.y() === 64 && w.geyser.onGround === true && w.geyser.korrekturen === 0, { y: w.y(), java: w.geyser.java.slice(-2), k: w.geyser.korrekturen })
    const hoehen = w.geyser.java.filter((j) => j.typ === 'pos').map((j) => rund(j.y))
    t.chk('Er fällt wie im Spiel (immer schneller: 0,078 - 0,155 - 0,230)', JSON.stringify(hoehen.slice(0, 3)) === JSON.stringify([64.422, 64.266, 64.036]), hoehen.slice(0, 5))
    t.chk('Position geht ans Dashboard (gedrosselt)', w.ticks(30) && w.meldungen.some(([n, d]) => n === 'position' && rund(d.y) === 65.62) && w.meldungen.length <= 4, w.meldungen)
    w.ticks(40)
    let vorher = w.gesendet.length
    t.chk('Steht er, meldet er sich als still (ein Paket pro Sekunde reicht)', w.m.ruhig >= 25, w.m.ruhig)
    for (let y = 63; y >= 61; y--) w.geyser.setze(8, y, 8, nr('air'))
    t.chk('Block darunter abgebaut: sofort wieder wach', w.m.ruhig === 0)
    w.ticks(30)
    t.chk('Er fällt in das Loch', w.y() === 61 && w.geyser.onGround && w.geyser.korrekturen === 0, w.y())
    t.chk('Paketfilter dahinter bekommt trotzdem jedes Paket', w.client.gelesen.length >= 9 + 1 + 3)
    for (const [name, k, soll] of [['smooth_stone_slab', 0, 63.5], ['snow_layer', 3, 63.375], ['white_carpet', 0, 63.063], ['oak_fence', 0, 64.5], ['scaffolding', 0, 64], ['farmland', 0, 63.938]]) {
      const s = aufbau({ block: (x, y) => (y < 63 ? nr('stone') : y === 63 ? nr(name, k) : nr('air')), pos: [8.5, 65.2, 8.5] }).ticks(50)
      t.chk(`Boden aus ${name}: bleibt auf ${soll} stehen`, s.y() === soll && s.geyser.korrekturen === 0, s.y())
    }
    // Am Rand eines Blocks und über zwei Chunks
    w = aufbau({ block: (x, y) => (y < 64 && x < 0 ? nr('stone') : nr('air')), pos: [0.2, 64.5, 0.2] }).ticks(30)
    t.chk('Am Rand zweier Chunks: der Nachbarblock hält ihn', w.y() === 64 && w.geyser.korrekturen === 0, w.y())

    // ---------- Chunks ----------
    w = aufbau({ block: flach(), chunks: false }).ticks(60)
    t.chk('Chunk noch nicht da: bestätigt den Teleport, bleibt aber stehen und meldet nichts weiter', w.geyser.offen === null && w.eingaben().length === 1 && w.m.pos.y > 64.4, w.eingaben().length)
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) w.geyser.chunk(x, z)
    w.ticks(30)
    t.chk('Chunk kommt: er fällt', w.y() === 64)
    w = aufbau({ block: flach(), chunks: false })
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) w.geyser.leererChunk(x, z)
    w.ticks(100)
    t.chk('Leere Platzhalter-Chunks (Dimensionswechsel): fällt nicht ins Nichts', w.m.pos.y > 64.4)
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) w.geyser.chunk(x, z)
    w.ticks(30)
    t.chk('Der echte Chunk ersetzt den Platzhalter', w.y() === 64)
    w = aufbau({ block: () => nr('air'), chunks: false })
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) w.geyser.leererChunk(x, z)
    w.warte(11000).ticks(40)
    t.chk('Bleibt der Chunk leer (Void-Welt), fällt er doch', w.m.pos.y < 50, w.m.pos.y)
    w = aufbau({ block: flach() }).ticks(30)
    w.geyser.senden('change_dimension', { dimension: 1, position: { x: 0, y: 32767, z: 0 }, respawn: true, loading_screen_id: undefined })
    vorher = w.gesendet.length
    w.ticks(20)
    t.chk('Dimensionswechsel: bis zur neuen Position wird nichts geschickt', w.gesendet.length === vorher && w.m.pos === null && w.m.welt.spalten.size === 0)
    w.geyser.bewege('reset', { x: 0, y: 32765.38, z: 0 })
    t.chk('Zwischenposition (0, 32767, 0) zählt nicht', w.m.pos === null)
    const viele = new bewegung.Welt(() => 0)
    for (let x = 0; x < 60; x++) for (let z = 0; z < 20; z++) viele.chunk(x, z, 0, Buffer.alloc(0), { cx: 0, cz: 0 })
    t.chk('Nie mehr als 700 Chunks im Speicher, die nächsten bleiben', viele.spalten.size <= 700 && viele.spalten.has('0,0') && viele.spalten.has('1,1'), viele.spalten.size)
    viele.chunk(5, 5, 4, Buffer.from([1, 2, 3]))
    t.chk('Unlesbarer Chunk gilt als nicht geladen', viele.geladen(80, 80) === false && viele.id(80, 64, 80) === null)
    w = aufbau({ block: flach() }).ticks(30)
    const wort = { flags: 3, entity_unique_id: 0n, transition_type: 'entity' }
    w.geyser.geaendert.set('8,63,8', nr('air'))
    w.geyser.senden('update_subchunk_blocks', { x: 0, y: 3, z: 0, blocks: [{ position: { x: 8, y: 63, z: 8 }, runtime_id: nr('air'), ...wort }], extra: [{ position: { x: 9, y: 63, z: 8 }, runtime_id: nr('water'), ...wort }] })
    w.ticks(20)
    t.chk('Mehrere Blöcke auf einmal geändert (update_subchunk_blocks)', w.y() === 63 && w.m.welt.id(9, 63, 8, 1) === nr('water'), w.y())

    // ---------- Eigene Blöcke des Servers verschieben die Nummern ----------
    const nbtListe = (type, value) => ({ type: 'list', value: { type, value } })
    const eigen = (name, werte, comp = {}) => ({ name, state: { type: 'compound', name: '', value: {
      components: { type: 'compound', value: comp },
      properties: nbtListe('compound', werte.map((n, i) => ({ name: { type: 'string', value: `p${i}` }, enum: nbtListe('int', [...Array(n).keys()]) }))),
    } } })
    const props = [
      eigen('geyser_custom:player_skull_aa', [7, 4], { 'minecraft:collision_box': { type: 'compound', value: { enabled: { type: 'byte', value: 0 } } } }),
      eigen('test:halb', [], { 'minecraft:collision_box': { type: 'compound', value: { enabled: { type: 'byte', value: 1 }, boxes: nbtListe('compound', [{ minX: { type: 'float', value: 0 }, minY: { type: 'float', value: 0 }, minZ: { type: 'float', value: 0 }, maxX: { type: 'float', value: 16 }, maxY: { type: 'float', value: 8 }, maxZ: { type: 'float', value: 16 } }]) } } }),
      eigen('test:voll', [2]),
      { name: 'minecraft:stone', state: { type: 'compound', name: '', value: {} } }, // schon bekannt: zählt nicht doppelt
    ]
    const mit = bloecke.mitEigenen(tab, props)
    t.chk('Eigene Blöcke: 28 + 1 + 2 Nummern dazu, bekannte nicht doppelt', mit.anzahl === tab.anzahl + 31 && mit.eigene === 31, mit.anzahl - tab.anzahl)
    // so sortiert Geyser: alle Zustände nach dem Hash des Namens
    const palette = tab.namen.map((n, i) => [bloecke.fnv164(`minecraft:${n}`), `minecraft:${n}`, tab.start[i + 1] - tab.start[i]])
      .concat([['geyser_custom:player_skull_aa', 28], ['test:halb', 1], ['test:voll', 2]].map(([n, k]) => [bloecke.fnv164(n), n, k]))
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    const neueNr = (name, k = 0) => { let i = 0; for (const [, n, anzahl] of palette) { if (n === name) return i + k; i += anzahl } }
    t.chk('Eigene Blöcke stehen an der richtigen Stelle', mit.boxen[mit.form[neueNr('test:halb')]][0][4] === 0.5 && mit.boxen[mit.form[neueNr('test:voll', 1)]][0][4] === 1 && !mit.boxen[mit.form[neueNr('geyser_custom:player_skull_aa', 27)]].length && mit.art[neueNr('minecraft:water')] === bloecke.ART.WASSER && mit.art[neueNr('minecraft:air')] === bloecke.ART.LUFT)
    const eb = (x, y) => (y < 63 ? neueNr('minecraft:stone') : y === 63 ? neueNr('test:halb') : neueNr('minecraft:air'))
    w = aufbau({ block: eb, start: { block_properties: props } })
    w.geyser.form = (id) => mit.boxen[mit.form[id]]
    w.ticks(40)
    t.chk('Fällt auf einen eigenen Block des Servers', w.y() === 63.5 && w.geyser.korrekturen === 0, w.y())
    w = aufbau({ block: flach(), start: { block_network_ids_are_hashes: true } }).ticks(40)
    t.chk('Server mit anderen Blocknummern: fällt lieber nicht (und sagt warum)', w.m.pos.y > 64.4 && w.logs.some((l) => /nummeriert Blöcke anders/.test(l)) && w.eingaben().length === 1, w.logs)

    // ---------- Rückstoß, Flüssigkeiten, Klettern, Effekte ----------
    w = aufbau({ block: flach() }).ticks(60)
    w.geyser.senden('set_entity_motion', { runtime_entity_id: 7n, velocity: { x: 0.4, y: 0.36, z: 0 }, tick: 0n })
    t.chk('Rückstoß weckt ihn auf', w.m.ruhig === 0)
    w.ticks(40)
    const hoch = Math.max(...w.geyser.java.filter((j) => j.typ === 'pos').slice(-39).map((j) => j.y))
    t.chk('Rückstoß: fliegt ein Stück und landet wieder', hoch > 64.6 && w.y() === 64 && w.geyser.pos.x > 9.3 && w.geyser.pos.x < 12 && w.geyser.korrekturen === 0, { hoch, x: w.geyser.pos.x })
    vorher = w.geyser.pos.x
    w.geyser.senden('set_entity_motion', { runtime_entity_id: 99n, velocity: { x: 0.4, y: 0.4, z: 0 }, tick: 0n })
    w.ticks(10)
    t.chk('Rückstoß anderer zählt nicht', w.geyser.pos.x === vorher)
    const becken = (name, k = 0) => (x, y) => (y < 54 ? nr('stone') : y < 64 ? nr(name, k) : nr('air'))
    w = aufbau({ block: becken('air'), pos: [8.5, 63, 8.5] }).ticks(20)
    const luft = w.geyser.pos.y
    w = aufbau({ block: becken('water'), pos: [8.5, 63, 8.5] }).ticks(20)
    t.chk('Im Wasser sinkt er langsam', w.geyser.pos.y < 62.9 && w.geyser.pos.y > luft + 3, { wasser: w.geyser.pos.y, luft })
    w = aufbau({ block: becken('web'), pos: [8.5, 63, 8.5] }).ticks(20)
    t.chk('Im Spinnennetz hängt er fast', w.geyser.pos.y > 62.8, w.geyser.pos.y)
    w = aufbau({ block: becken('ladder', 2), pos: [8.5, 62, 8.4] }).ticks(20)
    t.chk('Leitern bremsen (höchstens 0,15 pro Tick)', w.geyser.pos.y > 62 - 20 * 0.151 && w.geyser.pos.y < 61, w.geyser.pos.y)
    w = aufbau({ block: becken('bubble_column', 0), pos: [8.5, 55, 8.5] }).ticks(30)
    t.chk('Blasensäule trägt ihn nach oben', w.geyser.pos.y > 57, w.geyser.pos.y)
    w = aufbau({ block: (x, y) => (y < 40 ? nr('stone') : nr('air')), pos: [8.5, 63, 8.5] })
    w.geyser.senden('mob_effect', { runtime_entity_id: 7n, event_id: 'add', effect_id: 27, amplifier: 0, particles: true, duration: 1000, tick: 0n, ambient: false })
    w.ticks(20)
    const sanft = w.geyser.pos.y
    w.geyser.senden('mob_effect', { runtime_entity_id: 7n, event_id: 'remove', effect_id: 27, amplifier: 0, particles: true, duration: 0, tick: 0n, ambient: false })
    t.chk('Sanfter Fall wirkt (und hört wieder auf)', sanft > luft + 3 && w.m.effekte.slowFalling === 0, sanft)
    const faehig = (an) => ({ entity_unique_id: 7n, permission_level: 'member', command_permission: 'normal', abilities: [{ type: 'base', allowed: { flying: true, may_fly: true }, enabled: { build: true, flying: an }, fly_speed: 0.05, vertical_fly_speed: 1, walk_speed: 0.1 }] })
    w = aufbau({ block: flach(), pos: [8.5, 70, 8.5], spawn: false })
    w.geyser.senden('update_abilities', faehig(true))
    w.client.emit('spawn')
    w.ticks(40)
    t.chk('Im Flugmodus bleibt er oben und meldet keine Position (sonst Kick wegen Fliegens)', rund(w.m.pos.y) === 70 && w.eingaben().length === 1, w.eingaben().length)
    w.geyser.senden('update_abilities', faehig(false))
    w.ticks(60)
    t.chk('Flugmodus aus: er fällt', w.y() === 64)

    // ---------- Der Server sieht etwas, das der Account nicht sieht ----------
    w = aufbau({ block: flach() }).ticks(60)
    w.geyser.setze(8, 63, 8, nr('air'))
    w.geyser.geaendert.set('8,63,8', nr('stone')) // beim Server ist da noch etwas (z.B. ein Boot)
    w.ticks(200)
    t.chk('Wird er immer wieder zurückgesetzt, hört er nach 4x auf', w.geyser.korrekturen === 4 && w.y() === 64 && w.logs.filter((l) => /immer wieder zurück/.test(l)).length === 1, { k: w.geyser.korrekturen, logs: w.logs })
    vorher = w.gesendet.length
    w.ticks(400)
    t.chk('In der Pause schickt er keine Position', w.gesendet.length - vorher === 0, w.gesendet.length - vorher)
    w.geyser.teleport(12.5, 64.5, 12.5)
    w.ticks(30)
    t.chk('Nach einem Teleport woandershin fällt er wieder', w.y() === 64 && w.geyser.pos.x === 12.5)

    // ---------- Schleichen, Fahrzeuge, Klicks ----------
    w = aufbau({ block: flach() }).ticks(60)
    const ent = (id, typ, x, y = 64, z = 8.5) => w.geyser.senden('add_entity', { unique_id: BigInt(id), runtime_id: BigInt(id), entity_type: typ, position: { x, y, z }, velocity: { x: 0, y: 0, z: 0 }, pitch: 0, yaw: 0, head_yaw: 0, body_yaw: 0, attributes: [], metadata: [], properties: { ints: [], floats: [] }, links: [] })
    t.chk('Nichts in der Nähe: kein Ziel', w.m.befehl('fahrzeug') === null && w.m.befehl('angriff') === null)
    ent(20, 'minecraft:boat', 11, 64.4); ent(21, 'minecraft:minecart', 10); ent(22, 'minecraft:boat', 14); ent(23, 'minecraft:zombie', 11.5); ent(24, 'minecraft:item', 8.6); ent(25, 'minecraft:armor_stand', 8.7); ent(26, 'minecraft:cow', 9.9)
    t.chk('Rechtsklick: nächstes Fahrzeug bis 4 Blöcke', w.m.befehl('fahrzeug').id === '21' && w.m.befehl('fahrzeug').typ === 'minecart', w.m.befehl('fahrzeug'))
    t.chk('Linksklick: nächstes Lebewesen (keine Items, Rüstungsständer, Boote)', w.m.befehl('angriff').id === '26', w.m.befehl('angriff'))
    w.geyser.senden('move_entity_delta', { runtime_entity_id: 26n, x: 20, on_ground: true, force_move: false, force_move_local_entity: false, force_completion: false, ticks: 0n })
    w.geyser.senden('remove_entity', { entity_id_self: 21n })
    w.geyser.senden('move_entity', { runtime_entity_id: 22n, flags: 0, position: { x: 9, y: 64.4, z: 8.5 }, rotation: { yaw: 0, pitch: 0, head_yaw: 0 } })
    t.chk('Bewegte und verschwundene Entities zählen richtig', w.m.befehl('fahrzeug').id === '22' && w.m.befehl('angriff').id === '23', { f: w.m.befehl('fahrzeug'), a: w.m.befehl('angriff') })
    const r1 = w.m.befehl('schleichen', { an: true })
    w.ticks(2)
    t.chk('Schleichen kommt beim Server an', w.geyser.schleicht === true && r1.fahrzeug === false && w.hat('start_sneaking') === 1 && w.hat('sneak_down') === 2)
    let fehler = null
    try { w.m.befehl('fahrzeug') } catch (e) { fehler = e.message }
    t.chk('Beim Schleichen steigt man nicht ein (mit Hinweis)', /Erst „Schleichen“ ausschalten/.test(fehler || ''), fehler)
    w.m.befehl('schleichen', { an: false }); w.ticks(2)
    t.chk('Schleichen aus', w.geyser.schleicht === false && w.hat('stop_sneaking') === 1)
    w.geyser.steigeEin(22)
    w.geyser.senden('move_entity_delta', { runtime_entity_id: 22n, x: 12, on_ground: true, force_move: false, force_move_local_entity: false, force_completion: false, ticks: 0n })
    w.ticks(40)
    t.chk('Im Boot: fährt mit, fällt nicht, Dashboard weiß Bescheid', w.geyser.pos.x === 12 && w.geyser.korrekturen === 0 && w.meldungen.some(([n, d]) => n === 'fahrzeug' && d.typ === 'boat'))
    t.chk('Im Boot: kein zweites Einsteigen, das eigene Boot ist kein Ziel', w.m.befehl('fahrzeug') === null)
    t.chk('Im Boot: nie "auf dem Boden"', w.geyser.java.filter((j) => j.typ === 'pos').length > 0 && w.eingaben().slice(-30).every((p) => !p.input_data.includes('vertical_collision') && !p.input_data.includes('client_predicted_vehicle')))
    const r2 = w.m.befehl('schleichen', { an: true })
    w.ticks(1)
    t.chk('Schleichen im Boot = aussteigen', r2.fahrzeug === true && w.geyser.schleicht)
    w.geyser.steigeAus(12.5, 64.3, 9.5)
    w.ticks(40)
    t.chk('Ausgestiegen: steht wieder auf dem Boden', w.m.fahrzeug === null && w.y() === 64 && w.meldungen.filter(([n]) => n === 'fahrzeug').pop()[1].typ === null, w.y())
    w.m.befehl('schwingen'); w.ticks(1)
    t.chk('Linksklick in die Luft', w.geyser.java.some((j) => j.typ === 'schwung'))
    w.geyser.senden('add_player', { uuid: '00000000-0000-0000-0000-000000000001', username: '§aAnna', runtime_id: 40n, platform_chat_id: '', position: { x: 12.5, y: 65.62, z: 10 }, velocity: { x: 0, y: 0, z: 0 }, pitch: 0, yaw: 0, head_yaw: 0, held_item: LUFT, gamemode: 'survival', metadata: [], properties: { ints: [], floats: [] }, unique_id: 40n, permission_level: 'member', command_permission: 'normal', abilities: [], links: [], device_id: '', device_os: 'Undefined' })
    t.chk('Spieler als Ziel, mit Namen ohne Farbcodes', w.m.befehl('angriff').name === 'Anna', w.m.befehl('angriff'))

    // ---------- Tod ----------
    const leben = (hp) => w.client.emit('update_attributes', { runtime_entity_id: 7n, attributes: [{ name: 'minecraft:health', current: hp, max: 20 }] })
    leben(0)
    vorher = w.eingaben().length
    w.ticks(10)
    t.chk('Tot: keine Bewegung mehr', w.eingaben().length === vorher)
    t.chk('Drückt von selbst auf „Wiederbeleben“', await t.warteBis(() => w.gesendet.some(([n, p]) => n === 'respawn' && p.state === 2 && p.runtime_entity_id === 7n), 4000))
    leben(20)
    w.geyser.teleport(8.5, 64.5, 8.5, 'reset')
    w.ticks(30)
    t.chk('Wieder da: fällt normal', w.y() === 64 && w.geyser.offen === null)
    w.client.emit('close')
    vorher = w.gesendet.length
    w.ticks(5)
    t.chk('Verbindung zu: nichts mehr', w.gesendet.length === vorher && w.m.welt.spalten.size === 0)
    // Eigener Takt: schnell bei Bewegung, langsam in Ruhe
    const takt = new bewegung.Bewegung({ version: () => V, senden: () => {}, log: () => {} })
    takt.gespawnt = true; takt.bereit = true
    const plan = []
    takt._planen = (ms) => { plan.push(ms); takt.langsam = ms > 50; takt.timer = 1 }
    takt.wecken(); takt.wecken()
    takt.langsam = true
    takt.wecken()
    t.chk('Takt: 50 ms, wird nicht doppelt gestartet und aus der Ruhe geweckt', plan.join() === '50,50', plan)
    takt.ende = true

    // ---------- Dashboard ----------
    t.chk('Alle online', await t.alleEinloggenBis(async () => (await t.liste()).every((a) => a.status === 'online'), 120000))
    const c = t.bedrock('eins')
    t.chk('Thread bekommt den Auftrag und liest Leben auch ohne Inventar', c.cfg.movement === true && c.cfg.keepPackets.includes('update_attributes'))
    c.cb.onInfo({ version: V })
    t.chk('Haupt-Thread schickt die Blocktabelle', c.bloecke && c.bloecke.anzahl === tab.anzahl)
    c.emit('start_game', { runtime_entity_id: 7n, dimension: 'overworld' })
    c.emit('item_registry', { itemstates: REGISTRY })
    c.emit('inventory_content', { window_id: 'inventory', input: [item(330), item(261, 5), ...new Array(34).fill(LUFT)] })
    c.emit('move_player', { runtime_id: 7, position: { x: 1, y: 65.62, z: 3 }, yaw: 0, mode: 'normal' })
    const snap = async () => (await t.api('GET', '/api/inventory/.eins')).data
    c.emit('afk_position', { x: 1, y: 63.62, z: 3, yaw: 0 })
    t.chk('Ausgerechnete Position steht im Dashboard', (await snap()).position.y === 62)
    const ctrl = (was, body, wer) => t.api('POST', `/api/control/.eins/${was}`, body || {}, wer)
    const tx = () => c.pakete.filter(([n]) => n === 'inventory_transaction').map(([, p]) => p.transaction)
    let r = await ctrl('move', { direction: 'forward', state: true })
    t.chk('Laufen geht weiter nicht', r.status === 400 && /nicht laufen/.test(r.data.error), r.data)
    r = await ctrl('move', { direction: 'sneak', state: true })
    t.chk('Schleichen an', r.status === 200 && JSON.stringify(c.befehle.pop()) === JSON.stringify(['schleichen', { an: true }]) && (await snap()).sneaking === true, r.data)
    r = await ctrl('move', { direction: 'sneak', state: false })
    t.chk('Schleichen aus', r.status === 200 && c.befehle.pop()[1].an === false && (await snap()).sneaking === false)
    const ziel = { id: '20', typ: 'boat', name: null, player: { x: 1, y: 63.62, z: 3 }, click: { x: 2, y: 62.7, z: 3 } }
    c.antworten = { fahrzeug: ziel }
    r = await ctrl('rightclick', { hold: true })
    let l = tx().pop()
    t.chk('Rechtsklick neben einem Boot: einsteigen', r.data.mounted === true && l.transaction_type === 'item_use_on_entity' && l.transaction_data.entity_runtime_id === 20n && l.transaction_data.action_type === 'interact' && l.transaction_data.held_item.network_id === 330, r.data)
    r = await ctrl('rightclick-release')
    t.chk('Loslassen danach schickt nichts', r.status === 200 && r.data.released === false && tx().length === 1)
    c.emit('afk_fahrzeug', { typ: 'boat' })
    t.chk('Dashboard: sitzt im Boot', (await snap()).vehicle === 'Boot')
    c.emit('afk_fahrzeug', { typ: null })
    t.chk('Dashboard: wieder draußen', (await snap()).vehicle === null)
    c.antworten = {}
    r = await ctrl('rightclick', { hold: true })
    l = tx().pop()
    t.chk('Rechtsklick ohne Fahrzeug: Item in der Hand benutzen', r.data.used === true && l.transaction_type === 'item_use' && l.transaction_data.action_type === 'click_air' && l.transaction_data.held_item.network_id === 330 && l.transaction_data.player_pos.y === 63.62, l && l.transaction_data)
    r = await ctrl('rightclick-release')
    l = tx().pop()
    t.chk('Loslassen: Bogen schießt', r.data.released === true && l.transaction_type === 'item_release' && l.transaction_data.action_type === 'release')
    const b = bytes(V)
    t.chk('Beide Pakete lassen sich verschicken', tx().every((x) => b.lesen(b.schreiben('inventory_transaction', { transaction: x })).params.transaction.transaction_type === x.transaction_type))
    await t.api('POST', '/api/inventory/.eins/hold', { slot: 38 })
    r = await ctrl('rightclick', { hold: true })
    t.chk('Leere Hand: nichts zu benutzen', r.status === 200 && r.data.used === false && tx().length === 3, r.data)
    c.antworten = { angriff: { ...ziel, id: '30', typ: 'zombie' } }
    r = await ctrl('leftclick')
    l = tx().pop()
    t.chk('Linksklick: greift an', r.data.target === 'zombie' && l.transaction_type === 'item_use_on_entity' && l.transaction_data.action_type === 'attack' && l.transaction_data.entity_runtime_id === 30n, r.data)
    c.antworten = {}
    r = await ctrl('leftclick')
    t.chk('Linksklick ins Leere: schlägt in die Luft', r.data.target === null && c.befehle.pop()[0] === 'schwingen')
    c.antworten = { fahrzeug: new Error('Erst „Schleichen“ ausschalten – beim Schleichen steigt man nicht ein') }
    r = await ctrl('rightclick')
    t.chk('Fehler aus dem Thread kommt als Text an', r.status === 400 && /Erst „Schleichen“/.test(r.data.error), r.data)
    c.antworten = {}
    const log = await t.api('GET', '/api/audit?limit=100')
    const zeilen = JSON.stringify(log.data)
    t.chk('Alles steht im Protokoll', ['einsteigen: Boot', 'Schleichen an', 'Schleichen aus', 'auf zombie', 'in die Luft', 'Bogen'].every((x) => zeilen.includes(x)), zeilen.slice(0, 300))
    // Rechte wie bei Java
    await t.api('POST', '/api/users', { username: 'fremd', password: 'geheim123', role: 'user', allowedAccounts: ['java1'] })
    const statusse = []
    for (const [was, body] of [['move', { direction: 'sneak', state: true }], ['rightclick', {}], ['rightclick-release', {}], ['leftclick', {}]]) statusse.push((await ctrl(was, body, 'fremd')).status)
    t.chk('Ohne Zugriff auf den Account: verboten', statusse.every((s) => s === 403), statusse)

    // ---------- Browser ----------
    let chromium
    try { ({ chromium } = require('playwright')) } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
    const browser = await chromium.launch()
    const shot = process.env.TEST_SCREENSHOTS
    const zr = Math.max(1, Number(process.env.TEST_ZEITRAFFER || 40))
    const base = `http://127.0.0.1:${process.env.PORT}`
    await t.api('POST', '/api/inventory/.eins/hold', { slot: 36 })
    for (const [breite, touch] of [[1280, false], [390, true]]) {
      const ww = `(${breite}px)`
      const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
      const ctxB = await browser.newContext({ viewport: { width: breite, height: 1200 }, deviceScaleFactor: touch ? 2 : 1, hasTouch: touch, isMobile: touch })
      await ctxB.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctxB.newPage()
      const seitenfehler = []
      p.on('pageerror', (err) => seitenfehler.push(err.message))
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/`)
      await p.waitForFunction(() => Array.from(document.querySelectorAll('#controlAccountSelect option')).some((o) => o.value === '.eins'), null, { timeout: 10000 * zr })
      await p.selectOption('#controlAccountSelect', '.eins')
      await p.waitForFunction(() => !document.getElementById('posBox').hidden, null, { timeout: 8000 * zr }).catch(() => {})
      const sicht = (sel) => p.evaluate((s) => { const e = document.querySelector(s); return !!e && e.offsetParent !== null && getComputedStyle(e).display !== 'none' }, sel)
      t.chk(`Browser ${ww}: Schleichen und Klicks da, W/A/S/D nicht`, await sicht('#ctrlSneak') && await sicht('#ctrlLeftclick') && await sicht('#ctrlRightclick') && !(await sicht('#ctrlForward')) && /nicht laufen/.test(await p.textContent('#ctrlBedrockNote')))
      const druecke = (sel) => (touch ? p.tap(sel) : p.click(sel))
      await druecke('#ctrlSneak')
      t.chk(`Browser ${ww}: Schleichen`, await t.warteBis(() => c.befehle.some(([w2, a]) => w2 === 'schleichen' && a.an), 5000) && await p.waitForFunction(() => document.getElementById('ctrlSneak').classList.contains('active'), null, { timeout: 5000 * zr }).then(() => true, () => false))
      await p.selectOption('#controlAccountSelect', 'java1')
      t.chk(`Browser ${ww}: anderer Account – Knopf zeigt dessen Stand`, await p.waitForFunction(() => !document.getElementById('ctrlSneak').classList.contains('active') && document.getElementById('ctrlBedrockNote').hidden, null, { timeout: 5000 * zr }).then(() => true, () => false))
      await p.selectOption('#controlAccountSelect', '.eins')
      t.chk(`Browser ${ww}: zurück – schleicht noch`, await p.waitForFunction(() => document.getElementById('ctrlSneak').classList.contains('active'), null, { timeout: 8000 * zr }).then(() => true, () => false))
      await druecke('#ctrlSneak')
      await t.warteBis(() => c.befehle.some(([w2, a]) => w2 === 'schleichen' && !a.an), 5000)
      c.antworten = { fahrzeug: ziel }
      let n = tx().length
      await druecke('#ctrlRightclick')
      t.chk(`Browser ${ww}: Rechtsklick steigt ein`, await t.warteBis(() => tx().length > n, 5000) && tx().pop().transaction_type === 'item_use_on_entity')
      c.emit('afk_fahrzeug', { typ: 'boat' })
      t.chk(`Browser ${ww}: Hinweis zum Aussteigen`, await p.waitForFunction(() => !document.getElementById('vehicleHint').hidden && /Boot – „Schleichen“ zum Aussteigen/.test(document.getElementById('vehicleHint').textContent), null, { timeout: 8000 * zr }).then(() => true, () => false))
      if (shot) await (await p.$('#controlCard')).screenshot({ path: `${shot}/bedrock-klicks-${breite}.png` })
      c.emit('afk_fahrzeug', { typ: null })
      c.antworten = { fahrzeug: new Error('Erst „Schleichen“ ausschalten – beim Schleichen steigt man nicht ein') }
      await druecke('#ctrlRightclick')
      t.chk(`Browser ${ww}: Fehler steht unter den Knöpfen`, await p.waitForFunction(() => !document.getElementById('ctrlMsg').hidden && /Erst „Schleichen“/.test(document.getElementById('ctrlMsg').textContent), null, { timeout: 5000 * zr }).then(() => true, () => false))
      if (shot) await (await p.$('#controlCard')).screenshot({ path: `${shot}/bedrock-klicks-fehler-${breite}.png` })
      c.antworten = {}
      c.befehle.length = 0
      await druecke('#ctrlLeftclick')
      t.chk(`Browser ${ww}: Linksklick`, await t.warteBis(() => c.befehle.some(([w2]) => w2 === 'angriff'), 5000))
      t.chk(`Browser ${ww}: kein seitliches Scrollen, keine Fehler`, (await p.evaluate(() => document.documentElement.scrollWidth)) <= breite && seitenfehler.length === 0, seitenfehler)
      c.befehle.length = 0
      await ctxB.close()
    }
    await browser.close()
  },
}
