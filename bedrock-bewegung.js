// Eigene Bewegung eines Bedrock-Accounts: Fallen, Rückstoß, Schleichen, Klicks.
//
// Warum: In Minecraft rechnet der Spieler selbst aus, dass er fällt - der Server prüft das nur.
// Java-Accounts macht das mineflayer. bedrock-protocol macht es nicht: Ein Bedrock-Account hat dem
// Server bisher nie gesagt, wo er gerade ist. Er blieb deshalb nach jedem Teleport genau dort in der
// Luft stehen, wohin ihn der Server gesetzt hat (Teleports landen immer ein Stück über dem Boden),
// auch wenn jemand die Blöcke darunter abgebaut hat. Diese Datei schickt - wie das echte Spiel - das
// Paket player_auth_input mit der selbst berechneten Position.
//
// Läuft dort, wo der bedrock-protocol-Client lebt: im Thread des Accounts (bedrock-worker.js) oder
// im Haupt-Thread. Die Pakete vom Server (Chunks, geänderte Blöcke, Entities, Teleports) werden hier
// direkt aus den Bytes gelesen, vor dem Paketfilter (bedrock-tuning.js) - das ist viel billiger, als
// sie vollständig zu entschlüsseln. Gerechnet wird nur, wenn sich etwas tut (20x pro Sekunde wie im
// Spiel); steht der Account still, reicht ein Paket pro Sekunde.
//
// Kann die Bedrock-Version nicht gelesen werden (Pakete anders aufgebaut als erwartet, keine
// Blockdaten), bleibt alles wie früher: kein Fallen, keine Pakete. Aus: MC_BEDROCK_PHYSICS=0
'use strict'

const path = require('path')
const bloecke = require('./bedrock-bloecke')

const AUGEN = 1.62 // Bedrock zählt die Position der Augen, Java die der Füße
const TICK_MS = 50
const RUHE_MS = 1000 // Abstand der Pakete, wenn der Account still steht
const RUHE_NACH = 25 // so viele Ticks ohne Bewegung = steht still
const LEER_WARTEN_MS = 10000 // siehe Welt.geladen
const MAX_SPALTEN = 700
const MAX_ENTITIES = 6000
const REICHWEITE = 4 // wie bei Java-Accounts im Dashboard
const MELDEN_MS = 500 // Position ans Dashboard höchstens so oft
const BREMSE = { anzahl: 4, inMs: 10000, pausen: [60000, 300000, 900000] }

// ---------- Aufbau der Pakete ----------
// So müssen die Pakete in minecraft-data aussehen, damit die Leser unten stimmen (geprüft mit
// minecraft-data 1.26.60, Cloudburst Protocol = Geyser und gophertunnel). Die Zahl sagt, wie viele
// Felder zählen: was danach kommt, wird nicht gelesen.
const AUFBAU = {
  packet_level_chunk: [8, 'x:zigzag32 z:zigzag32 dimension:zigzag32 sub_chunk_count:varint highest_subchunk_count:zigzag32? cache_enabled:bool blobs:[varint:lu64] payload:ByteArray'],
  packet_update_block: [9, 'position:BlockCoordinates block_runtime_id:varint flags:UpdateBlockFlags layer:varint'],
  UpdateBlockFlags: [0, 'varint'],
  packet_update_subchunk_blocks: [9, 'x:zigzag32 y:zigzag32 z:zigzag32 blocks:[varint:BlockUpdate] extra:[varint:BlockUpdate]'],
  BlockCoordinates: [9, 'x:zigzag32 y:zigzag32 z:zigzag32'],
  BlockUpdate: [9, 'position:BlockCoordinates runtime_id:varint flags:varint entity_unique_id:zigzag64 transition_type:varint'],
  packet_add_entity: [4, 'unique_id:zigzag64 runtime_id:varint64 entity_type:string position:vec3f'],
  packet_add_player: [5, 'uuid:uuid username:string runtime_id:varint64 platform_chat_id:string position:vec3f'],
  packet_remove_entity: [1, 'entity_id_self:zigzag64'],
  packet_move_entity: [3, 'runtime_entity_id:varint64 flags:u8 position:vec3f'],
  packet_move_entity_delta: [4, 'runtime_entity_id:varint64 x:lf32? y:lf32? z:lf32?'],
  packet_set_entity_link: [1, 'link:Link'],
  Link: [3, 'ridden_entity_id:zigzag64 rider_entity_id:zigzag64 type:u8'],
  packet_set_entity_motion: [2, 'runtime_entity_id:varint64 velocity:vec3f'],
  packet_move_player: [6, 'runtime_id:varint position:vec3f pitch:lf32 yaw:lf32 head_yaw:lf32 mode:u8'],
  packet_change_dimension: [2, 'dimension:zigzag32 position:vec3f'],
  packet_mob_effect: [4, 'runtime_entity_id:varint64 event_id:u8 effect_id:zigzag32 amplifier:zigzag32'],
  packet_update_abilities: [9, 'entity_unique_id:li64 permission_level:PermissionLevel command_permission:CommandPermissionLevel abilities:[u8:AbilityLayers]'],
  AbilityLayers: [9, 'type:lu16 allowed:AbilitySet enabled:AbilitySet fly_speed:lf32 vertical_fly_speed:lf32 walk_speed:lf32'],
  AbilitySet: [0, 'lu32'],
  packet_player_auth_input: [99, 'pitch:lf32 yaw:lf32 position:vec3f move_vector:vec2f head_yaw:lf32 input_data:[varint:InputData] input_mode:varint play_mode:varint interaction_model:zigzag32 interact_rotation:vec2f tick:varint64 delta:vec3f transaction:{TransactionLegacy,TransactionActions,TransactionUseItem}? item_stack_request:ItemStackRequest? block_action:[varint:{Action,vec3i,zigzag32}]? vehicle_rotation:vec2f? predicted_vehicle:zigzag64? analogue_move_vector:vec2f camera_orientation:vec3f raw_move_vector:vec2f'],
}
const FLIEGT_BIT = 9 // AbilitySet: "flying"
const EINGABEN = ['sneaking', 'sneak_down', 'start_sneaking', 'stop_sneaking', 'handled_teleport', 'missed_swing', 'block_breaking_delay_enabled',
  'horizontal_collision', 'vertical_collision', 'sneak_released_raw', 'sneak_pressed_raw', 'sneak_current_raw']

