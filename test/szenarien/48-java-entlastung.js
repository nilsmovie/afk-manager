// Java-Entlastung (java-entlastung.js) mit nachgebautem mineflayer-Bot:
//  - Physik-Pause: pausiert nach ein paar Sekunden Stillstand am Boden; wacht auf bei Teleport,
//    Rückstoß, Explosion (VOR mineflayers eigenem Handler), Block am Bot, Steuerung, Fahrzeug,
//    Respawn und zur Sicherheit regelmäßig; nicht im Wasser oder bei gedrückter Taste
//  - Block-Änderungen: weit weg nur im Chunk eintragen (auch bei negativen Koordinaten), am Bot
//    oder wenn jemand auf die Stelle wartet über den vollen Weg von mineflayer; Mehrfach-Pakete
//    werden wie bei mineflayer ausgewertet; mineflayers eigene Handler sind ersetzt
// (Gegen einen echten Minecraft-Server mit echtem mineflayer wurde das zusätzlich von Hand geprüft.)
const { EventEmitter } = require('events')
const path = require('path')
const { Vec3 } = require('vec3')
const { attachIdlePhysics, attachLeanBlockUpdates } = require(path.join(__dirname, '..', '..', 'java-entlastung.js'))

function fakeBot () {
  const bot = new EventEmitter()
  bot.physicsEnabled = true
  bot.entity = { id: 7, position: new Vec3(10.5, 64, -20.5), velocity: new Vec3(0, -0.0784, 0), onGround: true, isInWater: false }
  bot.vehicle = null
  bot.controls = {}
  bot.setControlState = (c, v) => { bot.controls[c] = v }
  bot.getControlState = (c) => !!bot.controls[c]
  bot._client = new EventEmitter()
  bot.ticks = 0
  // wie mineflayer: physicsTick nur bei laufender Physik, 20-mal pro Sekunde
  bot.timer = setInterval(() => { if (bot.physicsEnabled) { bot.ticks++; bot.emit('physicsTick') } }, 50)
  return bot
}

