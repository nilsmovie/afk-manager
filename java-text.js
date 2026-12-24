// Emojis und andere Sonderzeichen in Java-Texten (NBT) richtig lesen und schreiben.
//
// Minecraft Java schreibt Texte in NBT-Daten (Chat, Popups, Item-Namen, Dialoge ...) mit Javas
// eigenem "modified UTF-8": Zeichen ausserhalb der Grundtabelle - z.B. das Schwert U+1F5E1 -
// stehen dort als ZWEI Haelften mit je 3 Bytes statt als ein Zeichen mit 4 Bytes. prismarine-nbt
// liest das als normales UTF-8, dabei wird aus jedem der 6 Bytes ein kaputtes Zeichen (6 Rauten).
// Andersherum schreibt es 4 Bytes, und die kann ein Java-Server nicht lesen (Kick).
//
// Hier ersetzt: der Text-Typ "shortString" fuer das Java-Format ("big"). Bedrock benutzt normales
// UTF-8 und bleibt unveraendert. Alles andere verhaelt sich wie das Original.
'use strict'

const EXPECTED = JSON.stringify(['pstring', { countType: 'u16' }])
const BAD = '\uFFFD'
const NEEDS_JAVA_FORM = /[\0\uD800-\uDFFF]/

function partial (msg) {
  const e = new Error(msg)
  e.name = 'PartialReadError'
  e.partialReadError = true
  return e
}

function decode (buf, start, end) {
  const text = buf.toString('utf8', start, end)
  if (!text.includes(BAD)) return text // der Normalfall: beide Schreibweisen sind gleich
  let out = ''
  let i = start
  const cont = (k) => k < end && (buf[k] & 0xC0) === 0x80
  while (i < end) {
    const b = buf[i]
    if (b < 0x80) { out += String.fromCharCode(b); i++; continue }
    if ((b & 0xE0) === 0xC0 && cont(i + 1)) {
      const c = ((b & 0x1F) << 6) | (buf[i + 1] & 0x3F)
      out += c === 0 ? BAD : String.fromCharCode(c) // Null-Zeichen: im Namen eines Tags bricht prismarine-nbt damit ab
      i += 2
      continue
    }
    if ((b & 0xF0) === 0xE0 && cont(i + 1) && cont(i + 2)) {
      out += String.fromCharCode(((b & 0x0F) << 12) | ((buf[i + 1] & 0x3F) << 6) | (buf[i + 2] & 0x3F))
      i += 3
      continue
    }
    if ((b & 0xF8) === 0xF0 && cont(i + 1) && cont(i + 2) && cont(i + 3)) { // normales UTF-8 (manche Server-Software)
      const c = ((b & 0x07) << 18) | ((buf[i + 1] & 0x3F) << 12) | ((buf[i + 2] & 0x3F) << 6) | (buf[i + 3] & 0x3F)
      out += c >= 0x10000 && c <= 0x10FFFF ? String.fromCodePoint(c) : BAD
      i += 4
      continue
    }
    out += BAD
    i++
  }
  // einzelne Haelften ohne Partner sind kein Zeichen
  return out.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, BAD)
}

function encode (text) {
  if (!NEEDS_JAVA_FORM.test(text)) return Buffer.from(text, 'utf8')
  const out = []
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c > 0 && c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F))
    else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F))
  }
  return Buffer.from(out)
}

function read (buffer, offset) {
  if (offset + 2 > buffer.length) throw partial('Missing characters in string length')
  const count = buffer.readUInt16BE(offset)
  const start = offset + 2
  if (start + count > buffer.length) {
    throw partial(`Missing characters in string, found size is ${buffer.length} expected size was ${start + count}`)
  }
  return { value: decode(buffer, start, start + count), size: count + 2 }
}

function write (value, buffer, offset) {
  const b = encode(String(value))
  buffer.writeUInt16BE(b.length, offset)
  b.copy(buffer, offset + 2)
  return offset + 2 + b.length
}

function sizeOf (value) {
  const text = String(value)
  return 2 + (NEEDS_JAVA_FORM.test(text) ? encode(text).length : Buffer.byteLength(text, 'utf8'))
}

// Muss vor der ersten Verbindung laufen (minecraft-protocol baut seine Leser erst dann)
function install () {
  const nbt = require('prismarine-nbt')
  if (nbt.__afkJavaText) return true
  const original = nbt.addTypesToCompiler
  if (typeof original !== 'function') return false
  nbt.addTypesToCompiler = function addTypesToCompiler (type, compiler) {
    original.call(this, type, compiler)
    if (type !== 'big') return
    // Nur ersetzen, wenn die Bibliothek es noch so macht wie oben beschrieben
    if (JSON.stringify(compiler.readCompiler && compiler.readCompiler.types.shortString) !== EXPECTED) return
    compiler.addTypes({
      Read: { shortString: ['native', read] },
      Write: { shortString: ['native', write] },
      SizeOf: { shortString: ['native', sizeOf] }
    })
  }
  nbt.__afkJavaText = true
  return true
}

module.exports = { install, _decode: decode, _encode: encode }