function kurz (t) {
  if (typeof t === 'string') return t
  if (!Array.isArray(t)) return '?'
  const [art, o] = t
  if (art === 'option') return `${kurz(o)}?`
  if (art === 'array') return `[${kurz(o.countType)}:${kurz(o.type)}]`
  if (art === 'mapper' || art === 'bitflags') return kurz(o.type)
  if (art === 'container') return `{${o.map((f) => kurz(f.type)).join(',')}}`
  return art
}
// null = alles wie erwartet, sonst was nicht passt
function pruefeAufbau (types) {
  if (!types) return 'keine Protokolldaten'
  for (const [name, [anzahl, soll]] of Object.entries(AUFBAU)) {
    const t = types[name]
    if (!t) return `${name} fehlt`
    const ist = t[0] === 'container' ? t[1].slice(0, anzahl).map((f) => `${f.name}:${kurz(f.type)}`).join(' ') : kurz(t)
    if (ist !== soll) return `${name} ist anders aufgebaut`
  }
  if (!Array.isArray(types.AbilitySet[1].flags) || types.AbilitySet[1].flags[FLIEGT_BIT] !== 'flying') return 'AbilitySet ist anders aufgebaut'
  const da = new Set(Object.values(types.InputData[1].mappings || {}))
  const fehlt = EINGABEN.find((e) => !da.has(e))
  return fehlt ? `Eingabe ${fehlt} fehlt` : null
}
function protokoll (version) {
  const bpDir = path.dirname(require.resolve('bedrock-protocol'))
  return require(require.resolve('minecraft-data', { paths: [bpDir] }))('bedrock_' + version).protocol
}

// ---------- Lesen aus den Bytes ----------
// Zahlen über 2^53 (nur bei echten Bedrock-Servern möglich) werden als Text geführt - gebraucht
// werden die Nummern nur zum Vergleichen
class Leser {
  constructor (buf, i = 0) { this.b = buf; this.i = i }
  u8 () { const v = this.b[this.i++]; if (v === undefined) throw new RangeError('Paket zu kurz'); return v }
  bool () { return this.u8() !== 0 }
  varint () {
    let v = 0
    let mal = 1
    for (let k = 0; k < 5; k++) {
      const b = this.u8()
      v += (b & 0x7f) * mal
      if (!(b & 0x80)) return v
      mal *= 128
    }
    throw new RangeError('Zahl zu lang')
  }

  zigzag () { const v = this.varint(); return v % 2 === 0 ? v / 2 : -(v + 1) / 2 }
  _lang () {
    let v = 0n
    let schieb = 0n
    for (let k = 0; k < 10; k++) {
      const b = this.u8()
      v |= BigInt(b & 0x7f) << schieb
      if (!(b & 0x80)) return v
      schieb += 7n
    }
    throw new RangeError('Zahl zu lang')
  }

  id () { // varint64
    let v = 0
    let mal = 1
    const von = this.i
    for (let k = 0; k < 7; k++) {
      const b = this.u8()
      v += (b & 0x7f) * mal
      if (!(b & 0x80)) return v
      mal *= 128
    }
    this.i = von
    return nummer(this._lang())
  }

  zigzagId () { // zigzag64
    const v = this.id()
    if (typeof v === 'number') return v % 2 === 0 ? v / 2 : -(v + 1) / 2
    const g = BigInt(v)
    return nummer((g >> 1n) ^ -(g & 1n))
  }

  f32 () { const v = this.b.readFloatLE(this.i); this.i += 4; return v }
  vec3 () { return { x: this.f32(), y: this.f32(), z: this.f32() } }
  text () { const n = this.varint(); const von = this.i; this.weiter(n); return this.b.toString('utf8', von, von + Math.min(n, 256)) }
  weiter (n) { this.i += n; if (this.i > this.b.length) throw new RangeError('Paket zu kurz') }
  block () { return { x: this.zigzag(), y: this.zigzag(), z: this.zigzag() } }
}
function nummer (g) {
  const n = typeof g === 'bigint' ? Number(g) : g
  return Number.isSafeInteger(n) ? n : String(g)
}
const alsNummer = (v) => (v === undefined || v === null ? null : nummer(BigInt(v)))

// ---------- Welt ----------
// Nur die Blocknummern der geladenen Chunks, in der gepackten Form vom Server (ausgepackt wird beim
// Nachsehen). Was sich danach ändert, steht pro Chunk in "neu".
class Welt {
  constructor (jetzt) { this.jetzt = jetzt; this.leeren() }
  leeren () { this.spalten = new Map() }
  static key (cx, cz) { return `${cx},${cz}` }