module.exports = {
  name: 'Java-Entlastung: Physik-Pause und schlanke Block-Änderungen',
  accounts: [],
  async run (t) {
    // ---------- Physik-Pause ----------
    const bot = fakeBot()
    const state = attachIdlePhysics(bot, { restMs: 3000, checkEveryMs: 30000 })
    t.chk('Physik-Pause eingerichtet', !!state && bot.__physikPause === state)
    t.chk('Kein zweites Mal', attachIdlePhysics(bot) === null)
    await t.warte(1500)
    t.chk('Nach 1,5 s noch nicht pausiert', bot.physicsEnabled === true)
    await t.warte(2500)
    t.chk('Nach 4 s still am Boden: pausiert', bot.physicsEnabled === false && state.paused)
    const tickStand = bot.ticks
    await t.warte(5000)
    t.chk('Pausiert: keine Physik-Schritte mehr', bot.ticks === tickStand)

    const weckt = async (name, tat, grund) => {
      await t.warteBis(() => state.paused, 10000)
      tat()
      t.chk(`${name}: weckt auf`, bot.physicsEnabled === true && !state.paused && grund.test(state.reason), state.reason)
      await t.warte(4000)
    }
    await weckt('Teleport', () => bot.emit('forcedMove'), /versetzt/)
    await weckt('Respawn', () => bot.emit('respawn'), /Respawn/)
    await weckt('Rückstoß', () => bot._client.emit('entity_velocity', { entityId: 7 }), /Rueckstoss/)
    await t.warteBis(() => state.paused, 10000)
    bot._client.emit('entity_velocity', { entityId: 99 })
    t.chk('Rückstoß für ein anderes Wesen: bleibt pausiert', state.paused)
    await weckt('Block unter dem Bot', () => bot.emit('blockUpdate', null, { position: new Vec3(10, 63, -21) }), /Block am Bot/)
    await t.warteBis(() => state.paused, 10000)
    bot.emit('blockUpdate', null, { position: new Vec3(20, 63, -21) })
    t.chk('Block weiter weg: bleibt pausiert', state.paused)
    await weckt('Eigener Chunk neu geladen', () => bot.emit('chunkColumnLoad', new Vec3(0, 0, -32)), /Chunk/)
    await t.warteBis(() => state.paused, 10000)
    bot.emit('chunkColumnLoad', new Vec3(64, 0, 64))
    t.chk('Anderer Chunk geladen: bleibt pausiert', state.paused)

    // Explosion: muss VOR dem (schon vorher angemeldeten) Handler von mineflayer aufwecken
    const bot2 = fakeBot()
    let physikBeiMineflayer = null
    bot2._client.on('explosion', () => { physikBeiMineflayer = bot2.physicsEnabled })
    const state2 = attachIdlePhysics(bot2, { restMs: 3000, checkEveryMs: 30000 })
    await t.warteBis(() => state2.paused, 10000)
    bot2._client.emit('explosion', {})
    t.chk('Explosion: weckt auf, bevor mineflayer den Rückstoß rechnet', physikBeiMineflayer === true, physikBeiMineflayer)

    // Steuerung: weckt auf und bleibt wach, solange die Taste gedrückt ist
    await t.warteBis(() => state.paused, 10000)
    bot.setControlState('forward', true)
    t.chk('Steuerung: weckt auf', bot.physicsEnabled === true && /Steuerung/.test(state.reason))
    t.chk('...und gibt den Befehl weiter', bot.controls.forward === true)
    await t.warte(6000)
    t.chk('Taste gedrückt: bleibt wach', bot.physicsEnabled === true)
    bot.setControlState('forward', false)
    await t.warte(4000)
    t.chk('Taste los: wieder pausiert', state.paused)

    // Im Wasser / in der Luft / im Fahrzeug: keine Pause
    bot.emit('forcedMove')
    bot.entity.isInWater = true
    await t.warte(6000)
    t.chk('Im Wasser: keine Pause', bot.physicsEnabled === true)
    bot.entity.isInWater = false
    bot.entity.onGround = false
    await t.warte(6000)
    t.chk('In der Luft: keine Pause', bot.physicsEnabled === true)
    bot.entity.onGround = true
    bot.vehicle = { id: 3 }
    await t.warte(6000)
    t.chk('Im Fahrzeug: keine Pause', bot.physicsEnabled === true)
    bot.vehicle = null
    bot.entity.velocity = new Vec3(0.2, 0, 0)
    await t.warte(6000)
    t.chk('Rutscht noch: keine Pause', bot.physicsEnabled === true)
    bot.entity.velocity = new Vec3(0, -0.0784, 0)
    await t.warte(4000)
    t.chk('Wieder still: pausiert', state.paused)

    // Sicherheitsnetz
    const wachVorher = state.wakes
    await t.warte(31 * 1000)
    t.chk('Sicherheitsnetz: nach 30 s kurz aufgewacht', state.wakes > wachVorher && /Kontrolle/.test(state.reason), state)
    await t.warte(4000)
    t.chk('...und danach wieder pausiert', state.paused)
    bot.emit('end')
    t.chk('Ende: Pause aufgehoben', !state.paused)
    clearInterval(bot.timer)
    clearInterval(bot2.timer)
    bot2.emit('end')

    // ---------- Schlanke Block-Änderungen ----------
    const b = fakeBot()
    clearInterval(b.timer)
    b.entity.position = new Vec3(-3.5, 70, 5.5)
    const gesetzt = []
    const voll = []
    b.world = new EventEmitter()
    b.world.getColumnAt = (p) => (p.y < 0 ? null : { setBlockStateId: (pin, id) => gesetzt.push([pin.x, pin.y, pin.z, id]) })
    b._updateBlockState = (p, id) => voll.push([p.x, p.y, p.z, id])
    b.supportFeature = (n) => n === 'usesMultiblockSingleLong' || n === 'usesMultiblock3DChunkCoords'
    let alterHandler = 0
    b._client.on('block_change', () => { alterHandler++ })
    b._client.on('multi_block_change', () => { alterHandler++ })
    const zaehler = { n: 0 }
    const st = attachLeanBlockUpdates(b, { counter: zaehler })
    t.chk('Schlanke Block-Änderungen eingerichtet', !!st && b.__schlankeBloecke === st)
    // weit weg, negative Koordinaten
    b._client.emit('block_change', { location: { x: -17, y: 64, z: 33 }, type: 5 })
    t.chk('Weit weg: nur im Chunk eingetragen (Chunk-Koordinaten)', JSON.stringify(gesetzt) === JSON.stringify([[15, 64, 1, 5]]) && voll.length === 0, { gesetzt, voll })
    t.chk('mineflayers alter Handler läuft nicht mehr', alterHandler === 0)
    // direkt am Bot
    b._client.emit('block_change', { location: { x: -4, y: 69, z: 5 }, type: 0 })
    t.chk('Direkt am Bot: voller Weg (mit Ereignis)', voll.length === 1 && voll[0].join() === '-4,69,5,0', voll)
    // jemand wartet auf die Stelle (z.B. Abbauen)
    b.on('blockUpdate:(100, 64, 100)', () => {})
    b._client.emit('block_change', { location: { x: 100, y: 64, z: 100 }, type: 1 })
    t.chk('Jemand wartet auf die Stelle: voller Weg', voll.length === 2)
    // Chunk nicht geladen: nichts
    b._client.emit('block_change', { location: { x: 300, y: -5, z: 300 }, type: 1 })
    t.chk('Chunk nicht geladen: nichts', voll.length === 2 && gesetzt.length === 1)
    // Mehrfach-Paket (wie ab 1.16.2: eine Zahl pro Block)
    const rec = (id, x, y, z) => id * 4096 + (x << 8) + (z << 4) + y
    b._client.emit('multi_block_change', { chunkCoordinates: { x: 2, y: 4, z: -1 }, records: [rec(9, 1, 2, 3), rec(10, 15, 15, 0)] })
    t.chk('Mehrfach-Paket: richtig ausgewertet', JSON.stringify(gesetzt.slice(1)) === JSON.stringify([[1, 66, 3, 9], [15, 79, 0, 10]]), gesetzt)
    t.chk('Zähler für die Diagnose (ohne ungeladene Chunks)', zaehler.n === 5 && st.schnell === 3 && st.voll === 2, { n: zaehler.n, st })
    t.chk('Kein zweites Mal', attachLeanBlockUpdates(b) === null)
  },
}
