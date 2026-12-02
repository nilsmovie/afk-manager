// Entlastung des Haupt-Threads bei Java-Bots (mineflayer). Alle Java-Accounts laufen in EINEM
// Thread; bei vielen Accounts lief der dauerhaft bei 95 %. Zwei Stellen kosteten unnoetig Zeit:
//
// 1) Block-Aenderungen (attachLeanBlockUpdates)
//    Fuer JEDE Block-Aenderung in der Naehe eines Bots (Farmen: Pflanzen, Wasser, Kolben ...)
//    baut mineflayer vier Block-Objekte (alter und neuer Block, zweimal) und schaut nach Schildern
//    und Bildern - nur um danach ein Ereignis zu verschicken, das bei uns niemand braucht. An einer
//    Farm sind das tausende pro Sekunde und Account. Hier wird der Block nur noch im Chunk
//    eingetragen (dieselben Daten wie vorher). Das volle Verfahren mit Ereignis laeuft weiter fuer
//    Bloecke direkt am Bot und fuer Stellen, auf die jemand wartet (z.B. Abbauen, Platzieren).
//
// 2) Physik im Stillstand (attachIdlePhysics)
//    mineflayer rechnet 20-mal pro Sekunde die Physik (Fallen, Rutschen, Wasser) und fragt dafuer
//    jedes Mal Dutzende Bloecke ab - auch bei einem Bot, der seit Stunden auf derselben Stelle
//    steht. Steht er ein paar Sekunden still auf dem Boden (keine Taste gedrueckt, nicht im
//    Wasser, in Lava, Spinnweben oder in einem Fahrzeug), wird seine Physik pausiert. Die
//    Positionspakete schickt mineflayer trotzdem weiter wie bisher - fuer den Server sieht das
//    genauso aus wie ein still stehender Spieler. Sobald sich etwas aendern koennte, laeuft die
//    Physik sofort wieder: Teleport/Respawn, Rueckstoss, Block direkt am Bot geaendert, Steuerung
//    (Bewegungs-Widget, Springen, Schleichen), Fahrzeug - und zur Sicherheit alle 30 Sekunden.
'use strict'

const { Vec3 } = require('vec3')

const CONTROLS = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']

// Liegt der Block direkt am Bot (Fuesse, Kopf, darunter, daneben)?
function nearBot (bot, p) {
  const e = bot.entity
  if (!p || !e || !e.position) return false
  const x = Math.floor(e.position.x)
  const y = Math.floor(e.position.y)
  const z = Math.floor(e.position.z)
  return Math.abs(p.x - x) <= 1 && Math.abs(p.z - z) <= 1 && p.y >= y - 1 && p.y <= y + 2
}

// ---------------------------------------------------------------------------------------------
// 1) Block-Aenderungen schlank verarbeiten
// ---------------------------------------------------------------------------------------------
// counter (optional): { n } - zaehlt alle Block-Aenderungen mit (fuer die Diagnose-Zeile)
function attachLeanBlockUpdates (bot, { counter = null } = {}) {
  const client = bot && bot._client
  if (!client || bot.__schlankeBloecke || typeof bot._updateBlockState !== 'function' || typeof bot.supportFeature !== 'function') return null
  if (!client.listenerCount('block_change') || !client.listenerCount('multi_block_change')) return null
  const stats = { schnell: 0, voll: 0 }
  bot.__schlankeBloecke = stats
  const full = bot._updateBlockState

  // Braucht jemand fuer diese Stelle das Ereignis? (Bot selbst daneben, oder jemand wartet darauf)
  const needsEvent = (pt) => {
    if (nearBot(bot, pt)) return true
    const name = `blockUpdate:${pt}`
    return bot.listenerCount(name) > 0 || (bot.world && typeof bot.world.listenerCount === 'function' && bot.world.listenerCount(name) > 0)
  }

  function set (pt, stateId) {
    const world = bot.world
    const column = world && typeof world.getColumnAt === 'function' ? world.getColumnAt(pt) : null
    if (!column) return // Chunk nicht geladen - mineflayer macht dann auch nichts
    if (counter) counter.n++
    if (needsEvent(pt)) { stats.voll++; full(pt, stateId); return }
    column.setBlockStateId(new Vec3(pt.x & 15, pt.y, pt.z & 15), stateId)
    stats.schnell++
  }

  // Die Handler von mineflayer fuer diese beiden Pakete ersetzen (gleiche Auswertung wie dort)
  for (const ev of ['block_change', 'multi_block_change']) {
    for (const l of client.listeners(ev)) client.removeListener(ev, l)
  }
  client.on('block_change', (packet) => {
    set(new Vec3(packet.location.x, packet.location.y, packet.location.z), packet.type)
  })
  const singleLong = bot.supportFeature('usesMultiblockSingleLong')
  const coords3d = bot.supportFeature('usesMultiblock3DChunkCoords')
  client.on('multi_block_change', (packet) => {
    const base = coords3d
      ? new Vec3(packet.chunkCoordinates.x, packet.chunkCoordinates.y, packet.chunkCoordinates.z).scale(16)
      : new Vec3(packet.chunkX, 0, packet.chunkZ).scale(16)
    for (let i = 0; i < packet.records.length; ++i) {
      const record = packet.records[i]
      let x, y, z
      if (singleLong) {
        z = (record >> 4) & 0x0f
        x = (record >> 8) & 0x0f
        y = record & 0x0f
      } else {
        z = record.horizontalPos & 0x0f
        x = (record.horizontalPos >> 4) & 0x0f
        y = record.y
      }
      set(base.offset(x, y, z), singleLong ? record >> 12 : record.blockId)
    }
  })
  return stats
}