  // mitte: { cx, cz } des Accounts (zum Aufräumen)
  chunk (cx, cz, anzahl, daten, mitte) {
    const sp = { cx, cz, teile: new Map(), neu: null, extra: null, leer: anzahl === 0, seit: this.jetzt(), kaputt: false }
    try {
      if (anzahl > 64) throw new Error('unbekannte Chunk-Art')
      const r = new Leser(daten)
      const teile = []
      for (let k = 0; k < anzahl; k++) {
        const version = r.u8()
        if (version !== 9) throw new Error(`Chunk-Teil in Version ${version}`)
        const schichten = r.u8()
        const y = (r.u8() << 24) >> 24
        const s = []
        for (let l = 0; l < schichten; l++) s.push(schicht(r))
        teile.push([y, s.slice(0, 2)])
      }
      // eigene Kopie: das Original gehört zu einem viel größeren Puffer
      const kopie = Buffer.from(daten.subarray(0, r.i))
      for (const [y, s] of teile) { for (const x of s) x.b = kopie; sp.teile.set(y, s) }
    } catch (e) {
      sp.kaputt = true
      sp.teile.clear()
    }
    this.spalten.delete(Welt.key(cx, cz))
    this.spalten.set(Welt.key(cx, cz), sp)
    if (this.spalten.size > MAX_SPALTEN) this._aufraeumen(mitte)
    return sp
  }

  _aufraeumen (mitte) {
    const weit = (s) => (mitte ? Math.max(Math.abs(s.cx - mitte.cx), Math.abs(s.cz - mitte.cz)) : 0)
    const liste = [...this.spalten.entries()].sort((a, b) => weit(b[1]) - weit(a[1]))
    for (const [k] of liste.slice(0, Math.ceil(MAX_SPALTEN / 4))) this.spalten.delete(k)
  }

  setzen (x, y, z, id, schichtNr) {
    const sp = this.spalten.get(Welt.key(x >> 4, z >> 4))
    if (!sp || schichtNr > 1) return
    const feld = schichtNr === 1 ? 'extra' : 'neu'
    if (!sp[feld]) sp[feld] = new Map()
    sp[feld].set(((y + 512) << 8) | ((x & 15) << 4) | (z & 15), id)
  }

  // Blocknummer; -1 = Luft (Teil des Chunks ohne Blöcke), null = Chunk nicht da
  id (x, y, z, schichtNr = 0) {
    const sp = this.spalten.get(Welt.key(x >> 4, z >> 4))
    if (!sp || sp.kaputt) return null
    const neu = schichtNr === 1 ? sp.extra : sp.neu
    if (neu) {
      const n = neu.get(((y + 512) << 8) | ((x & 15) << 4) | (z & 15))
      if (n !== undefined) return n
    }
    const teil = sp.teile.get(y >> 4)
    const s = teil && teil[schichtNr]
    if (!s) return -1
    if (s.bits === 0) return s.palette[0]
    const i = ((x & 15) << 8) | ((z & 15) << 4) | (y & 15)
    const wort = s.b.readUInt32LE(s.von + Math.floor(i / s.proWort) * 4)
    const p = (wort >>> ((i % s.proWort) * s.bits)) & s.maske
    return p < s.palette.length ? s.palette[p] : -1
  }

  // Steht hier ein Chunk, auf den man sich verlassen kann? Beim Wechsel der Dimension schickt Geyser
  // erst leere Chunks als Platzhalter - darin nicht gleich losfallen. (Bleibt der Chunk leer, ist
  // dort wirklich nichts, z.B. in einer Void-Welt.)
  geladen (x, z) {
    const sp = this.spalten.get(Welt.key(Math.floor(x) >> 4, Math.floor(z) >> 4))
    if (!sp || sp.kaputt) return false
    return !sp.leer || this.jetzt() - sp.seit >= LEER_WARTEN_MS
  }
}
const BITS = new Set([0, 1, 2, 3, 4, 5, 6, 8, 16])
function schicht (r) {
  const kopf = r.u8()
  const bits = kopf >> 1
  if (!(kopf & 1) || !BITS.has(bits)) throw new Error('unbekannte Block-Palette')
  if (bits === 0) return { bits, palette: [r.zigzag()] }
  const proWort = Math.floor(32 / bits)
  const von = r.i
  r.weiter(Math.ceil(4096 / proWort) * 4)
  const n = r.zigzag()
  if (n < 0 || n > 4096) throw new Error('unbekannte Block-Palette')
  const palette = new Array(n)
  for (let k = 0; k < n; k++) palette[k] = r.zigzag()
  return { bits, proWort, maske: (1 << bits) - 1, von, palette }
}

// ---------- Physik (prismarine-physics, dieselbe wie bei Java-Accounts) ----------
// Sie braucht von minecraft-data nur ein paar Blocknummern - dafür reichen die Arten aus
// bedrock-bloecke.js. (Die ganzen Java-Daten pro Thread zu laden, würde viel Speicher kosten.)
const { ART } = bloecke
const PHYSIK_DATEN = {
  version: { majorVersion: '1.21' },
  attributesByName: { movementSpeed: { resource: 'minecraft:movement_speed' } },
  blocksByName: Object.fromEntries(Object.entries({
    slime_block: ART.SCHLEIM, ice: ART.EIS, packed_ice: ART.PACKEIS, frosted_ice: ART.BRUECHEIS, blue_ice: ART.BLAUEIS, soul_sand: ART.SEELENSAND,
    honey_block: ART.HONIG, cobweb: ART.NETZ, water: ART.WASSER, lava: ART.LAVA, ladder: ART.LEITER, vine: ART.RANKEN, seagrass: ART.SEEGRAS,
    kelp: ART.SEETANG, bubble_column: ART.BLASEN,
  }).map(([n, id]) => [n, { id }])),
}
let physikModul
function physikLaden () {
  if (physikModul === undefined) {
    try {
      const von = [path.dirname(require.resolve('mineflayer/package.json')), __dirname]
      const p = require.resolve('prismarine-physics', { paths: von })
      physikModul = { Physics: require(p).Physics, Vec3: require(require.resolve('vec3', { paths: [path.dirname(p)] })).Vec3 }
    } catch (e) {
      physikModul = null
    }
  }
  return physikModul
}
const STILL = Object.freeze({ forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false })

