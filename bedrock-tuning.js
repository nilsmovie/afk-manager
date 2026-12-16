// Entlastung fuer Bedrock-Bots - benutzt vom Haupt-Thread (server.js) UND von jedem
// Bedrock-Thread (bedrock-worker.js). Ein Thread hat eigene Module, deshalb muss jeder
// Thread die Anpassungen selbst einschalten.
'use strict'

const path = require('path')

// bedrock-protocol entpackt JEDES empfangene Datenpaket mit einem 500-KB-Puffer (zlib chunkSize
// 512000). Bei den vielen kleinen Paketen pro Sekunde ist das rund 5x langsamer als der normale
// Puffer und erzeugt jede Menge Speichermuell - das Ergebnis ist mit kleinem Puffer identisch.
function enableFastInflate () {
  const zlib = require('zlib')
  if (zlib.inflateRawSync.__afkFast) return
  const origInflateRawSync = zlib.inflateRawSync
  const fast = function inflateRawSync (buffer, opts) {
    if (opts && opts.chunkSize === 512000) opts = { ...opts, chunkSize: 16 * 1024 }
    return origInflateRawSync.call(this, buffer, opts)
  }
  fast.__afkFast = true
  zlib.inflateRawSync = fast
}

// Pakete, die bedrock-protocol fuer Anmeldung, Verschluesselung und Spawn selbst braucht, dazu die
// Latenz-Abfrage des Servers (wird beantwortet - Geyser leitet darueber die Keep-Alives des
// Java-Servers weiter) und die Warnung bei fehlerhaften Paketen von uns.
// (item_registry braucht er nur fuer Inventar-Pakete, die der Filter sowieso verwirft)
const DEFAULT_KEEP_PACKETS = [
  'network_settings', 'server_to_client_handshake', 'play_status', 'disconnect',
  'resource_packs_info', 'resource_pack_stack', 'start_game',
  'network_stack_latency', 'packet_violation_warning'
]
// Ohne diese kommt kein Bot ins Spiel - fehlt einer in den Protokolldaten, bleibt der Filter aus
const REQUIRED_PACKETS = ['network_settings', 'server_to_client_handshake', 'play_status', 'disconnect', 'resource_packs_info', 'resource_pack_stack', 'start_game']

function keepPacketNames (extra) {
  return [...DEFAULT_KEEP_PACKETS, ...String(extra || '').split(',').map((s) => s.trim()).filter(Boolean)]
}

const keepIdCache = new Map() // "Version|Namen" -> Set der Paket-IDs (oder null = Filter aus)

function keepIds (version, names, { quiet = false } = {}) {
  const key = `${version}|${names.join(',')}`
  if (keepIdCache.has(key)) return keepIdCache.get(key)
  let ids = null
  try {
    // minecraft-data so laden, wie bedrock-protocol es selbst tut (gleiche Version der Daten)
    const bpDir = path.dirname(require.resolve('bedrock-protocol'))
    const mcData = require(require.resolve('minecraft-data', { paths: [bpDir] }))('bedrock_' + version)
    const header = mcData.protocol.types.mcpe_packet[1].find((f) => f.name === 'name')
    const mappings = header.type[1].mappings
    const found = new Set()
    ids = new Set()
    for (const [id, name] of Object.entries(mappings)) {
      if (names.includes(name)) { ids.add(Number(id)); found.add(name) }
    }
    const missing = REQUIRED_PACKETS.filter((n) => !found.has(n))
    if (missing.length) {
      if (!quiet) console.warn(`[Bedrock] Paketfilter aus: ${missing.join(', ')} fehlt in den Protokolldaten fuer ${version}`)
      ids = null
    } else if (!quiet) {
      console.log(`[Bedrock] Paketfilter an (${version}): ${ids.size} von ${Object.keys(mappings).length} Pakettypen werden gelesen, der Rest verworfen`)
    }
  } catch (e) {
    if (!quiet) console.warn(`[Bedrock] Paketfilter aus: Protokolldaten fuer ${version} nicht lesbar (${e.message})`)
    ids = null
  }
  keepIdCache.set(key, ids)
  return ids
}

