// Echte Spielerköpfe im Dashboard: Den Skin eines Kopfes vom Textur-Server von Mojang holen und
// zwischenspeichern (im Ordner item-icons/koepfe - nicht im Repo). Das Dashboard schneidet daraus
// das Gesicht samt Hut-Ebene aus.
//
// Ein Kopf kommt auf drei Arten:
//  - tex:  die Skin-Adresse steht im Item (textures.minecraft.net/texture/<hash>) - meistens bei
//          Köpfen in Menüs von Plugins
//  - uuid: nur die UUID eines Spielers -> Profil bei Mojang nachschlagen
//  - name: nur der Name -> erst die UUID, dann das Profil
// Nachgeschlagenes wird gemerkt (ok 1 Tag, "gibt es nicht" 1 Stunde), Anfragen an Mojang sind
// begrenzt, damit wir deren Grenzen nie erreichen.
'use strict';

const fs = require('fs');
const path = require('path');

const HASH_RE = /^[0-9a-f]{20,80}$/;
const UUID_RE = /^[0-9a-f]{32}$/;
const NAME_RE = /^[A-Za-z0-9_]{1,16}$/;
const SKIN_URL_RE = /^https?:\/\/textures\.minecraft\.net\/texture\/([0-9a-fA-F]{20,80})$/;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG = 64 * 1024;
const OK_MS = 24 * 60 * 60 * 1000;
const MISS_MS = 60 * 60 * 1000;

// Skin-Hash aus dem "textures"-Wert eines Profils (Base64-JSON mit textures.SKIN.url)
function hashFromTextures(value) {
  if (typeof value !== 'string' || value.length > 8000) return null;
  try {
    const j = JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
    const url = j && j.textures && j.textures.SKIN && j.textures.SKIN.url;
    const m = typeof url === 'string' && url.match(SKIN_URL_RE);
    return m ? m[1].toLowerCase() : null;
  } catch (e) {
    return null;
  }
}

// UUID in allen Formen ("xxxxxxxx-xxxx-...", 32 Zeichen, 4 Ganzzahlen aus dem NBT) -> 32 Kleinbuchstaben
function normUuid(v) {
  if (Array.isArray(v) && v.length === 4 && v.every((n) => Number.isInteger(n))) {
    return v.map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
  }
  if (typeof v !== 'string') return null;
  const s = v.replace(/-/g, '').toLowerCase();
  return UUID_RE.test(s) && !/^0+$/.test(s) ? s : null;
}

// Was über den Kopf eines Items bekannt ist: { tex } | { uuid } | { name } | undefined
function headOf(item) {
  if (!item || !/(^|_)player_head$/.test(String(item.name || ''))) return undefined;
  let prof = null;
  try {
    const c = item.componentMap && typeof item.componentMap.get === 'function' && item.componentMap.get('profile');
    if (c && c.data) prof = c.data;
  } catch (e) {
    prof = null;
  }
  // vor 1.20.5: NBT SkullOwner (Name oder { Name, Id, Properties: { textures: [{ Value }] } })
  if (!prof && item.nbt) {
    try {
      const nbt = require('prismarine-nbt').simplify(item.nbt) || {};
      const o = nbt.SkullOwner;
      if (typeof o === 'string') prof = { name: o };
      else if (o && typeof o === 'object') {
        const tex = o.Properties && Array.isArray(o.Properties.textures) && o.Properties.textures[0];
        prof = { name: o.Name, uuid: o.Id, properties: tex ? [{ name: 'textures', value: tex.Value }] : [] };
      }
    } catch (e) {
      prof = null;
    }
  }
  if (!prof || typeof prof !== 'object') return undefined;
  const props = Array.isArray(prof.properties) ? prof.properties : [];
  for (const p of props) {
    if (p && p.name === 'textures') {
      const tex = hashFromTextures(p.value);
      if (tex) return { tex };
    }
  }
  const uuid = normUuid(prof.uuid || prof.id);
  if (uuid) return { uuid };
  if (typeof prof.name === 'string' && NAME_RE.test(prof.name)) return { name: prof.name };
  return undefined;
}

// Ist das ein Skin? PNG, 64x64 oder 64x32, nicht zu groß
function validSkin(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || buf.length > MAX_PNG) return false;
  if (!buf.subarray(0, 8).equals(PNG_SIG) || buf.toString('ascii', 12, 16) !== 'IHDR') return false;
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  return w === 64 && (h === 64 || h === 32);
}

