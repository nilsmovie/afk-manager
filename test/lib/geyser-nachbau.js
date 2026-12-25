// Kleiner Nachbau von Geyser (Bedrock-Spieler auf einem Java-Server) für die Bewegung:
//  - baut Chunks so zusammen, wie Geyser sie schickt (Chunk-Teile Version 9, Palette mit Blocknummern)
//  - wertet player_auth_input aus wie Geysers BedrockMovePlayer / InputCache: Teleports müssen
//    bestätigt werden, "auf dem Boden" nur mit Kollision und Fallgeschwindigkeit davor, zu große
//    Abweichungen setzen den Spieler zurück, Schleichen steigt aus
// Was beim Java-Server ankäme, steht in java[].
'use strict'

const path = require('path')
const bpDir = path.dirname(require.resolve('bedrock-protocol/package.json'))
const { createSerializer, createDeserializer } = require(path.join(bpDir, 'src/transforms/serializer'))
const bloecke = require('../../bedrock-bloecke')

const zz = (v) => (v >= 0 ? v * 2 : -v * 2 - 1)
const vi = (v) => { const o = []; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 128; o.push(b) } while (v); return o }

// Ein Chunk-Teil (16x16x16), fn(x, y, z) -> Blocknummer (x/z 0-15, y 0-15); wasser: zweite Schicht
function schicht (fn) {
  const pal = []
  const idx = new Array(4096)
  for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = 0; y < 16; y++) {
    const v = fn(x, y, z)
    let p = pal.indexOf(v)
    if (p < 0) p = pal.push(v) - 1
    idx[(x << 8) | (z << 4) | y] = p
  }
  if (pal.length === 1) return Buffer.from([1, ...vi(zz(pal[0]))])
  const bits = [1, 2, 3, 4, 5, 6, 8, 16].find((b) => pal.length <= (1 << b))
  const proWort = Math.floor(32 / bits)
  const w = Buffer.alloc(Math.ceil(4096 / proWort) * 4)
  for (let i = 0; i < 4096; i++) {
    const o = Math.floor(i / proWort) * 4
    w.writeUInt32LE((w.readUInt32LE(o) | (idx[i] << ((i % proWort) * bits))) >>> 0, o)
  }
  return Buffer.concat([Buffer.from([(bits << 1) | 1]), w, Buffer.from([...vi(zz(pal.length)), ...pal.flatMap((p) => vi(zz(p)))])])
}
function teil (y, fn, fn2) {
  return Buffer.concat([Buffer.from([9, fn2 ? 2 : 1, y & 255]), schicht(fn), ...(fn2 ? [schicht(fn2)] : [])])
}

class GeyserNachbau {
  // senden(name, params): Paket an den Client; block(x, y, z) -> Blocknummer der Welt
  constructor ({ version = '1.26.60', senden, block, id = 7 }) {
    this.version = version
    this.tab = bloecke.tabelle(version)
    this.senden = senden
    this.grund = block
    this.geaendert = new Map()
    this.id = id
    this.pos = null
    this.offen = null // unbestätigter Teleport
    this.offenSeit = 0
    this.onGround = false
    this.delta = { x: 0, y: 0, z: 0 }
    this.seit = 0
    this.fahrzeug = null
    this.schleicht = false
    this.java = []
    this.eingaben = []
    this.korrekturen = 0
    this.teleports = 0
  }

  nr (name, k = 0) { const i = this.tab.namen.indexOf(name); if (i < 0) throw new Error(`Block ${name}?`); return this.tab.start[i] + k }
  block (x, y, z) { const k = `${x},${y},${z}`; return this.geaendert.has(k) ? this.geaendert.get(k) : this.grund(x, y, z) }
  form (id) { return this.tab.boxen[this.tab.form[id]] || [] }

  // von/bis: Chunk-Teile (y / 16)
  chunk (cx, cz, von = 3, bis = 5) {
    const teile = []
    for (let s = von; s <= bis; s++) teile.push(teil(s, (x, y, z) => this.block(cx * 16 + x, s * 16 + y, cz * 16 + z)))
    // danach kommen Biome usw. - das liest der Account nicht
    const payload = Buffer.concat([...teile, Buffer.from([1, 0, 0xff, 0xff, 0])])
    this.senden('level_chunk', { x: cx, z: cz, dimension: 0, sub_chunk_count: teile.length, highest_subchunk_count: undefined, cache_enabled: false, blobs: [], payload, client_biome_update: false })
  }

  leererChunk (cx, cz) {
    this.senden('level_chunk', { x: cx, z: cz, dimension: 0, sub_chunk_count: 0, highest_subchunk_count: undefined, cache_enabled: false, blobs: [], payload: Buffer.from([1, 0, 0]), client_biome_update: false })
  }

