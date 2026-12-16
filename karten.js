// Karten im Dashboard: Minecraft schickt das Bild einer Karte in eigenen Paketen ("map"), sobald die
// Karte im Inventar des Accounts liegt (beim ersten Mal ganz, danach nur geänderte Bereiche). Hier
// wird es pro Server und Karten-Nummer mitgeschrieben und bei Bedarf als PNG (128x128) ausgegeben.
'use strict';

const zlib = require('zlib');

// Grundfarben der Karten (Minecraft-Wiki "Map item format"), Nummer = Index; 0 = durchsichtig.
// Jede Farbe gibt es in 4 Helligkeiten: Kartenwert = Grundfarbe * 4 + Helligkeit.
const BASE_COLORS = [
  null, 0x7FB238, 0xF7E9A3, 0xC7C7C7, 0xFF0000, 0xA0A0FF, 0xA7A7A7, 0x007C00, 0xFFFFFF, 0xA4A8B8,
  0x976D4D, 0x707070, 0x4040FF, 0x8F7748, 0xFFFCF5, 0xD87F33, 0xB24CD8, 0x6699D8, 0xE5E533, 0x7FCC19,
  0xF27FA5, 0x4C4C4C, 0x999999, 0x4C7F99, 0x7F3FB2, 0x334CB2, 0x664C33, 0x667F33, 0x993333, 0x191919,
  0xFAEE4D, 0x5CDBD5, 0x4A80FF, 0x00D93A, 0x815631, 0x700200, 0xD1B1A1, 0x9F5224, 0x95576C, 0x706C8A,
  0xBA8524, 0x677535, 0xA04D4E, 0x392923, 0x876B62, 0x575C5C, 0x7A4958, 0x4C3E5C, 0x4C3223, 0x4C522A,
  0x8E3C2E, 0x251610, 0xBD3031, 0x943F61, 0x5C191D, 0x167E86, 0x3A8E8C, 0x562C3E, 0x14B485, 0x646464,
  0xD8AF93, 0x7FA796,
];
const SHADES = [180, 220, 255, 135];
const PALETTE = (() => {
  const p = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const base = BASE_COLORS[i >> 2];
    if (!base) continue; // durchsichtig (oder unbekannte Farbe)
    const m = SHADES[i & 3];
    p[i * 4] = Math.floor((((base >> 16) & 255) * m) / 255);
    p[i * 4 + 1] = Math.floor((((base >> 8) & 255) * m) / 255);
    p[i * 4 + 2] = Math.floor(((base & 255) * m) / 255);
    p[i * 4 + 3] = 255;
  }
  return p;
})();

const SIZE = 128;