function createHeads(opts) {
  const {
    dir,
    skinBase = 'https://textures.minecraft.net/texture/',
    sessionBase = 'https://sessionserver.mojang.com/session/minecraft/profile/',
    nameBase = 'https://api.mojang.com/users/profiles/minecraft/',
    fetchFn = (...a) => fetch(...a),
    lookupsPerMinute = 60,   // Nachschlagen bei Mojang (Name/UUID)
    downloadsPerMinute = 120, // Skins laden
    maxFiles = 3000,
    timeoutMs = 10000,
    log = (m) => console.log(m),
  } = opts;

  const indexFile = path.join(dir, 'index.json');
  let index = { names: {}, uuids: {} };
  try {
    const j = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    if (j && typeof j === 'object') index = { names: j.names || {}, uuids: j.uuids || {} };
  } catch (e) {
    // neu anfangen
  }
  let saveTimer = null;
  const saveIndex = () => {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        fs.mkdirSync(dir, { recursive: true });
        // alte Einträge wegwerfen
        const now = Date.now();
        for (const k of ['names', 'uuids']) {
          for (const [key, v] of Object.entries(index[k])) if (!v || now - v.at > OK_MS * 7) delete index[k][key];
        }
        fs.writeFileSync(`${indexFile}.tmp`, JSON.stringify(index));
        fs.renameSync(`${indexFile}.tmp`, indexFile);
      } catch (e) {
        // nur ein Zwischenspeicher
      }
    }, 2000);
    saveTimer.unref?.();
  };

  // einfache Mengenbegrenzung pro Minute
  const buckets = { lookup: [], download: [] };
  const allow = (kind, perMinute) => {
    const now = Date.now();
    const b = buckets[kind];
    while (b.length && now - b[0] > 60000) b.shift();
    if (b.length >= perMinute) return false;
    b.push(now);
    return true;
  };
  const busy = () => Object.assign(new Error('Gerade zu viele Anfragen - gleich nochmal'), { busy: true });

  async function get(url, kind) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, { signal: ctrl.signal, headers: { 'User-Agent': 'afk-manager' } });
      if (kind === 'json') {
        if (res.status === 204 || res.status === 404) return null;
        if (res.status === 429) throw busy();
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        if (text.length > 20000) throw new Error('Antwort zu groß');
        return text ? JSON.parse(text) : null;
      }
      if (res.status === 404) return null;
      if (res.status === 429) throw busy();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const len = Number(res.headers.get('content-length') || 0);
      if (len > MAX_PNG) throw new Error('Bild zu groß');
      const buf = Buffer.from(await res.arrayBuffer());
      return buf;
    } finally {
      clearTimeout(timer);
    }
  }

  const inflight = new Map();
  const once = (key, fn) => {
    if (inflight.has(key)) return inflight.get(key);
    const p = fn().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };

  function evict() {
    try {
      const files = fs.readdirSync(dir).filter((f) => /^[0-9a-f]+\.png$/.test(f));
      if (files.length <= maxFiles) return;
      const withTime = files.map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => a.t - b.t);
      for (const x of withTime.slice(0, files.length - maxFiles)) fs.unlinkSync(path.join(dir, x.f));
    } catch (e) {
      // egal
    }
  }

  // Skin-Datei zu einem Hash (laden, wenn noch nicht da)
  function skinFile(hash) {
    if (!HASH_RE.test(hash)) return Promise.resolve(null);
    const file = path.join(dir, `${hash}.png`);
    if (fs.existsSync(file)) return Promise.resolve(file);
    return once(`tex:${hash}`, async () => {
      if (!allow('download', downloadsPerMinute)) throw busy();
      const buf = await get(skinBase + hash, 'png');
      if (!buf || !validSkin(buf)) return null;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(`${file}.tmp`, buf);
      fs.renameSync(`${file}.tmp`, file);
      evict();
      return file;
    });
  }

  function hashForUuid(uuid) {
    const hit = index.uuids[uuid];
    if (hit && Date.now() - hit.at < (hit.hash ? OK_MS : MISS_MS)) return Promise.resolve(hit.hash || null);
    return once(`uuid:${uuid}`, async () => {
      if (!allow('lookup', lookupsPerMinute)) throw busy();
      const j = await get(sessionBase + uuid, 'json');
      let hash = null;
      for (const p of (j && Array.isArray(j.properties) ? j.properties : [])) {
        if (p && p.name === 'textures') hash = hashFromTextures(p.value) || hash;
      }
      index.uuids[uuid] = { hash, at: Date.now() };
      saveIndex();
      return hash;
    });
  }

  function uuidForName(name) {
    const key = name.toLowerCase();
    const hit = index.names[key];
    if (hit && Date.now() - hit.at < (hit.id ? OK_MS : MISS_MS)) return Promise.resolve(hit.id || null);
    return once(`name:${key}`, async () => {
      if (!allow('lookup', lookupsPerMinute)) throw busy();
      const j = await get(nameBase + encodeURIComponent(name), 'json');
      const id = normUuid(j && j.id);
      index.names[key] = { id, at: Date.now() };
      saveIndex();
      return id;
    });
  }

  // kind: 'tex' | 'uuid' | 'name' -> Pfad zur Skin-Datei oder null (gibt es nicht)
  // wirft { busy: true }, wenn gerade zu viele Anfragen liefen
  async function resolve(kind, id) {
    let hash = null;
    if (kind === 'tex') hash = HASH_RE.test(id) ? id : null;
    else if (kind === 'uuid') hash = UUID_RE.test(id) ? await hashForUuid(id) : null;
    else if (kind === 'name') {
      const uuid = NAME_RE.test(id) ? await uuidForName(id) : null;
      hash = uuid ? await hashForUuid(uuid) : null;
    }
    return hash ? skinFile(hash) : null;
  }

  let warned = false;
  return {
    resolve: (kind, id) => resolve(kind, id).catch((e) => {
      if (e && e.busy) throw e;
      if (!warned) {
        warned = true;
        log(`[Köpfe] Skin konnte nicht geladen werden (${e && e.message}) - erreicht der Server textures.minecraft.net bzw. Mojang? (weitere Fehler werden nicht mehr gemeldet)`);
      }
      return null;
    }),
  };
}

module.exports = { createHeads, headOf, hashFromTextures, normUuid, validSkin, HASH_RE, UUID_RE, NAME_RE };
