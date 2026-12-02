// Kurzes CPU-Profil des Haupt-Threads fuer die Selbstdiagnose (server.js).
//
// Wenn der Manager haengt, steht im Log bisher nur "Prozess hing bis zu X ms" - aber nicht,
// WAS die Zeit verbraucht. profileMainThread() nimmt mit dem eingebauten Inspector von Node
// (kein Debug-Port, nichts nach aussen) ein paar Sekunden lang Stichproben auf und fasst sie
// zusammen: welche Bereiche (Bibliotheken bzw. eigene Dateien) und welche Funktionen am meisten
// Rechenzeit brauchen. Gibt es den Inspector nicht (z.B. Node ohne Inspector gebaut), passiert
// einfach nichts.
'use strict'

const path = require('path')

let inspector = null
try { inspector = require('inspector') } catch (_) { inspector = null }

const SPECIAL = {
  '(garbage collector)': 'Speicher aufräumen (GC)',
  '(program)': 'Node/V8 intern',
  '(root)': 'Node/V8 intern',
}

// Aus der Datei einer Funktion den "Bereich" machen: Paketname bei node_modules, "Node intern"
// fuer Node selbst, sonst der Dateiname (server.js, ingame.js ...)
function areaOf (url, functionName) {
  if (!url) return SPECIAL[functionName] || 'Node/V8 intern'
  if (url.startsWith('node:')) return 'Node intern'
  const u = url.replace(/^file:\/\//, '').replace(/\\/g, '/')
  const i = u.lastIndexOf('/node_modules/')
  if (i >= 0) {
    const parts = u.slice(i + '/node_modules/'.length).split('/')
    return parts[0].startsWith('@') && parts[1] ? `${parts[0]}/${parts[1]}` : parts[0]
  }
  return path.posix.basename(u)
}

function shortPlace (url) {
  if (!url) return ''
  if (url.startsWith('node:')) return url
  const u = url.replace(/^file:\/\//, '').replace(/\\/g, '/')
  const i = u.lastIndexOf('/node_modules/')
  if (i >= 0) {
    const parts = u.slice(i + '/node_modules/'.length).split('/')
    const pkgLen = parts[0].startsWith('@') ? 2 : 1
    return `${parts.slice(0, pkgLen).join('/')}/${parts[parts.length - 1]}`
  }
  return path.posix.basename(u)
}

// profile = Ergebnis von Profiler.stop (Chrome-DevTools-Format). Liefert Anteile in Prozent.
function summarizeProfile (profile, { topAreas = 8, topFunctions = 10 } = {}) {
  const nodes = new Map((profile && profile.nodes || []).map((n) => [n.id, n]))
  const parent = new Map()
  for (const n of nodes.values()) for (const c of n.children || []) parent.set(c, n.id)
  // Eingebaute Funktionen (ohne Datei, z.B. zlib, Krypto, Sockets) und Node-Interna dem Aufrufer
  // zuordnen - sonst landete z.B. das Entpacken von Paketen bei "Node intern" statt bei der
  // Bibliothek, die es braucht. Der Funktionsname bleibt der genaue.
  const callerWithFile = (id, onlyOwnCode) => {
    let fallback = null
    for (let p = parent.get(id), guard = 0; p != null && guard < 300; p = parent.get(p), guard++) {
      const cf = (nodes.get(p) || {}).callFrame || {}
      if (!cf.url) continue
      if (!cf.url.startsWith('node:')) return cf
      if (!fallback && !onlyOwnCode) fallback = cf
    }
    return fallback
  }
  // Die Messung selbst (dieses Modul und alles, was es aufruft) zaehlt nicht mit - sonst stuende
  // "cpu-profil.js" mit ein paar Prozent in der Liste, obwohl es ohne Messung gar nicht laeuft
  const isOwn = (cf) => !!cf && !!cf.url && /cpu-profil\.js$/.test(cf.url)
  const ownCache = new Map()
  const fromMeasurement = (id) => {
    if (ownCache.has(id)) return ownCache.get(id)
    const chain = []
    let result = false
    for (let p = id, guard = 0; p != null && guard < 400; p = parent.get(p), guard++) {
      if (ownCache.has(p)) { result = ownCache.get(p); break }
      chain.push(p)
      if (isOwn((nodes.get(p) || {}).callFrame)) { result = true; break }
    }
    for (const c of chain) ownCache.set(c, result)
    return result
  }
  const samples = (profile && profile.samples) || []
  const deltas = (profile && profile.timeDeltas) || []
  const selfUs = new Map()
  let total = 0
  for (let i = 0; i < samples.length; i++) {
    const d = Math.max(0, Number(deltas[i]) || 0)
    if (fromMeasurement(samples[i])) continue
    total += d
    selfUs.set(samples[i], (selfUs.get(samples[i]) || 0) + d)
  }
  let idle = 0
  const areas = new Map()
  const functions = new Map()
  for (const [id, us] of selfUs) {
    const node = nodes.get(id)
    const cf = (node && node.callFrame) || {}
    const name = cf.functionName || '(anonym)'
    if (name === '(idle)') { idle += us; continue }
    const isNative = !cf.url && !SPECIAL[name]
    const isNodeInternal = !!cf.url && cf.url.startsWith('node:')
    const caller = isNative ? callerWithFile(id, false) : null
    const owner = isNative || isNodeInternal ? callerWithFile(id, true) : null
    const area = owner ? areaOf(owner.url, owner.functionName) : areaOf(caller ? caller.url : cf.url, name)
    areas.set(area, (areas.get(area) || 0) + us)
    const key = cf.url
      ? `${name} (${shortPlace(cf.url)}:${(Number(cf.lineNumber) || 0) + 1})`
      : caller ? `${name} (aus ${shortPlace(caller.url)})` : (SPECIAL[name] || name)
    functions.set(key, (functions.get(key) || 0) + us)
  }
  const pct = (us) => (total > 0 ? Math.round((us / total) * 1000) / 10 : 0)
  const top = (map, n, min = 0.5) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, us]) => ({ name, pct: pct(us) })).filter((x) => x.pct >= min)

  // Ablaeufe: Zeit INKLUSIVE allem, was eine Funktion aufruft (z.B. die ganze Physik eines Bots
  // oder das Verarbeiten von Block-Aenderungen). Nur mineflayer (dort sitzt pro Paketart bzw.
  // Aufgabe eine Funktion) und eigene Dateien - die Stream-Rohre dazwischen (readable-stream,
  // Entpacken, Rahmen) wuerden sonst alles mit "100 %" ueberdecken. Rekursion zaehlt nicht doppelt.
  const isFlow = (url) => !!url && !url.startsWith('node:') && (url.includes('/mineflayer/') || !url.includes('/node_modules/'))
  const subtree = new Map()
  const rootId = (profile && profile.nodes && profile.nodes[0] && profile.nodes[0].id)
  const sumOf = (id) => {
    // iterativ (tiefe Stapel), Ergebnis in subtree
    const stack = [[id, false]]
    while (stack.length) {
      const [n, done] = stack.pop()
      const node = nodes.get(n)
      if (!node) continue
      if (done) {
        let s = selfUs.get(n) || 0
        for (const c of node.children || []) s += subtree.get(c) || 0
        subtree.set(n, s)
      } else {
        stack.push([n, true])
        for (const c of node.children || []) stack.push([c, false])
      }
    }
  }
  const inclusive = new Map()
  if (rootId != null) {
    sumOf(rootId)
    const walk = [[rootId, new Set()]]
    while (walk.length) {
      const [n, onPath] = walk.pop()
      const node = nodes.get(n)
      if (!node) continue
      const cf = node.callFrame || {}
      let path = onPath
      if (isFlow(cf.url)) {
        const key = `${cf.functionName || '(anonym)'} (${shortPlace(cf.url)}:${(Number(cf.lineNumber) || 0) + 1})`
        if (!onPath.has(key)) {
          inclusive.set(key, (inclusive.get(key) || 0) + (subtree.get(n) || 0))
          path = new Set(onPath)
          path.add(key)
        }
      }
      for (const c of node.children || []) walk.push([c, path])
    }
  }

  return {
    totalMs: Math.round(total / 1000),
    busyPct: total > 0 ? Math.round(((total - idle) / total) * 100) : 0,
    areas: top(areas, topAreas),
    functions: top(functions, topFunctions),
    flows: top(inclusive, 8, 1),
  }
}

