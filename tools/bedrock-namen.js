// Erzeugt bedrock-namen.js: Bedrock-Itemname (+ Datenwert) -> Java-Itemname, nur wo sie sich
// unterscheiden (Betten, Banner, Holzarten ...). Damit zeigt das Dashboard bei Bedrock-Accounts
// dieselben Bilder und deutschen Namen wie bei Java.
//
// Quelle: items.json aus https://github.com/GeyserMC/mappings (MIT-Lizenz, Copyright GeyserMC).
// Aufruf:  node tools/bedrock-namen.js /pfad/zu/mappings/items.json
'use strict'
const fs = require('fs')
const path = require('path')

const src = process.argv[2]
if (!src) {
  console.error('Aufruf: node tools/bedrock-namen.js /pfad/zu/items.json (aus GeyserMC/mappings)')
  process.exit(1)
}
const mappings = JSON.parse(fs.readFileSync(src, 'utf8'))
const strip = (s) => String(s).replace(/^minecraft:/, '')
const found = {}
const entries = Object.entries(mappings).sort(([a], [b]) => a.localeCompare(b))
for (const [javaId, m] of entries) {
  if (!m || typeof m.bedrock_identifier !== 'string') continue
  const java = strip(javaId)
  const bedrock = strip(m.bedrock_identifier)
  const data = Number(m.bedrock_data) || 0
  const key = `${bedrock}:${data}`
  // Mehrere Java-Items auf demselben Bedrock-Item (z.B. alle Schatzkarten): das gleichnamige
  // gewinnt, sonst das erste
  if (!found[key] || java === bedrock) found[key] = java
}
// Nur behalten, was sich vom Bedrock-Namen unterscheidet (der Rest heisst gleich)
const out = {}
for (const [key, java] of Object.entries(found)) {
  const [bedrock, data] = key.split(':')
  if (java === bedrock && data === '0') continue
  out[key] = java
}
const file = path.join(__dirname, '..', 'bedrock-namen.js')
const lines = Object.entries(out).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`)
fs.writeFileSync(file, [
  '// Bedrock-Itemname:Datenwert -> Java-Itemname (nur wo sie sich unterscheiden), fuer Bilder und',
  '// deutsche Namen bei Bedrock-Accounts (bedrock-inventar.js).',
  '// Erzeugt mit tools/bedrock-namen.js aus items.json von https://github.com/GeyserMC/mappings',
  '// (MIT-Lizenz, Copyright (c) 2019-2026 GeyserMC). Nicht von Hand bearbeiten.',
  "'use strict'",
  'module.exports = {',
  ...lines,
  '}',
  '',
].join('\n'))
console.log(`${Object.keys(out).length} Einträge nach ${file} geschrieben`)