  setze (x, y, z, id) {
    this.geaendert.set(`${x},${y},${z}`, id)
    this.senden('update_block', { position: { x, y, z }, block_runtime_id: id, flags: { neighbors: true, network: true }, layer: 0 })
  }

  bewege (mode, p) {
    this.senden('move_player', { runtime_id: this.id, position: { x: p.x, y: p.y + 1.62, z: p.z }, pitch: 0, yaw: 90, head_yaw: 90, mode, on_ground: false, ridden_runtime_id: 0, teleport: mode === 'teleport' ? { cause: 'behavior', source_entity_type: 0 } : undefined, tick: 0n })
  }

  teleport (x, y, z, mode = 'teleport') {
    if (this.fahrzeug) return // wie Geyser: im Fahrzeug werden Teleports übergangen
    this.pos = { x, y, z }
    this.offen = { x, y, z }
    this.offenSeit = 0
    this.teleports++
    this.bewege(mode, this.pos)
  }

  steigeEin (entity) { this.fahrzeug = entity; this.senden('set_entity_link', { link: { ridden_entity_id: BigInt(entity), rider_entity_id: BigInt(this.id), type: 1, immediate: false, rider_initiated: false, angular_velocity: 0 } }) }
  steigeAus (x, y, z) {
    const e = this.fahrzeug
    this.fahrzeug = null
    this.senden('set_entity_link', { link: { ridden_entity_id: BigInt(e), rider_entity_id: BigInt(this.id), type: 0, immediate: false, rider_initiated: false, angular_velocity: 0 } })
    this.teleport(x, y, z)
  }

  _drin (p) {
    for (let x = Math.floor(p.x - 0.3); x <= Math.floor(p.x + 0.2999); x++) for (let z = Math.floor(p.z - 0.3); z <= Math.floor(p.z + 0.2999); z++) for (let y = Math.floor(p.y) - 1; y <= Math.floor(p.y + 1.8); y++) {
      for (const b of this.form(this.block(x, y, z))) {
        if (p.x + 0.2999 > x + b[0] && p.x - 0.2999 < x + b[3] && p.y + 1.7999 > y + b[1] && p.y + 1e-4 < y + b[4] && p.z + 0.2999 > z + b[2] && p.z - 0.2999 < z + b[5]) return true
      }
    }
    return false
  }

  // player_auth_input (schon entschlüsselt)
  eingabe (p) {
    const t = new Set(p.input_data)
    this.eingaben.push(p)
    if (t.has('start_sneaking')) this.schleicht = true
    if (t.has('stop_sneaking')) this.schleicht = false
    if (t.has('missed_swing')) this.java.push({ typ: 'schwung' })
    const neu = { x: p.position.x, y: Number(Math.fround(p.position.y).toPrecision(8)) - 1.62, z: p.position.z }
    if (this.offen) {
      const o = this.offen
      if (Math.abs(o.x - neu.x) < 0.1 && Math.abs(o.y - neu.y) < 0.1 && Math.abs(o.z - neu.z) < 0.1) { this.offen = null; this.java.push({ typ: 'bestaetigt' }); return }
      if (++this.offenSeit >= 20) { this.offenSeit = 0; this.bewege('teleport', o) }
      return
    }
    const onGround = !this.fahrzeug && t.has('vertical_collision') && this.delta.y < 0
    const anders = Math.hypot(neu.x - this.pos.x, neu.y - this.pos.y, neu.z - this.pos.z) > 2e-4
    if (this.fahrzeug) {
      this.pos = neu
    } else if (++this.seit >= 20 || anders) {
      this.seit = 0
      if (this._drin(neu)) {
        // Java-Server: "moved wrongly" -> zurück
        this.korrekturen++
        this.teleport(this.pos.x, this.pos.y, this.pos.z)
        return
      }
      this.pos = neu
      this.java.push({ typ: 'pos', ...neu, onGround })
    } else if (onGround !== this.onGround) this.java.push({ typ: 'status', onGround })
    this.onGround = onGround
    this.delta = p.delta
  }
}

// Pakete in Bytes verwandeln und zurück, mit denselben Serialisierern wie im echten Spiel
function bytes (version) {
  const ser = createSerializer(version)
  const des = createDeserializer(version)
  return {
    schreiben: (name, params) => ser.createPacketBuffer({ name, params }),
    lesen: (buf) => { const d = des.parsePacketBuffer(buf); return { name: d.data.name, params: d.data.params } },
  }
}

module.exports = { GeyserNachbau, bytes, teil }