// Womit man fahren/reiten kann (Rechtsklick steigt ein) und was kein Ziel für einen Linksklick ist
const FAHRZEUGE = /^(boat|chest_boat|minecart|horse|donkey|mule|skeleton_horse|zombie_horse|pig|strider|llama|trader_llama|camel|camel_husk|happy_ghast|nautilus|zombie_nautilus)$/
const KEIN_ZIEL = new Set(['item', 'xp_orb', 'xp_bottle', 'arrow', 'thrown_trident', 'snowball', 'egg', 'ender_pearl', 'eye_of_ender_signal', 'fireball',
  'small_fireball', 'dragon_fireball', 'wither_skull', 'wither_skull_dangerous', 'shulker_bullet', 'llama_spit', 'fishing_hook', 'splash_potion', 'lingering_potion',
  'area_effect_cloud', 'fireworks_rocket', 'lightning_bolt', 'falling_block', 'moving_block', 'tnt', 'painting', 'leash_knot', 'evocation_fang', 'boat', 'chest_boat',
  'minecart', 'hopper_minecart', 'chest_minecart', 'tnt_minecart', 'command_block_minecart', 'armor_stand', 'ender_crystal', 'wind_charge_projectile',
  'breeze_wind_charge_projectile', 'ominous_item_spawner', 'ice_bomb', 'balloon', 'elder_guardian_ghost', 'tripod_camera', 'chalkboard', 'agent'])
const artName = (typ) => String(typ || '').replace(/^minecraft:/, '')

// ---------- Pro Verbindung ----------
class Bewegung {
  /**
   * @param {object} o senden(name, params), melden(ereignis, daten), log(text), version() -> '1.26.60'
   *                   jetzt() und takt=false nur für Tests (dann tick() selbst aufrufen)
   */
  constructor (o) {
    this.o = o
    this.jetzt = o.jetzt || Date.now
    this.welt = new Welt(this.jetzt)
    this.entities = new Map() // Nummer -> { id, u, typ, name, x, y, z }
    this.nachU = new Map() // andere Nummer (unique id) -> Nummer
    this.bereit = undefined // Paketaufbau geprüft?
    this.tab = null // Blocktabelle (bedrock-bloecke.js)
    this.eigeneBloecke = null
    this.gespawnt = false
    this.ende = false
    this.ownId = null
    this.ownU = null
    this.pos = null // Füße
    this.vel = null
    this.yaw = 0
    this.pitch = 0
    this.tot = false
    this.fliegt = false
    this.fahrzeug = null // Nummer (unique id) der Entity
    this.halten = 0 // bis dahin nicht fallen (nach dem Aussteigen: gleich kommt ein Teleport)
    this.effekte = { levitation: 0, slowFalling: 0 }
    this.schleicht = false
    this.schleichFlanke = 0
    this.schwung = false
    this.teleportiert = false
    this.ziel = null // letzter Teleport
    this.zurueck = [] // Zeiten, zu denen der Server uns zurückgesetzt hat
    this.pause = null // { seit, bis }
    this.pausen = 0
    this.gemeldet = null
    this.gemeldetAt = 0
    this.start = this.jetzt()
    this.letzterTick = 0
    this.ruhig = 0
    this.timer = null
    this.respawnTimer = null
    this.lesefehler = 0
  }

  log (text) { try { if (this.o.log) this.o.log(text) } catch (_) { /* egal */ } }
  melden (was, daten) { try { if (this.o.melden) this.o.melden(was, daten) } catch (_) { /* egal */ } }

  // Paketnummern dieser Version (erst beim ersten Paket: vorher steht die Version nicht immer fest)
  _vorbereiten () {
    this.bereit = false
    const version = this.o.version()
    if (!version) { this.bereit = undefined; return }
    try {
      const { types } = protokoll(version)
      const falsch = pruefeAufbau(types)
      if (falsch) throw new Error(falsch)
      if (!physikLaden()) throw new Error('prismarine-physics fehlt')
      const nr = Object.entries(types.mcpe_packet[1].find((f) => f.name === 'name').type[1].mappings)
      const lesen = new Map(Object.entries(LESEN))
      this.leser = new Map(nr.filter(([, n]) => lesen.has(n)).map(([id, n]) => [Number(id), lesen.get(n)]))
      this.bereit = true
    } catch (e) {
      this.log(`Fallen und Klicks sind für Bedrock ${version} nicht möglich (${e.message}) - der Account bleibt stehen, wo der Server ihn hinsetzt`)
    }
  }

  setzeTabelle (tab) {
    if (!tab || !tab.boxen) return
    this.grundTabelle = tab
    this._tabelleBauen()
  }

  _tabelleBauen () {
    if (!this.grundTabelle || !this.eigeneBloecke) return // erst wenn start_game da ist
    try {
      this.tab = bloecke.mitEigenen(this.grundTabelle, this.eigeneBloecke.liste)
      const { Physics } = physikLaden()
      this.physik = Physics(PHYSIK_DATEN, this)
      this.wecken()
    } catch (e) {
      this.tab = null
      this.log(`Blöcke des Servers nicht lesbar (${e.message}) - der Account fällt nicht von selbst`)
    }
  }