// Haengt den Filter vor das Lesen der Pakete. Jedes Paket beginnt mit einer varint-Kopfzeile,
// deren untere 10 Bit die Paket-ID sind - mehr muss fuer die Entscheidung nicht gelesen werden.
// counters: { read, dropped } wird hochgezaehlt; onCount(read?) optional fuer Summen.
// Pakete, die Geyser für jeden Spieler in der Nähe schickt, die aber nur für den eigenen Spieler
// gebraucht werden: die Spieler-Nummer steht gleich hinter dem Kopf (varint) - fremde werden
// verworfen, ohne sie zu lesen (move_player kommt bei vielen Spielern sehr oft).
const OWN_ONLY_PACKETS = ['move_player']
// Karten: Geyser schickt die Bilder aller Karten, die der Account sieht (auch in Rahmen am Spawn).
// Gebraucht werden nur die aus dem eigenen Inventar - die Kartennummer steht gleich hinter dem Kopf.
const MAP_PACKETS = ['clientbound_map_item_data']
const zigzag = (v) => (v % 2 === 0 ? v / 2 : -(v + 1) / 2)
// Kartennummer eines Bedrock-Items (Geyser: NBT "map_uuid" = Nummer der Java-Karte)
function mapIdOfRaw (it) {
  const ex = it && it.extra
  if (!ex || !ex.has_nbt || ex.has_nbt === 'false' || !ex.nbt) return undefined
  try {
    const n = ex.nbt.nbt !== undefined ? ex.nbt.nbt : ex.nbt
    const v = n && n.value && n.value.map_uuid ? n.value.map_uuid.value : undefined
    const id = Array.isArray(v) ? v[0] * 4294967296 + (v[1] >>> 0) : typeof v === 'bigint' ? Number(v) : v
    return Number.isInteger(id) && id >= 0 && id <= 0x7fffffff ? id : undefined
  } catch (_) {
    return undefined
  }
}
// Merkt sich, welche Karten gerade im Inventar bzw. in einem Fenster liegen (für den Paketfilter)
function noteMapItems (client, name, data) {
  if (!client || !data || typeof data !== 'object') return
  if (name !== 'inventory_content' && name !== 'inventory_slot' && name !== 'container_close') return
  const slots = client.__afkMapSlots || (client.__afkMapSlots = new Map())
  const w = String(data.window_id)
  if (name === 'inventory_content' || name === 'container_close') {
    for (const k of [...slots.keys()]) if (k.startsWith(w + ':')) slots.delete(k)
    if (name === 'inventory_content') {
      (Array.isArray(data.input) ? data.input : []).forEach((it, i) => {
        const id = mapIdOfRaw(it)
        if (id !== undefined) slots.set(`${w}:${i}`, id)
      })
    }
  } else {
    const k = `${w}:${data.slot}`
    const id = mapIdOfRaw(data.item)
    if (id !== undefined) slots.set(k, id)
    else slots.delete(k)
  }
  client.__afkWantedMaps = new Set(slots.values())
}
function readVarint (buf, i) {
  let v = 0
  let mul = 1
  let b
  do {
    b = buf[i++]
    if (b === undefined) return null
    v += (b & 0x7f) * mul
    mul *= 128
  } while ((b & 0x80) && mul < 2 ** 49)
  return { v, i }
}
function packetIdsOf (version, names) {
  try {
    const bpDir = path.dirname(require.resolve('bedrock-protocol'))
    const mcData = require(require.resolve('minecraft-data', { paths: [bpDir] }))('bedrock_' + version)
    const header = mcData.protocol.types.mcpe_packet[1].find((f) => f.name === 'name')
    const ids = new Set()
    for (const [id, name] of Object.entries(header.type[1].mappings)) if (names.includes(name)) ids.add(Number(id))
    return ids
  } catch (_) {
    return new Set()
  }
}

function installPacketFilter (client, { names, counters, quiet = false, onCount } = {}) {
  if (!client || typeof client.readPacket !== 'function') return false
  const version = client.options && client.options.version
  const keep = version ? keepIds(version, names || DEFAULT_KEEP_PACKETS, { quiet }) : null
  if (!keep) return false
  const ownOnly = packetIdsOf(version, OWN_ONLY_PACKETS.filter((n) => (names || []).includes(n)))
  const mapOnly = packetIdsOf(version, MAP_PACKETS.filter((n) => (names || []).includes(n)))
  let ownId = null // eigene Nummer aus start_game (vorher wird alles gelesen)
  if (ownOnly.size && typeof client.on === 'function') {
    client.on('start_game', (d) => {
      const n = d && d.runtime_entity_id !== undefined && d.runtime_entity_id !== null ? Number(d.runtime_entity_id) : NaN
      ownId = Number.isFinite(n) ? n : null
    })
  }
  const readPacket = client.readPacket.bind(client)
  client.readPacket = (packet) => {
    let id = 0
    let shift = 0
    let i = 0
    let b
    do {
      b = packet[i++]
      if (b === undefined) return readPacket(packet) // kaputter Kopf: normal lesen lassen
      id |= (b & 0x7f) << shift
      shift += 7
    } while ((b & 0x80) && shift < 35)
    if (mapOnly.has(id & 0x3ff)) {
      const r = readVarint(packet, i)
      const want = client.__afkWantedMaps
      if (!r || !want || !want.has(zigzag(r.v))) {
        counters.dropped++
        if (onCount) onCount(false)
        return undefined
      }
    }
    if (ownId !== null && ownOnly.has(id & 0x3ff)) {
      const r = readVarint(packet, i)
      if (r && r.v !== ownId) {
        counters.dropped++
        if (onCount) onCount(false)
        return undefined
      }
    }
    if (keep.has(id & 0x3ff)) {
      counters.read++
      if (onCount) onCount(true)
      return readPacket(packet)
    }
    counters.dropped++
    if (onCount) onCount(false)
    return undefined
  }
  return true
}