// Nimmt ms Millisekunden lang ein Profil auf. Liefert die Zusammenfassung oder null.
function profileMainThread (ms) {
  if (!inspector || typeof inspector.Session !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    let session
    try {
      session = new inspector.Session()
      session.connect()
    } catch (_) { resolve(null); return }
    const post = (method, params) => new Promise((res, rej) => session.post(method, params || {}, (err, r) => (err ? rej(err) : res(r))))
    const done = (result) => { try { session.disconnect() } catch (_) { /* egal */ } resolve(result) }
    post('Profiler.enable')
      .then(() => post('Profiler.start'))
      .then(() => new Promise((r) => setTimeout(r, ms)))
      .then(() => post('Profiler.stop'))
      .then((r) => done(summarizeProfile(r && r.profile)))
      .catch(() => done(null))
  })
}

// Zwei Log-Zeilen aus der Zusammenfassung
function profileLines (summary, label) {
  if (!summary) return []
  const list = (xs) => xs.map((x) => `${x.name} ${String(x.pct).replace('.', ',')} %`).join(', ') || '-'
  const lines = [
    `[Diagnose] Hauptthread-Profil (${label}): ${summary.busyPct} % beschäftigt - nach Bereich: ${list(summary.areas)}`,
    `[Diagnose] Hauptthread-Profil - teuerste Funktionen: ${list(summary.functions)}`,
  ]
  if (summary.flows && summary.flows.length) lines.push(`[Diagnose] Hauptthread-Profil - Abläufe (mit allem, was sie aufrufen): ${list(summary.flows)}`)
  return lines
}

module.exports = { profileMainThread, summarizeProfile, profileLines, areaOf }