  startGame (d) {
    if (!d) return
    this.ownId = alsNummer(d.runtime_entity_id)
    this.ownU = d.entity_id !== undefined && d.entity_id !== null ? alsNummer(d.entity_id) : this.ownId
    if (d.rotation) {
      this.pitch = Number(d.rotation.x) || 0
      this.yaw = Number(d.rotation.z) || 0
    }
    if (d.block_network_ids_are_hashes) {
      // nur bei echten Bedrock-Servern möglich (Geyser zählt durch)
      this.log('Der Server nummeriert Blöcke anders - der Account fällt nicht von selbst')
      return
    }
    this.eigeneBloecke = { liste: d.block_properties }
    this._tabelleBauen()
  }

  spawn () { this.gespawnt = true; this.wecken() }

  leben (hp) {
    if (!Number.isFinite(hp)) return
    if (hp > 0) {
      if (this.tot) { this.tot = false; clearTimeout(this.respawnTimer); this.respawnTimer = null; this.wecken() }
      return
    }
    if (this.tot) return
    this.tot = true
    if (this.vel) this.vel = this._vec(0, 0, 0)
    this.log('Account ist gestorben - drücke auf „Wiederbeleben“')
    // Wie mineflayer bei Java-Accounts: von selbst auf "Respawn" drücken (bis der Server antwortet)
    const druecken = (mal) => {
      if (this.ende || !this.tot || this.ownId === null) return
      try { this.o.senden('respawn', { position: { x: 0, y: 0, z: 0 }, state: 2, runtime_entity_id: BigInt(this.ownId) }) } catch (_) { return }
      if (mal < 5) this.respawnTimer = this._spaeter(() => druecken(mal + 1), 5000)
    }
    this.respawnTimer = this._spaeter(() => druecken(1), 1000)
  }

  _spaeter (fn, ms) { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t }
  _vec (x, y, z) { return new (physikLaden().Vec3)(x, y, z) }

  stop () {
    this.ende = true
    clearTimeout(this.timer)
    clearTimeout(this.respawnTimer)
    this.welt.leeren()
    this.entities.clear()
    this.nachU.clear()
  }

  // ---------- Pakete vom Server (rohe Bytes) ----------
  paket (buf) {
    if (this.ende) return
    if (this.bereit === undefined) this._vorbereiten()
    if (!this.bereit) return
    try {
      const r = new Leser(buf)
      const lese = this.leser.get(r.varint() & 0x3ff)
      if (lese) lese(this, r)
    } catch (e) {
      if (++this.lesefehler === 1) this.log(`Paket für die Bewegung nicht lesbar (${e.message}) - weitere werden still übersprungen`)
    }
  }

  _eigenePosition (p, yaw, pitch, mode) {
    if (Number.isFinite(yaw)) this.yaw = yaw
    if (Number.isFinite(pitch)) this.pitch = pitch
    if (mode === 3) { this.wecken(); return } // nur Blickrichtung
    // nach einem Dimensionswechsel steht Geyser kurz auf (0, 32767, 0)
    if (![p.x, p.y, p.z].every(Number.isFinite) || p.y > 30000) { this.pos = null; return }
    const neu = this._vec(p.x, p.y - AUGEN, p.z)
    const jetzt = this.jetzt()
    // Setzt der Server uns immer wieder an dieselbe Stelle zurück, sieht er dort etwas, das wir nicht
    // sehen (z.B. ein Boot unter den Füßen): dann nicht endlos dagegen anfallen
    if (this.ziel && this.pos && neu.distanceTo(this.ziel) < 1 && neu.distanceTo(this.pos) > 0.05) {
      this.zurueck = this.zurueck.filter((t) => jetzt - t < BREMSE.inMs)
      this.zurueck.push(jetzt)
      if (this.zurueck.length >= BREMSE.anzahl) {
        const ms = BREMSE.pausen[Math.min(this.pausen, BREMSE.pausen.length - 1)]
        if (++this.pausen === 1) this.log(`Der Server setzt den Account immer wieder zurück - er bleibt jetzt erst einmal stehen (${ms / 1000} s)`)
        this.pause = { seit: jetzt, bis: jetzt + ms }
        this.zurueck = []
      }
    } else if (!this.ziel || neu.distanceTo(this.ziel) >= 1) {
      this.zurueck = []
      this.pause = null
      this.pausen = 0
    }
    this.ziel = neu.clone()
    this.pos = neu
    this.vel = this._vec(0, 0, 0)
    this.zustand = null
    this.teleportiert = true
    this.halten = 0
    this.gemeldet = { x: neu.x, y: neu.y, z: neu.z } // der Haupt-Thread liest dieses Paket selbst
    this.wecken()
  }

  _entity (id, daten) {
    if (this.entities.size >= MAX_ENTITIES && !this.entities.has(id)) return
    this.entities.set(id, daten)
    this.nachU.set(daten.u, id)
  }

  _verlinkt (gefahren, fahrer, typ) {
    if (fahrer !== this.ownU) return
    if (typ === 0) {
      if (this.fahrzeug === null || (this.fahrzeug !== gefahren && this.entities.has(this.nachU.get(this.fahrzeug)))) return
      this._aussteigen()
    } else {
      this.fahrzeug = gefahren
      const e = this.entities.get(this.nachU.get(gefahren))
      this.melden('fahrzeug', { typ: e ? artName(e.typ) : 'unknown' })
      this.wecken()
    }
  }

  _aussteigen () {
    this.fahrzeug = null
    this.vel = this._vec(0, 0, 0)
    this.zustand = null
    this.halten = this.jetzt() + 500
    this.melden('fahrzeug', { typ: null })
    this.wecken()
  }

  _blockGeaendert (p) {
    const o = this.pos
    if (!o || Math.abs(p.x - o.x) >= 3 || Math.abs(p.z - o.z) >= 3 || Math.abs(p.y - o.y) >= 4) return
    // direkt unter den Füßen: ein neuer Versuch lohnt sich (frühestens nach 5 s)
    if (this.pause && p.x === Math.floor(o.x) && p.z === Math.floor(o.z) && p.y < o.y && this.jetzt() - this.pause.seit > 5000) this.pause = null
    this.wecken()
  }