// Ereignisse, die der Thread an den Haupt-Thread weiterreicht (Inventar, Fenster, Formulare,
// Leben/Hunger - siehe bedrock-inventar.js), werden hier verkleinert bzw. aussortiert:
// - item_registry: nur Name und Nummer (das NBT jedes Items ist gross und wird nicht gebraucht)
// - start_game: nur die eigene Nummer (merkt sie sich in ctx, fuer update_attributes)
// - update_attributes: kommt auch bei jedem Mob, der Schaden nimmt - nur die eigenen Werte
//   Leben und Hunger, alles andere faellt weg (null = nicht weiterreichen)
// - block_entity_data: nur Bloecke mit eigenem Namen (Titel eines Menues), sonst null
// - move_player: nur der eigene Spieler (Position), change_dimension: nur die Dimension
// Mehrfach anwendbar: schon verkleinerte Daten kommen unveraendert wieder heraus.
const KEEP_ATTRIBUTES = new Set(['minecraft:health', 'minecraft:player.hunger'])
function slimEvent (name, data, ctx = {}) {
  if (!data || typeof data !== 'object') return data
  if (name === 'item_registry' && Array.isArray(data.itemstates)) {
    return { itemstates: data.itemstates.map((s) => ({ name: s && s.name, runtime_id: s && s.runtime_id })) }
  }
  if (name === 'start_game') {
    if (data.runtime_entity_id === undefined || data.runtime_entity_id === null) return null
    ctx.ownId = String(data.runtime_entity_id)
    return { runtime_entity_id: ctx.ownId, ...(typeof data.dimension === 'string' ? { dimension: data.dimension } : {}) }
  }
  if (name === 'move_player') {
    if (ctx.ownId === undefined || String(data.runtime_id) !== ctx.ownId || !data.position) return null
    const { x, y, z } = data.position
    return { runtime_id: ctx.ownId, position: { x: Number(x), y: Number(y), z: Number(z) }, yaw: Number(data.yaw), mode: data.mode }
  }
  if (name === 'change_dimension') {
    return { dimension: data.dimension }
  }
  if (name === 'clientbound_map_item_data') {
    if (data.rgba) return data // schon im Thread umgewandelt
    const w = Number(data.width)
    const h = Number(data.height)
    const x = Number(data.x_offset) || 0
    const y = Number(data.y_offset) || 0
    const px = data.pixels
    // nur Markierungen (Spieler-Pfeile u.ä.): das Bild bleibt gleich
    if (!Array.isArray(px) || !(w > 0 && h > 0) || w > 128 || h > 128 || x < 0 || y < 0 || x + w > 128 || y + h > 128 || px.length < w * h) return null
    const rgba = new Uint8Array(w * h * 4)
    for (let k = 0; k < w * h; k++) {
      const c = px[k] >>> 0 // Geyser: ABGR
      rgba[k * 4] = c & 0xff
      rgba[k * 4 + 1] = (c >>> 8) & 0xff
      rgba[k * 4 + 2] = (c >>> 16) & 0xff
      rgba[k * 4 + 3] = (c >>> 24) & 0xff
    }
    return { map_id: Number(data.map_id), x, y, width: w, height: h, rgba }
  }
  if (name === 'update_attributes') {
    if (ctx.ownId === undefined || String(data.runtime_entity_id) !== ctx.ownId) return null
    const attributes = (Array.isArray(data.attributes) ? data.attributes : [])
      .filter((a) => a && KEEP_ATTRIBUTES.has(a.name))
      .map((a) => ({ name: a.name, current: Number(a.current), max: Number(a.max) }))
    return attributes.length ? { runtime_entity_id: ctx.ownId, attributes } : null
  }
  if (name === 'block_entity_data') {
    if (typeof data.name === 'string' && !data.nbt) return data
    const v = data.nbt && data.nbt.value
    const n = v && v.CustomName && v.CustomName.value
    if (typeof n !== 'string' || !n || !data.position) return null
    return { position: { x: data.position.x, y: data.position.y, z: data.position.z }, name: n.slice(0, 400) }
  }
  return data
}

module.exports = { enableFastInflate, keepPacketNames, keepIds, installPacketFilter, slimEvent, noteMapItems, mapIdOfRaw, DEFAULT_KEEP_PACKETS, REQUIRED_PACKETS }
