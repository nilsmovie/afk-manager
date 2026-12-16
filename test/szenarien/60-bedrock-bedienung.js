// Bedrock-Accounts: eigenes Inventar wie bei Java bedienen (Verschieben, Droppen, Hälfte, Zurücklegen,
// In die Hand, Essen) - der Account öffnet sein Inventar dafür kurz wie ein Spieler - und die Position
// im Bewegungs-Widget. Dazu die Paket-Helfer (fremde Bewegungen im Filter verwerfen, inventory_transaction).
const EventEmitter = require('events')
const nbt = require('prismarine-nbt')
const tuning = require('../../bedrock-tuning')
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR42mP8z8DwnwEIGBkYGRgAAA4FAgBpJ1nAAAAAAElFTkSuQmCC', 'base64')

const LUFT = { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0 }
const item = (id, count = 1, stack = 0, tags = null) => ({
  network_id: id, count, metadata: 0, has_stack_id: !!stack, ...(stack ? { stack_id: stack } : {}), block_runtime_id: 0,
  extra: tags ? { has_nbt: true, nbt: { version: 1, nbt: nbt.comp(tags) }, can_place_on: [], can_destroy: [] } : { has_nbt: false, can_place_on: [], can_destroy: [] },
})
const REGISTRY = [['diamond', 304], ['emerald', 512], ['apple', 257], ['bread', 261], ['iron_helmet', 350]]
  .map(([name, id]) => ({ name: `minecraft:${name}`, runtime_id: id }))
const S = (v) => (typeof v === 'bigint' ? String(v) : v)