  // ---------- Takt ----------
  wecken () {
    this.ruhig = 0
    if (this.o.takt === false || this.ende || !this.gespawnt || !this.bereit) return
    if (this.timer && !this.langsam) return
    clearTimeout(this.timer)
    this._planen(TICK_MS)
  }

  _planen (ms) {
    this.langsam = ms > TICK_MS
    this.timer = this._spaeter(() => {
      this.timer = null
      const an = this.jetzt()
      this.tick()
      if (this.ende || this.timer) return
      const pause = this.ruhig >= RUHE_NACH ? RUHE_MS : TICK_MS
      this._planen(Math.max(5, pause - Math.max(0, this.jetzt() - an)))
    }, ms)
  }

  // Wie der Client: 1. eigene Bewegung ausrechnen, 2. Ergebnis und gedrückte Tasten schicken
  tick () {
    if (this.ende || !this.gespawnt || !this.bereit || !this.pos || this.tot || this.ownId === null) { this.ruhig++; return }
    const tasten = ['block_breaking_delay_enabled']
    let delta = this.vel
    let bewegt = false
    // Rechnet er gerade nicht (Chunk fehlt, fliegt, pausiert), schickt er auch keine Position: Wer dem
    // Server immer wieder dieselbe Stelle in der Luft meldet, wird wegen "Fliegen" rausgeworfen.
    let melden = false
    if (this.teleportiert) {
      // Erst den Teleport bestätigen (genau die Stelle, die der Server geschickt hat), dann fallen
      this.teleportiert = false
      tasten.push('handled_teleport')
      bewegt = melden = true
    } else if (this.fahrzeug !== null) {
      const e = this.entities.get(this.nachU.get(this.fahrzeug))
      if (e && Math.abs(e.x) < 3e7) {
        if (e.x !== this.pos.x || e.y !== this.pos.y || e.z !== this.pos.z) bewegt = true
        this.pos = this._vec(e.x, e.y, e.z)
      }
      delta = this.vel = this._vec(0, 0, 0)
      melden = true
    } else if (this._faellt()) {
      const vorher = this.pos.clone()
      const s = this._rechnen()
      if (s) {
        delta = this.vel
        if (s.isCollidedVertically) tasten.push('vertical_collision')
        if (s.isCollidedHorizontally) tasten.push('horizontal_collision')
        bewegt = this.pos.distanceTo(vorher) > 1e-5 || !s.onGround
        melden = true
      }
    } else {
      delta = this.vel = this._vec(0, 0, 0)
    }
    if (this.schleichFlanke > 0) tasten.push('start_sneaking', 'sneak_pressed_raw')
    if (this.schleichFlanke < 0) tasten.push('stop_sneaking', 'sneak_released_raw')
    if (this.schleicht) tasten.push('sneaking', 'sneak_down', 'sneak_current_raw')
    if (this.schwung) tasten.push('missed_swing')
    if (melden || this.schleichFlanke || this.schwung) this._senden(tasten, delta)
    this.schleichFlanke = 0
    this.schwung = false
    this.ruhig = bewegt ? 0 : this.ruhig + 1
    this._positionMelden()
  }

  _faellt () {
    if (!this.tab || this.fliegt || this.pos.y < -300 || this.jetzt() < this.halten) return false
    if (this.pause) {
      if (this.jetzt() < this.pause.bis) return false
      this.pause = null
    }
    const { x, z } = this.pos
    const v = this.vel
    for (const [dx, dz] of [[0.3, 0.3], [0.3, -0.3], [-0.3, 0.3], [-0.3, -0.3]]) {
      if (!this.welt.geladen(x + dx, z + dz) || !this.welt.geladen(x + dx + v.x, z + dz + v.z)) return false
    }
    return true
  }

  _rechnen () {
    if (!this.zustand) {
      this.zustand = {
        onGround: false, isInWater: false, isInLava: false, isInWeb: false, isCollidedHorizontally: false, isCollidedVertically: false,
        elytraFlying: false, elytraEquipped: false, jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0, attributes: {}, yaw: 0, pitch: 0,
        jumpBoost: 0, speed: 0, slowness: 0, dolphinsGrace: 0, depthStrider: 0,
      }
    }
    const s = this.zustand
    const vorPos = this.pos.clone()
    s.pos = this.pos.clone()
    s.vel = this.vel.clone()
    s.control = { ...STILL, sneak: this.schleicht }
    s.slowFalling = this.effekte.slowFalling
    s.levitation = this.effekte.levitation
    try {
      this.physik.simulatePlayer(s, this)
      if (![s.pos.x, s.pos.y, s.pos.z, s.vel.x, s.vel.y, s.vel.z].every(Number.isFinite)) throw new Error('ungültige Position')
    } catch (e) {
      this.log(`Fallen abgeschaltet (${e.message})`)
      this.tab = null
      this.pos = vorPos
      this.vel = this._vec(0, 0, 0)
      return null
    }
    this.pos = s.pos
    this.vel = s.vel
    return s
  }

  // Block für prismarine-physics
  getBlock (p) {
    const x = Math.floor(p.x)
    const y = Math.floor(p.y)
    const z = Math.floor(p.z)
    const id = this.welt.id(x, y, z)
    if (id === null) return null
    const t = this.tab
    const position = this._vec(x, y, z)
    if (id === -1) return { type: ART.LUFT, metadata: 0, shapes: [], boundingBox: 'empty', isWaterlogged: false, position }
    const bekannt = id >= 0 && id < t.anzahl
    const shapes = bekannt ? t.boxen[t.form[id]] : t.boxen[1]
    const extra = this.welt.id(x, y, z, 1)
    return {
      type: bekannt ? t.art[id] : ART.NORMAL,
      metadata: bekannt ? t.meta[id] : 0,
      shapes,
      boundingBox: shapes.length ? 'block' : 'empty',
      isWaterlogged: extra > 0 && extra < t.anzahl && t.art[extra] === ART.WASSER,
      position,
    }
  }