// ---------------------------------------------------------------------------------------------
// 2) Physik im Stillstand pausieren
// ---------------------------------------------------------------------------------------------
function attachIdlePhysics (bot, opts = {}) {
  const restMs = opts.restMs ?? 3000 // so lange still, bevor pausiert wird
  const checkEveryMs = opts.checkEveryMs ?? 30000 // Sicherheits-Aufwecken
  if (!bot || bot.__physikPause || typeof bot.physicsEnabled !== 'boolean' || typeof bot.setControlState !== 'function') return null
  const state = { paused: false, restSince: 0, pauses: 0, wakes: 0, reason: '' }
  bot.__physikPause = state

  const anyControl = () => CONTROLS.some((c) => {
    try { return typeof bot.getControlState === 'function' ? !!bot.getControlState(c) : !!(bot.controlState && bot.controlState[c]) } catch (_) { return false }
  })

  function wake (reason) {
    state.restSince = 0
    if (!state.paused) return
    state.paused = false
    state.wakes++
    state.reason = reason
    bot.physicsEnabled = true
  }

  function atRest () {
    const e = bot.entity
    if (!e || !e.position || !e.velocity) return false
    if (!e.onGround || e.isInWater || e.isInLava || e.isInWeb || e.elytraFlying) return false
    if (bot.vehicle) return false
    if (Math.abs(e.velocity.x) > 0.003 || Math.abs(e.velocity.z) > 0.003) return false
    if (anyControl()) return false
    return true
  }

  // Nach jedem Physik-Schritt (laeuft nur, solange die Physik an ist): lange genug still? -> Pause
  bot.on('physicsTick', () => {
    if (state.paused) return
    if (!atRest()) { state.restSince = 0; return }
    const now = Date.now()
    if (!state.restSince) { state.restSince = now; return }
    if (now - state.restSince >= restMs) {
      state.paused = true
      state.pauses++
      bot.physicsEnabled = false
    }
  })

  // Steuerung: jede gedrueckte Taste weckt die Physik
  const origSet = bot.setControlState
  bot.setControlState = function (control, on) {
    if (on) wake('Steuerung')
    return origSet.call(this, control, on)
  }

  bot.on('forcedMove', () => wake('vom Server versetzt'))
  bot.on('respawn', () => wake('Respawn'))
  bot.on('spawn', () => wake('Spawn'))
  bot.on('mount', () => wake('Fahrzeug'))
  bot.on('dismount', () => wake('Fahrzeug'))

  // Bloecke direkt am Bot (z.B. der Block unter ihm wird abgebaut, Wasser fliesst heran)
  bot.on('blockUpdate', (oldBlock, newBlock) => {
    if (!state.paused) return
    const b = newBlock || oldBlock
    if (b && nearBot(bot, b.position)) wake('Block am Bot geaendert')
  })
  // Der eigene Chunk wurde neu geschickt (z.B. nach einem Weltwechsel)
  bot.on('chunkColumnLoad', (p) => {
    const e = bot.entity
    if (!state.paused || !p || !e || !e.position) return
    if (Math.floor(e.position.x / 16) * 16 === p.x && Math.floor(e.position.z / 16) * 16 === p.z) wake('Chunk neu geladen')
  })

  // Rueckstoss: Geschwindigkeit fuer den Bot selbst. Explosionen (und Wind) muessen VOR dem
  // Handler von mineflayer aufwecken - der rechnet den Rueckstoss nur bei laufender Physik ein.
  const client = bot._client
  if (client && typeof client.on === 'function') {
    client.on('entity_velocity', (packet) => {
      if (state.paused && packet && bot.entity && packet.entityId === bot.entity.id) wake('Rueckstoss')
    })
    const early = typeof client.prependListener === 'function' ? client.prependListener.bind(client) : client.on.bind(client)
    early('explosion', () => wake('Explosion'))
  }

  // Sicherheitsnetz: regelmaessig kurz aufwachen und schauen, ob er noch steht
  const timer = setInterval(() => wake('Kontrolle'), checkEveryMs)
  if (timer.unref) timer.unref()
  bot.once('end', () => { clearInterval(timer); state.paused = false })

  return state
}

module.exports = { attachIdlePhysics, attachLeanBlockUpdates, nearBot }