// ---------- PNG schreiben (RGBA, ohne Filter) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
// PNG aus RGBA-Bildpunkten (128x128)
function encodePngRgba(rgba) {
  const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
  for (let y = 0; y < SIZE; y++) {
    const row = y * (SIZE * 4 + 1);
    raw[row] = 0;
    raw.set(rgba.subarray(y * SIZE * 4, (y + 1) * SIZE * 4), row + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function encodePng(colors) {
  const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
  for (let y = 0; y < SIZE; y++) {
    const row = y * (SIZE * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < SIZE; x++) {
      const c = colors[y * SIZE + x] * 4;
      const o = row + 1 + x * 4;
      raw[o] = PALETTE[c];
      raw[o + 1] = PALETTE[c + 1];
      raw[o + 2] = PALETTE[c + 2];
      raw[o + 3] = PALETTE[c + 3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Karten-Nummer eines Items (Komponente "map_id" ab 1.20.5, vorher NBT "map", ganz alt die Beschädigung)
function mapIdOf(item) {
  if (!item || !/(^|_)map$/.test(String(item.name || '')) || item.name === 'map') return undefined;
  try {
    const c = item.componentMap && typeof item.componentMap.get === 'function' && item.componentMap.get('map_id');
    if (c && Number.isInteger(c.data)) return c.data >= 0 ? c.data : undefined;
  } catch (e) {
    // weiter unten
  }
  if (item.nbt) {
    try {
      const n = require('prismarine-nbt').simplify(item.nbt) || {};
      if (Number.isInteger(n.map) && n.map >= 0) return n.map;
    } catch (e) {
      // weiter unten
    }
  }
  if (Number.isInteger(item.metadata) && item.metadata > 0 && item.name === 'filled_map') return item.metadata;
  return undefined;
}

function createMapStore(opts = {}) {
  const maxPerServer = opts.maxPerServer || 300;
  const servers = new Map(); // serverId -> Map(mapId -> { colors, version, png, pngVersion })
  let counter = 0;

  function entry(serverId, id, create) {
    let maps = servers.get(serverId);
    if (!maps) {
      if (!create) return null;
      maps = new Map();
      servers.set(serverId, maps);
    }
    let e = maps.get(id);
    if (!e && create) {
      // Bildpunkte als RGBA: Java-Karten kommen als Farbnummern, Bedrock-Karten (Geyser) schon als Farben
      e = { rgba: new Uint8Array(SIZE * SIZE * 4), version: 0, png: null, pngVersion: 0 };
      maps.set(id, e);
      if (maps.size > maxPerServer) maps.delete(maps.keys().next().value); // die am längsten nicht geänderte
    }
    return e;
  }

  // Ein "map"-Paket übernehmen
  function apply(serverId, p) {
    if (!p) return;
    const id = Number(p.itemDamage !== undefined ? p.itemDamage : p.mapId);
    if (!Number.isInteger(id) || id < 0 || id > 0x7fffffff) return;
    const cols = Number(p.columns) || 0;
    if (cols <= 0) return; // nur Markierungen (Spieler-Pfeile u.ä.) - das Bild bleibt gleich
    const rows = Number(p.rows) || 0;
    const x0 = Number(p.x) || 0;
    const y0 = Number(p.y) || 0;
    const data = p.data;
    if (rows <= 0 || x0 < 0 || y0 < 0 || x0 + cols > SIZE || y0 + rows > SIZE) return;
    if (!data || typeof data.length !== 'number' || data.length < cols * rows) return;
    const e = entry(serverId, id, true);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const c = (data[y * cols + x] & 0xff) * 4;
        const o = ((y0 + y) * SIZE + x0 + x) * 4;
        e.rgba[o] = PALETTE[c];
        e.rgba[o + 1] = PALETTE[c + 1];
        e.rgba[o + 2] = PALETTE[c + 2];
        e.rgba[o + 3] = PALETTE[c + 3];
      }
    }
    touch(serverId, id, e);
  }
  function touch(serverId, id, e) {
    e.version = ++counter;
    // nach hinten (zuletzt geändert = zuletzt weggeworfen)
    const maps = servers.get(serverId);
    maps.delete(id);
    maps.set(id, e);
  }
  // Bild von einem Bedrock-Account: { map_id, x, y, width, height, rgba } (siehe bedrock-tuning.js)
  function applyRgba(serverId, m) {
    if (!m) return;
    const id = Number(m.map_id);
    if (!Number.isInteger(id) || id < 0 || id > 0x7fffffff) return;
    const w = Number(m.width) || 0;
    const h = Number(m.height) || 0;
    const x0 = Number(m.x) || 0;
    const y0 = Number(m.y) || 0;
    const px = m.rgba;
    if (w <= 0 || h <= 0 || x0 < 0 || y0 < 0 || x0 + w > SIZE || y0 + h > SIZE) return;
    if (!px || typeof px.length !== 'number' || px.length < w * h * 4) return;
    const e = entry(serverId, id, true);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w * 4; x++) e.rgba[((y0 + y) * SIZE + x0) * 4 + x] = px[(y * w) * 4 + x];
    }
    touch(serverId, id, e);
  }

  return {
    // Pakete eines Bots mitschreiben (serverIdOf: aktueller Server dieses Bots)
    track(bot, serverIdOf) {
      const c = bot && bot._client;
      if (!c || typeof c.on !== 'function') return;
      c.on('map', (p) => {
        try { apply(serverIdOf(), p); } catch (e) { /* kaputtes Paket ignorieren */ }
      });
    },
    apply,
    applyRgba,
    // Stand einer Karte (0 = Bild noch nicht bekannt)
    version(serverId, id) {
      const e = entry(serverId, id, false);
      return e ? e.version : 0;
    },
    png(serverId, id) {
      const e = entry(serverId, id, false);
      if (!e || !e.version) return null;
      if (!e.png || e.pngVersion !== e.version) {
        e.png = encodePngRgba(e.rgba);
        e.pngVersion = e.version;
      }
      return e.png;
    },
  };
}

module.exports = { createMapStore, mapIdOf, encodePng, encodePngRgba, PALETTE, BASE_COLORS };