  _senden (tasten, d) {
    const nr = Math.max(this.letzterTick + 1, Math.floor((this.jetzt() - this.start) / TICK_MS))
    this.letzterTick = nr
    const yaw = this.yaw
    const pitch = this.pitch
    const ry = (yaw * Math.PI) / 180
    const rp = (pitch * Math.PI) / 180
    const still = { x: 0, z: 0 }
    try {
      this.o.senden('player_auth_input', {
        pitch,
        yaw,
        position: { x: this.pos.x, y: this.pos.y + AUGEN, z: this.pos.z },
        move_vector: still,
        head_yaw: yaw,
        input_data: tasten,
        input_mode: 'mouse',
        play_mode: 'screen',
        interaction_model: 'crosshair',
        interact_rotation: { x: pitch, z: yaw },
        tick: BigInt(nr),
        delta: { x: d.x, y: d.y, z: d.z },
        analogue_move_vector: still,
        camera_orientation: { x: -Math.sin(ry) * Math.cos(rp), y: -Math.sin(rp), z: Math.cos(ry) * Math.cos(rp) },
        raw_move_vector: still,
      })
    } catch (e) {
      if (!this.sendefehler) this.log(`Position konnte nicht geschickt werden (${e.message})`)
      this.sendefehler = true
    }
  }

  // Position fürs Dashboard, in derselben Form wie das Paket move_player vom Server
  _positionMelden () {
    const g = this.gemeldet
    const p = this.pos
    if (g && Math.abs(g.x - p.x) < 0.01 && Math.abs(g.y - p.y) < 0.01 && Math.abs(g.z - p.z) < 0.01) return
    const jetzt = this.jetzt()
    if (jetzt - this.gemeldetAt < MELDEN_MS && this.ruhig === 0) return
    this.gemeldetAt = jetzt
    this.gemeldet = { x: p.x, y: p.y, z: p.z }
    this.melden('position', { x: p.x, y: p.y + AUGEN, z: p.z, yaw: this.yaw })
  }

  // ---------- Befehle aus dem Dashboard ----------
  _naechste (passt) {
    let best = null
    let weite = Infinity
    for (const e of this.entities.values()) {
      if (e.id === this.ownId || !passt(e)) continue
      const d = Math.hypot(e.x - this.pos.x, e.y - this.pos.y, e.z - this.pos.z)
      if (d <= REICHWEITE && d < weite) { best = e; weite = d }
    }
    if (!best) return null
    return {
      id: String(best.id),
      typ: artName(best.typ),
      name: best.name || null,
      player: { x: this.pos.x, y: this.pos.y + AUGEN, z: this.pos.z },
      click: { x: best.x, y: best.y + 0.3, z: best.z }
    }
  }

  befehl (was, args = {}) {
    if (this.ende || !this.gespawnt || !this.pos) throw new Error('Der Account ist noch nicht im Spiel')
    if (!this.bereit) throw new Error('Mit dieser Bedrock-Version geht das nicht')
    if (this.tot) throw new Error('Der Account ist gerade gestorben')
    if (was === 'schleichen') {
      const an = !!args.an
      if (an !== this.schleicht) {
        this.schleicht = an
        this.schleichFlanke = an ? 1 : -1
      }
      this.wecken()
      return { schleicht: an, fahrzeug: this.fahrzeug !== null }
    }
    if (was === 'schwingen') {
      this.schwung = true
      this.wecken()
      return {}
    }
    if (was === 'fahrzeug') {
      // sitzt er schon irgendwo drin, ist kein weiteres gemeint
      const ziel = this.fahrzeug === null ? this._naechste((e) => FAHRZEUGE.test(artName(e.typ))) : null
      if (ziel && this.schleicht) throw new Error('Erst „Schleichen“ ausschalten – beim Schleichen steigt man nicht ein')
      return ziel
    }
    if (was === 'angriff') return this._naechste((e) => (e.spieler || /^minecraft:/.test(e.typ)) && !KEIN_ZIEL.has(artName(e.typ)) && e.u !== this.fahrzeug)
    throw new Error('Unbekannter Befehl')
  }
}