module.exports = {
  name: 'Bedrock-Inventar bedienen und Position',
  accounts: [{ username: 'java1', everJoined: true }, { username: '.eins', everJoined: true }],
  dateien: {
    'item-icons/de_de.json': JSON.stringify({ 'item.minecraft.diamond': 'Diamant', 'item.minecraft.emerald': 'Smaragd', 'item.minecraft.apple': 'Apfel', 'item.minecraft.bread': 'Brot', 'item.minecraft.iron_helmet': 'Eisenhelm' }),
    'item-icons/item/diamond.png': PNG,
  },
  async run (t) {
    t.chk('Alle online', await t.alleEinloggenBis(async () => (await t.liste()).every((a) => a.status === 'online'), 120000))
    const c = t.bedrock('eins')
    t.chk('Bewegungs-Pakete werden gelesen und weitergereicht', ['move_player', 'change_dimension'].every((n) => c.cfg.keepPackets.includes(n) && c.cfg.forward.includes(n)), c.cfg.forward)

    // ---------- Paket-Helfer ----------
    const { createSerializer, createDeserializer } = require('bedrock-protocol/src/transforms/serializer')
    const ser = createSerializer('1.26.60')
    const mp = (id, y = 65.62) => ser.createPacketBuffer({ name: 'move_player', params: { runtime_id: id, position: { x: 1, y, z: 3 }, pitch: 0, yaw: 0, head_yaw: 0, mode: 'normal', on_ground: true, ridden_runtime_id: 0, tick: 0n } })
    const fc = new EventEmitter()
    fc.options = { version: '1.26.60' }
    const gelesen = []
    fc.readPacket = (b) => gelesen.push(b.length)
    const counters = { read: 0, dropped: 0 }
    tuning.installPacketFilter(fc, { names: tuning.keepPacketNames('move_player'), counters, quiet: true })
    fc.readPacket(mp(300))
    fc.emit('start_game', { runtime_entity_id: 7n })
    fc.readPacket(mp(300)); fc.readPacket(mp(7)); fc.readPacket(mp(135))
    t.chk('Filter: Bewegungen anderer Spieler ungelesen verworfen (vor start_game alles lesen)', gelesen.length === 2 && counters.dropped === 2, { gelesen, counters })
    const tx = (lid, lt) => ({ transaction: { legacy: { legacy_request_id: lid, ...(lt ? { legacy_transactions: lt } : {}) }, transaction_type: 'item_use', actions: [], transaction_data: { action_type: 'click_air', trigger_type: 'player_input', block_position: { x: 0, y: 0, z: 0 }, face: 255, hotbar_slot: 2, hand: 'main_hand', held_item: LUFT, player_pos: { x: 0, y: 0, z: 0 }, click_pos: { x: 0, y: 0, z: 0 }, block_runtime_id: 0, client_prediction: 'success', client_cooldown_state: 'off' } } })
    const roh = ser.createPacketBuffer({ name: 'inventory_transaction', params: tx(0) })
    const fix = tuning.fixTransactionBuffer(roh)
    t.chk('inventory_transaction: ohne das falsche Ja/Nein-Byte (wie das echte Protokoll)', fix.length === roh.length - 1 && fix[1] === 0x00 && fix[2] === 0x02, fix.toString('hex').slice(0, 12))
    const roh2 = ser.createPacketBuffer({ name: 'inventory_transaction', params: tx(-2, [{ container_id: 28, changed_slots: [{ slot_id: 3 }] }]) })
    const fix2 = tuning.fixTransactionBuffer(roh2)
    t.chk('inventory_transaction: mit Liste -> Liste direkt hinter der Nummer', fix2.toString('hex').startsWith('1e03011c010302'), fix2.toString('hex').slice(0, 16))
    const gesendet = []
    const fake = { serializer: ser, queue: (n, p) => gesendet.push(['q', n]), write: (n, p) => gesendet.push(['w', n]), sendBuffer: (b, now) => gesendet.push(['raw', b.length, now]) }
    tuning.fixOutgoingPackets(fake)
    fake.queue('inventory_transaction', tx(0)); fake.queue('text', {}); fake.write('inventory_transaction', tx(0))
    t.chk('Senden: nur inventory_transaction roh und berichtigt, der Rest normal', JSON.stringify(gesendet) === JSON.stringify([['raw', roh.length - 1, false], ['q', 'text'], ['raw', roh.length - 1, true]]), gesendet)

    // ---------- Test-Server antwortet wie Geyser ----------
    const geyser = { oeffnet: true, klicks: 'ok', isst: true }
    const orig = c.queue.bind(c)
    c.queue = (name, params) => {
      orig(name, params)
      if (name === 'interact' && params.action_id === 'open_inventory' && geyser.oeffnet) {
        setImmediate(() => c.emit('container_open', { window_id: 'inventory', window_type: 'inventory', coordinates: { x: 1, y: 65, z: 3 }, runtime_entity_id: -1n }))
      } else if (name === 'item_stack_request' && geyser.klicks) {
        const r = params.requests[0]
        setImmediate(() => c.emit('item_stack_response', { responses: [{ status: geyser.klicks, request_id: r.request_id, containers: [] }] }))
      } else if (name === 'container_close' && params.window_id === 'inventory') {
        setImmediate(() => c.emit('container_close', { window_id: 'inventory', window_type: 'inventory', server: false })) // Echo
      } else if (name === 'inventory_transaction' && geyser.isst) {
        // Java isst fertig und schickt den Platz neu: eins weniger
        const d = params.transaction.transaction_data
        const n = d.held_item.count - 1
        const neuItem = n > 0 ? item(d.held_item.network_id, n, 102) : LUFT
        setTimeout(() => c.emit('inventory_slot', { window_id: 'inventory', slot: d.hotbar_slot, item: neuItem }), 200)
      }
    }
    const nach = (n) => c.pakete.filter((p) => p[0] === n).map((p) => p[1])
    const ab = () => c.pakete.length
    const seit = (i) => c.pakete.slice(i).map((p) => p[0]).filter((n) => n !== 'text')

    c.emit('start_game', { runtime_entity_id: 7n, dimension: 'overworld' })
    c.emit('item_registry', { itemstates: REGISTRY })
    const hotbar = [item(304, 3, 101), item(261, 5, 102), LUFT, LUFT, LUFT, LUFT, LUFT, LUFT, LUFT]
    const inv = [...hotbar, ...new Array(27).fill(LUFT)]
    inv[9] = item(257, 10, 103)
    inv[10] = item(512, 1, 104)
    c.emit('inventory_content', { window_id: 'inventory', input: inv, container: { container_id: 'hotbar_and_inventory' }, storage_item: LUFT })
    c.emit('inventory_content', { window_id: 'armor', input: [LUFT, LUFT, LUFT, LUFT], container: { container_id: 'armor' }, storage_item: LUFT })
    c.emit('update_attributes', { runtime_entity_id: 7n, attributes: [{ name: 'minecraft:health', current: 20, max: 20 }, { name: 'minecraft:player.hunger', current: 14, max: 20 }], tick: 0n })
    const daten = async () => (await t.api('GET', '/api/inventory/.eins')).data

    // ---------- Position ----------
    let d = await daten()
    t.chk('Position: vor der ersten Bewegung noch keine, Dimension schon da', d.position === null && d.dimension && d.dimension.type === 'overworld', { p: d.position, dim: d.dimension })
    c.emit('move_player', { runtime_id: 99, position: { x: 5, y: 70, z: 5 }, yaw: 0, mode: 'normal' })
    c.emit('move_player', { runtime_id: 7, position: { x: 100.5, y: 65.62, z: -20.25 }, yaw: 90, mode: 'teleport' })
    d = await daten()
    t.chk('Position: eigener Spieler, Füße statt Augen (y − 1,62), fremde Spieler zählen nicht', d.position && d.position.x === 100.5 && d.position.y === 64 && d.position.z === -20.2 && Math.abs(d.position.yaw - Math.PI / 2) < 0.01, d.position)
    c.emit('change_dimension', { dimension: 1, position: { x: 0, y: 32767, z: 0 }, respawn: true })
    c.emit('move_player', { runtime_id: 7, position: { x: 0, y: 32767, z: 0 }, yaw: 0, mode: 'respawn' })
    d = await daten()
    t.chk('Dimensionswechsel: Nether, Platzhalter-Position (y 32767) wird nicht gezeigt', d.dimension.type === 'the_nether' && d.position === null, { p: d.position, dim: d.dimension })
    c.emit('move_player', { runtime_id: 7, position: { x: 12.5, y: 71.62, z: 8.5 }, yaw: 180, mode: 'respawn' })
    d = await daten()
    t.chk('Dimensionswechsel: neue Position', d.position && d.position.y === 70 && d.position.x === 12.5, d.position)

    // ---------- In die Hand ----------
    let r = await t.api('POST', '/api/inventory/.eins/hold', { slot: 37 })
    const eq = nach('mob_equipment')
    t.chk('In die Hand: mob_equipment mit eigener Nummer und Platz', r.status === 200 && eq.length === 1 && S(eq[0].runtime_entity_id) === '7' && eq[0].slot === 1 && eq[0].selected_slot === 1 && eq[0].window_id === 'inventory' && eq[0].item.network_id === 261 && !eq[0].item.extra.has_nbt, eq)
    t.chk('In die Hand: Schnellleiste 2 gehalten', (await daten()).quickBar === 1)

    // ---------- Droppen ----------
    let i0 = ab()
    r = await t.api('POST', '/api/inventory/.eins/drop', { slot: 36, all: false })
    t.chk('Droppen: öffnen, fallen lassen, schließen', r.status === 200 && JSON.stringify(seit(i0)) === JSON.stringify(['interact', 'item_stack_request', 'container_close']), { r: r.data, p: seit(i0) })
    const oeffnen = nach('interact').pop()
    t.chk('Öffnen wie das Spiel (open_inventory, eigene Nummer)', oeffnen && oeffnen.action_id === 'open_inventory' && S(oeffnen.target_entity_id) === '7' && oeffnen.has_position === false, oeffnen)
    let q = nach('item_stack_request').pop().requests[0]
    t.chk('Droppen: 1 aus der Schnellleiste 1 mit Stapel-Nummer', q.actions.length === 1 && q.actions[0].type_id === 'drop' && q.actions[0].count === 1 && q.actions[0].source.slot_type.container_id === 'hotbar' && q.actions[0].source.slot === 0 && q.actions[0].source.stack_id === 101 && q.actions[0].randomly === false, q)
    const zu = nach('container_close').pop()
    t.chk('Schließen wie das Spiel (inventory)', zu.window_id === 'inventory' && zu.window_type === 'inventory' && zu.server === false, zu)
    d = await daten()
    t.chk('Droppen: 2 Diamanten übrig', d.slots[36] && d.slots[36].count === 2, d.slots[36])
    r = await t.api('POST', '/api/inventory/.eins/drop', { slot: 9, all: true })
    q = nach('item_stack_request').pop().requests[0]
    d = await daten()
    t.chk('Alle droppen: 10 Äpfel aus Inventar-Platz 9', r.status === 200 && q.actions[0].count === 10 && q.actions[0].source.slot_type.container_id === 'inventory' && q.actions[0].source.slot === 9 && d.slots[9] === null, q)

    // ---------- Verschieben ----------
    i0 = ab()
    r = await t.api('POST', '/api/inventory/.eins/move', { from: 10, to: 11 })
    let reqs = nach('item_stack_request').slice(-2).map((x) => x.requests[0].actions[0])
    d = await daten()
    t.chk('Verschieben auf leeren Platz: nehmen und ablegen, dann schließen', r.status === 200 && JSON.stringify(seit(i0)) === JSON.stringify(['interact', 'item_stack_request', 'item_stack_request', 'container_close']) &&
      reqs[0].type_id === 'take' && reqs[0].source.slot === 10 && reqs[0].destination.slot_type.container_id === 'cursor' && reqs[1].type_id === 'place' && reqs[1].destination.slot === 11 && d.slots[11] && d.slots[11].label === 'Smaragd' && d.slots[10] === null, { p: seit(i0), reqs })
    r = await t.api('POST', '/api/inventory/.eins/move', { from: 36, to: 11 })
    reqs = nach('item_stack_request').slice(-3).map((x) => x.requests[0].actions[0])
    d = await daten()
    t.chk('Verschieben auf anderes Item: tauschen, das andere zurück auf den alten Platz', r.status === 200 && reqs.map((a) => a.type_id).join() === 'take,swap,place' && reqs[2].destination.slot_type.container_id === 'hotbar' && reqs[2].destination.slot === 0 &&
      d.slots[11].label === 'Diamant' && d.slots[11].count === 2 && d.slots[36].label === 'Smaragd', { reqs, s11: d.slots[11], s36: d.slots[36] })
    r = await t.api('POST', '/api/inventory/.eins/move', { from: 2, to: 11 })
    t.chk('Crafting-Plätze gibt es bei Bedrock nicht', r.status === 400, r)

    // ---------- Hälfte nehmen, ablegen, Zurücklegen ----------
    i0 = ab()
    r = await t.api('POST', '/api/inventory/.eins/click', { slot: 37, button: 1 })
    d = await daten()
    q = nach('item_stack_request').pop().requests[0]
    t.chk('Rechtsklick: größere Hälfte (3 von 5) an die Maus, Inventar bleibt offen', r.status === 200 && q.actions[0].type_id === 'take' && q.actions[0].count === 3 && d.cursor && d.cursor.count === 3 && d.slots[37].count === 2 && !seit(i0).includes('container_close'), { p: seit(i0), cursor: d.cursor })
    r = await t.api('POST', '/api/inventory/.eins/click', { slot: 12, button: 0 })
    d = await daten()
    q = nach('item_stack_request').pop().requests[0]
    t.chk('Linksklick auf leeren Platz: ablegen, ohne erneutes Öffnen, dann zu', r.status === 200 && q.actions[0].type_id === 'place' && q.actions[0].count === 3 && q.actions[0].destination.slot === 12 && !d.cursor && d.slots[12].count === 3 &&
      JSON.stringify(seit(i0)) === JSON.stringify(['interact', 'item_stack_request', 'item_stack_request', 'container_close']), seit(i0))
    i0 = ab()
    await t.api('POST', '/api/inventory/.eins/click', { slot: 12, button: 1 })
    t.chk('Mit Item an der Maus schließt der Account nach einer Weile selbst (sonst blockiert Geyser Menüs)', await t.warteBis(() => seit(i0).includes('container_close'), 30000), seit(i0))
    i0 = ab()
    r = await t.api('POST', '/api/inventory/.eins/cursor-back', {})
    d = await daten()
    q = nach('item_stack_request').pop().requests[0]
    t.chk('Zurücklegen: auf den Platz, von dem es kam', r.status === 200 && q.actions[0].type_id === 'place' && q.actions[0].destination.slot === 12 && !d.cursor && d.slots[12].count === 3 && JSON.stringify(seit(i0)) === JSON.stringify(['interact', 'item_stack_request', 'container_close']), { p: seit(i0), r: r.data })
    r = await t.api('POST', '/api/inventory/.eins/click', { slot: -999, button: 0 })
    t.chk('Wegwerfen ohne Item an der Maus -> Meldung', r.status === 400 && /nichts auf der Maus/.test(r.data.error), r)

    // ---------- Abgelehnt ----------
    geyser.klicks = 'error'
    i0 = ab()
    r = await t.api('POST', '/api/inventory/.eins/drop', { slot: 36, all: false })
    d = await daten()
    t.chk('Abgelehnt: Meldung, alter Stand, Inventar wieder zu', r.status === 400 && /abgelehnt/.test(r.data.error) && d.slots[36] && d.slots[36].count === 1 && seit(i0).includes('container_close'), { r: r.data, s36: d.slots[36], p: seit(i0) })
    geyser.klicks = 'ok'
    geyser.oeffnet = false
    r = await t.api('POST', '/api/inventory/.eins/drop', { slot: 36, all: false })
    t.chk('Server öffnet das Inventar nicht -> Meldung, nichts geklickt', r.status === 400 && /ging nicht auf/.test(r.data.error), r)
    geyser.oeffnet = true

    // ---------- Essen ----------
    r = await t.api('POST', '/api/inventory/.eins/eat', { slot: 36 })
    t.chk('Essen: Smaragd geht nicht', r.status === 400 && /nicht essen/.test(r.data.error), r)
    i0 = ab()
    r = await t.api('POST', '/api/inventory/.eins/eat', { slot: 37 })
    const use = nach('inventory_transaction').pop()
    const td = use && use.transaction.transaction_data
    t.chk('Essen aus der Schnellleiste: benutzen wie Rechtsklick (in die Luft), ohne Inventar zu öffnen', r.status === 200 && r.data.label === 'Brot' && use.transaction.transaction_type === 'item_use' && td.action_type === 'click_air' && td.hotbar_slot === 1 && td.held_item.network_id === 261 &&
      Math.abs(td.player_pos.y - 71.62) < 0.01 && use.transaction.legacy.legacy_request_id === 0 && !seit(i0).includes('interact'), { r: r.data, td })
    d = await daten()
    t.chk('Essen: ein Brot weniger', d.slots[37] && d.slots[37].count === 1, d.slots[37])
    i0 = ab()
    r = await t.api('POST', '/api/inventory/.eins/eat', { slot: 12 })
    reqs = c.pakete.slice(i0).filter((p) => p[0] === 'item_stack_request').map((x) => x[1].requests[0].actions[0])
    d = await daten()
    t.chk('Essen aus dem Inventar: erst in die Hand legen (zum Brot dazu), dann benutzen', r.status === 200 && reqs.map((a) => a.type_id).join() === 'take,place' && reqs[1].destination.slot_type.container_id === 'hotbar' && reqs[1].destination.slot === 1 &&
      JSON.stringify(seit(i0)) === JSON.stringify(['interact', 'item_stack_request', 'item_stack_request', 'container_close', 'inventory_transaction']) && d.slots[37].count === 3 && d.slots[12] === null, { p: seit(i0), s37: d.slots[37] })
    geyser.isst = false
    r = await t.api('POST', '/api/inventory/.eins/eat', { slot: 37 })
    t.chk('Essen ohne Antwort vom Server -> Meldung', r.status === 400 && /nicht bestätigt/.test(r.data.error), r)
    geyser.isst = true
    c.emit('update_attributes', { runtime_entity_id: 7n, attributes: [{ name: 'minecraft:player.hunger', current: 20, max: 20 }], tick: 0n })
    r = await t.api('POST', '/api/inventory/.eins/eat', { slot: 37 })
    t.chk('Satt -> Meldung wie bei Java', r.status === 400 && /satt/.test(r.data.error), r)
    c.emit('update_attributes', { runtime_entity_id: 7n, attributes: [{ name: 'minecraft:player.hunger', current: 12, max: 20 }], tick: 0n })

    // ---------- Fenster offen, Rechte, Protokoll ----------
    c.emit('container_open', { window_id: 5, window_type: 'container', coordinates: { x: 9, y: 9, z: 9 }, runtime_entity_id: -1n })
    r = await t.api('POST', '/api/inventory/.eins/drop', { slot: 36, all: false })
    t.chk('Fenster vom Server offen -> im Fenster klicken', r.status === 400 && /Fenster offen/.test(r.data.error), r)
    c.emit('container_close', { window_id: 5, window_type: 'container', server: true })
    r = await t.api('POST', '/api/inventory/.eins/craft', { item: 1, times: 1 })
    t.chk('Craften bei Bedrock -> klare Meldung', r.status === 400 && /Bedrock/.test(r.data.error), r)
    await t.api('POST', '/api/users', { username: 'paul', password: 'geheim123', role: 'user', allowedAccounts: ['java1'] })
    const vorher = ab()
    const verboten = await Promise.all(['drop', 'move', 'click', 'cursor-back', 'hold', 'eat'].map((a) => t.api('POST', `/api/inventory/.eins/${a}`, { slot: 36, from: 36, to: 11, button: 0 }, 'paul')))
    t.chk('User ohne den Account: alles verboten, nichts gesendet', verboten.every((x) => x.status === 403) && ab() === vorher, verboten.map((x) => x.status))
    const audit = (await t.api('GET', '/api/audit')).data.entries || []
    t.chk('Protokoll: Droppen und Klicks wie bei Java', audit.some((e) => e.action === 'Item gedroppt' && e.target === '.eins' && /10× Apfel/.test(e.detail || '')) && audit.some((e) => e.action === 'Klick im Inventar' && e.target === '.eins' && /Rechtsklick auf 5× Brot/.test(e.detail || '')), audit.slice(0, 10).map((e) => `${e.action}: ${e.detail}`))
    t.chk('Java-Account unverändert bedienbar', (await t.api('POST', '/api/inventory/java1/hold', { slot: 37 })).status === 200)

    // ---------- Im Browser ----------
    let chromium
    try { ({ chromium } = require('playwright')) } catch (_) { console.log('  --    Browser-Test übersprungen (Playwright nicht installiert)'); return }
    const browser = await chromium.launch()
    const shot = process.env.TEST_SCREENSHOTS
    const zr = Math.max(1, Number(process.env.TEST_ZEITRAFFER || 40))
    const base = `http://127.0.0.1:${process.env.PORT}`
    for (const [breite, touch] of [[1280, false], [390, true]]) {
      const ww = `(${breite}px)`
      const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nils', password: 'testpw' }) })
      const [k, v] = (res.headers.get('set-cookie') || '').split(';')[0].split('=')
      const ctxB = await browser.newContext({ viewport: { width: breite, height: 1400 }, deviceScaleFactor: 1, hasTouch: touch, isMobile: touch })
      await ctxB.addCookies([{ name: k, value: v, domain: '127.0.0.1', path: '/' }])
      const p = await ctxB.newPage()
      const fehler = []
      p.on('pageerror', (err) => fehler.push(err.message))
      p.on('dialog', (dlg) => dlg.accept())
      await p.route(/fonts\.(googleapis|gstatic)\.com/, (rt) => rt.abort())
      await p.goto(`${base}/`)
      const neu = () => p.evaluate(() => loadInventory(true))
      const tippe = async (sel) => { await p.waitForTimeout(250); return touch ? p.tap(sel, { force: true }) : p.click(sel, { force: true }) }
      await p.waitForFunction(() => Array.from(document.querySelectorAll('#controlAccountSelect option')).some((o) => o.value === '.eins'), null, { timeout: 10000 * zr })
      await p.selectOption('#controlAccountSelect', '.eins')
      await neu()
      const pos = await p.waitForFunction(() => !document.getElementById('posBox').hidden && /Nether/.test(document.getElementById('posBox').textContent), null, { timeout: 8000 * zr }).then(() => true, () => false)
      t.chk(`Browser ${ww}: Bewegung mit Bedrock: Position (Nether, X 12 · Y 70 · Z 8)`, pos && /X 12 · Y 70 · Z 8/.test(await p.textContent('#posBox')), await p.textContent('#posBox'))
      t.chk(`Browser ${ww}: keine Steuerknöpfe, Hinweis statt dessen`, await p.evaluate(() => getComputedStyle(document.querySelector('#controlCard .control-grid')).display === 'none' && getComputedStyle(document.querySelector('#controlCard .control-row')).display === 'none' && !document.getElementById('ctrlBedrockNote').hidden))
      t.chk(`Browser ${ww}: Inventar und Chat folgen`, (await p.$eval('#invAccountSelect', (el) => el.value)) === '.eins' && (await p.$eval('#chatAccountSelect', (el) => el.value)) === '.eins')
      if (shot) { await p.$eval('#controlCard', (el) => el.scrollIntoView()); await p.screenshot({ path: `${shot}/bedrock-bewegung-${breite}.png`, fullPage: false }) }
      await p.waitForFunction(() => !!document.querySelector('#invBody .slot[data-slot="37"] .count, #invBody .slot[data-slot="37"]'), null, { timeout: 8000 * zr })
      // Brot antippen: Essen, Hälfte, Droppen
      await tippe('#invBody .slot[data-slot="37"]')
      await p.waitForFunction(() => /Brot/.test(document.getElementById('invDetail').textContent), null, { timeout: 5000 * zr }).catch(() => {})
      const knoepfe = await p.$$eval('#invDetail button', (els) => els.map((e) => e.textContent.trim()))
      t.chk(`Browser ${ww}: Knöpfe wie bei Java (Essen, Hälfte, Droppen)`, ['Essen', 'Hälfte nehmen', '1 droppen', 'Abwählen'].every((x) => knoepfe.includes(x)) && knoepfe.some((x) => /^Alle \d+ droppen$/.test(x)), knoepfe)
      i0 = ab()
      await p.click('#invDetail button:has-text("1 droppen")')
      t.chk(`Browser ${ww}: "1 droppen" schickt das Droppen`, await t.warteBis(() => seit(i0).includes('container_close') && seit(i0).includes('item_stack_request'), 8000) && nach('item_stack_request').pop().requests[0].actions[0].type_id === 'drop', seit(i0))
      await neu()
      // Verschieben: Diamanten (Platz 11) auf leeren Platz 20 - antippen, dann das Ziel
      i0 = ab()
      await tippe('#invBody .slot[data-slot="11"]')
      await tippe('#invBody .slot[data-slot="20"]')
      t.chk(`Browser ${ww}: Verschieben schickt nehmen + ablegen`, await t.warteBis(() => seit(i0).includes('container_close'), 8000) && nach('item_stack_request').slice(-2).map((x) => x.requests[0].actions[0].type_id).join() === 'take,place', seit(i0))
      await neu()
      t.chk(`Browser ${ww}: Diamanten auf dem neuen Platz`, await p.waitForFunction(() => !!document.querySelector('#invBody .slot[data-slot="20"] img, #invBody .slot[data-slot="20"] .sym'), null, { timeout: 8000 * zr }).then(() => true, () => false))
      // zurück für das nächste Gerät
      await t.api('POST', '/api/inventory/.eins/move', { from: 20, to: 11 })
      t.chk(`Browser ${ww}: kein seitliches Scrollen`, (await p.evaluate(() => document.documentElement.scrollWidth)) <= breite)
      if (shot) { await p.$eval('#invCard', (el) => el.scrollIntoView()); await p.screenshot({ path: `${shot}/bedrock-bedienung-${breite}.png`, fullPage: false }) }
      t.chk(`Browser ${ww}: keine Fehler auf der Seite`, fehler.length === 0, fehler)
      await ctxB.close()
    }
    await browser.close()
  },
}