// ---------- Leser je Paket ----------
const LESEN = {
  level_chunk (b, r) {
    const cx = r.zigzag()
    const cz = r.zigzag()
    r.zigzag()
    const anzahl = r.varint()
    if (r.bool()) r.zigzag()
    r.bool()
    r.weiter(r.varint() * 8)
    const n = r.varint()
    const von = r.i
    r.weiter(n)
    const mitte = b.pos ? { cx: Math.floor(b.pos.x) >> 4, cz: Math.floor(b.pos.z) >> 4 } : null
    const sp = b.welt.chunk(cx, cz, anzahl, r.b.subarray(von, von + n), mitte)
    if (sp.kaputt && !b.chunkFehler) {
      b.chunkFehler = true
      b.log('Chunks des Servers nicht lesbar - der Account fällt dort nicht von selbst')
    }
    if (mitte && Math.abs(mitte.cx - cx) <= 1 && Math.abs(mitte.cz - cz) <= 1) b.wecken()
  },
  update_block (b, r) {
    const p = r.block()
    const id = r.varint()
    r.varint()
    b.welt.setzen(p.x, p.y, p.z, id, r.varint())
    b._blockGeaendert(p)
  },
  update_subchunk_blocks (b, r) {
    r.block()
    for (let schichtNr = 0; schichtNr < 2; schichtNr++) {
      const n = r.varint()
      for (let k = 0; k < n; k++) {
        const p = r.block()
        const id = r.varint()
        r.varint()
        r.id()
        r.varint()
        b.welt.setzen(p.x, p.y, p.z, id, schichtNr)
        b._blockGeaendert(p)
      }
    }
  },
  add_entity (b, r) {
    const u = r.zigzagId()
    const id = r.id()
    const typ = r.text()
    b._entity(id, { id, u, typ, name: null, ...r.vec3() })
  },
  add_player (b, r) {
    r.weiter(16)
    const name = r.text()
    const id = r.id()
    r.text()
    const p = r.vec3()
    // andere Spieler: Geyser nutzt für beide Nummern dieselbe
    b._entity(id, { id, u: id, typ: 'minecraft:player', spieler: true, name: name.replace(/§./g, '').slice(0, 40), x: p.x, y: p.y - AUGEN, z: p.z })
  },
  remove_entity (b, r) {
    const u = r.zigzagId()
    const id = b.nachU.get(u)
    if (id === undefined) return
    b.nachU.delete(u)
    b.entities.delete(id)
    if (b.fahrzeug === u) b._aussteigen()
  },
  move_entity (b, r) {
    const e = b.entities.get(r.id())
    if (!e) return
    r.u8()
    const p = r.vec3()
    e.x = p.x; e.y = e.spieler ? p.y - AUGEN : p.y; e.z = p.z
  },
  move_entity_delta (b, r) {
    const e = b.entities.get(r.id())
    if (!e) return
    if (r.bool()) e.x = r.f32()
    if (r.bool()) e.y = e.spieler ? r.f32() - AUGEN : r.f32()
    if (r.bool()) e.z = r.f32()
  },
  set_entity_link (b, r) {
    const gefahren = r.zigzagId()
    const fahrer = r.zigzagId()
    b._verlinkt(gefahren, fahrer, r.u8())
  },
  set_entity_motion (b, r) {
    if (r.id() !== b.ownId || !b.pos || b.fahrzeug !== null) return
    const v = r.vec3()
    if (![v.x, v.y, v.z].every((n) => Number.isFinite(n) && Math.abs(n) < 100)) return
    b.vel = b._vec(v.x, v.y, v.z)
    b.wecken()
  },
  move_player (b, r) {
    const id = r.varint()
    const p = r.vec3()
    const pitch = r.f32()
    const yaw = r.f32()
    r.f32()
    const mode = r.u8()
    if (id === b.ownId) return b._eigenePosition(p, yaw, pitch, mode)
    const e = b.entities.get(id)
    if (e) { e.x = p.x; e.y = p.y - AUGEN; e.z = p.z }
  },
  change_dimension (b) {
    b.welt.leeren()
    b.entities.clear()
    b.nachU.clear()
    b.pos = null
    b.ziel = null
    b.pause = null
    if (b.fahrzeug !== null) { b.fahrzeug = null; b.melden('fahrzeug', { typ: null }) }
  },
  mob_effect (b, r) {
    if (r.id() !== b.ownId) return
    const was = r.u8()
    const nr = r.zigzag()
    const stufe = was === 3 ? 0 : r.zigzag() + 1
    if (nr === 24) b.effekte.levitation = stufe
    else if (nr === 27) b.effekte.slowFalling = stufe
    else return
    b.wecken()
  },
  update_abilities (b, r) {
    const u = nummer(r.b.readBigInt64LE(r.i))
    r.weiter(8)
    if (u !== b.ownU) return
    r.u8()
    r.u8()
    let fliegt = false
    for (let n = r.u8(); n > 0; n--) {
      r.weiter(6)
      if ((r.b.readUInt32LE(r.i) >>> FLIEGT_BIT) & 1) fliegt = true
      r.weiter(16)
    }
    if (fliegt !== b.fliegt) { b.fliegt = fliegt; b.wecken() }
  },
}

// ---------- An einen bedrock-protocol-Client hängen ----------
// Nach dem Paketfilter aufrufen (der verwirft die meisten Pakete, die hier gelesen werden).
// opts: { log(text), melden(ereignis, daten) } - liefert { befehl(was, args), setzeTabelle(tab), stop() }
// (takt/jetzt nur für Tests, siehe Bewegung)
function anbinden (client, opts = {}) {
  if (!client || typeof client.readPacket !== 'function' || typeof client.on !== 'function') return null
  const b = new Bewegung({
    log: opts.log,
    melden: opts.melden,
    version: () => client.options && client.options.version,
    senden: (name, params) => client.queue(name, params),
    takt: opts.takt,
    jetzt: opts.jetzt,
  })
  const weiter = client.readPacket
  client.readPacket = (paket) => {
    b.paket(paket)
    return weiter.call(client, paket)
  }
  client.on('start_game', (d) => { try { b.startGame(d) } catch (e) { b.log(`start_game nicht auswertbar (${e.message})`) } })
  client.on('spawn', () => b.spawn())
  client.on('update_attributes', (d) => {
    if (!d || b.ownId === null || alsNummer(d.runtime_entity_id) !== b.ownId) return
    const hp = (Array.isArray(d.attributes) ? d.attributes : []).find((a) => a && a.name === 'minecraft:health')
    if (hp) b.leben(Number(hp.current))
  })
  client.on('close', () => b.stop())
  return b
}

module.exports = { anbinden, Bewegung, Welt, Leser, pruefeAufbau, protokoll, PAKETE: ['update_attributes'], AUGEN }
