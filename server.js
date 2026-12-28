require('dotenv').config();

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');
const mineflayer = require('mineflayer');
const crypto = require('crypto');
const net = require('net');
const ingame = require('./ingame');
const microsoftLogin = require('./microsoft-login');
microsoftLogin.install(); // Microsoft-Login: Ablehnung sofort erkennen statt 15 Min. weiter zu fragen
require('./java-text').install(); // Emojis in Java-Texten richtig lesen (sonst z.B. 6 Rauten statt Schwert)
const v8 = require('v8');
const { promisify } = require('util');
const { monitorEventLoopDelay, performance } = require('perf_hooks');
const cpuProfil = require('./cpu-profil');
const javaEntlastung = require('./java-entlastung');
const dialoge = require('./dialoge');
const bedrockInventar = require('./bedrock-inventar');
const { createStatusMessage } = require('./discord-status');
const koepfe = require('./koepfe');
const karten = require('./karten');
// Bilder der Karten pro Server (Minecraft schickt sie, sobald eine Karte im Inventar liegt)
const mapStore = karten.createMapStore();

// bedrock-protocol: optional, nur geladen wenn verfuegbar.
// Wird mit "npm install" automatisch mitinstalliert.
let bedrockProtocol = null;
try {
  bedrockProtocol = require('bedrock-protocol');
} catch (e) {
  console.warn('bedrock-protocol nicht verfuegbar - Bedrock-Accounts werden nicht unterstuetzt. npm install bedrock-protocol ausfuehren.');
}

// bedrock-protocol entpackt JEDES empfangene Datenpaket mit einem 500-KB-Puffer (zlib chunkSize
// 512000). Bei den vielen kleinen Paketen pro Sekunde ist das rund 5x langsamer als der normale
// Puffer und erzeugt jede Menge Speichermuell - das Ergebnis ist mit kleinem Puffer identisch.
// Abschalten (falls je noetig): MC_BEDROCK_FAST_INFLATE=0 in der .env
const bedrockTuning = require('./bedrock-tuning');
const bedrockBewegung = require('./bedrock-bewegung');
const bedrockBloecke = require('./bedrock-bloecke');
const MC_BEDROCK_FAST_INFLATE = !/^(0|false|nein|no|aus)$/i.test(process.env.MC_BEDROCK_FAST_INFLATE || '');
if (bedrockProtocol && MC_BEDROCK_FAST_INFLATE) bedrockTuning.enableFastInflate();

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
} = require('discord.js');
const minecraftFolderPath = require('minecraft-folder-path');

const app = express();
// Fuer eigene Erweiterungen (siehe "Schnittstelle fuer eigene Erweiterungen" weiter unten):
// wer jede Chat-Zeile des primaeren Accounts mitlesen will, und Zusatz-Skripte fuer die
// Verwaltungsseite (bekommt nur der Owner)
const chatListeners = []; // { fn, allServers }
function notifyChatListeners(account, text, ts, server) {
  const failed = (e) => console.error('Erweiterung (Chat) Fehler:', e && e.message);
  for (const l of chatListeners) {
    if (server !== DEFAULT_SERVER_ID && !l.allServers) continue;
    try {
      const r = l.fn({ account, text, ts, server });
      if (r && typeof r.catch === 'function') r.catch(failed);
    } catch (e) {
      failed(e);
    }
  }
}
const extAdminScripts = [];
const server = http.createServer(app);
const io = new Server(server);

// Sicherheitsnetz: verhindert, dass ein einzelner unerwarteter Fehler
// (z.B. von einem einzelnen Bot) den kompletten Server abstuerzen laesst.
process.on('uncaughtException', (err) => {
  console.error('UNERWARTETER FEHLER (Server laeuft trotzdem weiter):', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('UNBEHANDELTE PROMISE-ABLEHNUNG (Server laeuft trotzdem weiter):', reason);
});

const PORT = process.env.PORT || 3000;

// ---------- Schutz gegen einen doppelt laufenden AFK-Manager ----------
// Ist der Port schon belegt, laeuft der Manager bereits (oder ein anderes Programm nutzt
// den Port). Frueher lief die zweite Instanz trotzdem weiter: ohne Webseite und ohne
// Bots, aber MIT Discord-Verbindung - und hat dann auf jeden Discord-Klick mitgeantwortet
// (z.B. "Account nicht online, Befehl NICHT gesendet"). Jetzt bleibt sie komplett still.
let serverListening = false;
let instanceIdle = false;
const afterListenQueue = [];
function whenServerListening(fn) {
  if (serverListening) fn();
  else afterListenQueue.push(fn);
}
server.once('listening', () => {
  serverListening = true;
  for (const fn of afterListenQueue.splice(0)) {
    try { fn(); } catch (e) { console.error('Startfehler:', e); }
  }
});
server.on('error', (err) => {
  if (serverListening) {
    console.error('Webserver-Fehler:', err.message);
    return;
  }
  instanceIdle = true;
  const grund = err.code === 'EADDRINUSE'
    ? `Port ${PORT} ist schon belegt - der AFK-Manager laeuft bereits (oder ein anderes Programm nutzt diesen Port)`
    : `Der Webserver konnte nicht starten (${err.message})`;
  const meldung = `[Diagnose] ${grund}. Diese Instanz bleibt UNTAETIG (keine Bots, kein Discord), damit nichts doppelt passiert. Beenden: "pm2 stop afk-manager" bzw. "sudo systemctl stop afk-manager".`;
  console.error(meldung);
  setInterval(() => console.error(meldung), 10 * 60 * 1000);
});

// Standardserver: kommt immer aus der .env (MC_SERVER_HOST, MC_SERVER_PORT, MC_BEDROCK_PORT)
const MC_SERVER_HOST = String(process.env.MC_SERVER_HOST || '').trim();
// Name in den Seitentiteln des Dashboards (Standard: Adresse des Minecraft-Servers)
const DASHBOARD_TITLE = (process.env.DASHBOARD_TITLE || MC_SERVER_HOST || 'AFK-Manager').trim();
const MC_SERVER_PORT = parseInt(process.env.MC_SERVER_PORT || '25565', 10);
const MC_BEDROCK_PORT = parseInt(process.env.MC_BEDROCK_PORT || '19132', 10);
// Sichtweite der Bots in Chunks. AFK-Bots brauchen keine Welt um sich herum - mit dem
// Standard (Java: 12) laedt und entpackt JEDER Bot bis zu 625 Chunks und haelt sie im RAM,
// dazu kommen alle Entity-Updates im weiten Umkreis. Das ist die Hauptlast des Prozesses.
// Bei Bedarf in der .env aenderbar (MC_VIEW_DISTANCE / MC_BEDROCK_VIEW_DISTANCE).
const MC_VIEW_DISTANCE = Math.max(2, parseInt(process.env.MC_VIEW_DISTANCE || '2', 10) || 2);
// Java-Entlastung (java-entlastung.js), beide Standard an, mit 0 in der .env aus:
//  - MC_PHYSICS_PAUSE: Physik pausieren, solange ein Bot nur still steht
//  - MC_LEAN_BLOCK_UPDATES: Block-Aenderungen in der Umgebung schlank verarbeiten
const MC_PHYSICS_PAUSE = !/^(0|false|nein|no|aus)$/i.test(process.env.MC_PHYSICS_PAUSE || '');
const MC_LEAN_BLOCK_UPDATES = !/^(0|false|nein|no|aus)$/i.test(process.env.MC_LEAN_BLOCK_UPDATES || '');
const javaBlockCounter = { n: 0 }; // Block-Aenderungen aller Java-Bots (fuer die Diagnose-Zeile)
// Bedrock: auch hier 2 (frueher 4, die .env.example hatte schon 2). Weniger Umkreis = weniger
// Nachrichten pro Account; Accounts an Farmen bekommen sonst tausende pro Sekunde, und kommt ihr
// Thread mit dem Bestaetigen nicht hinterher, bricht der Server ab (SCTP-ABORT).
const MC_BEDROCK_VIEW_DISTANCE = Math.max(2, parseInt(process.env.MC_BEDROCK_VIEW_DISTANCE || '2', 10) || 2);
// Wie sich Bedrock-Accounts verbinden: 'auto' (Standard: NetherNet, wenn der Server es anbietet,
// sonst RakNet), 'nethernet' oder 'raknet'. Seit Bedrock 26.60 nutzen Spieler NetherNet.
const MC_BEDROCK_TRANSPORT = ['auto', 'nethernet', 'raknet'].includes(String(process.env.MC_BEDROCK_TRANSPORT || '').toLowerCase())
  ? String(process.env.MC_BEDROCK_TRANSPORT).toLowerCase() : 'auto';
// Optional feste Bedrock-Version (z.B. 1.26.60) - leer = neueste, die die Bibliothek kennt
const MC_BEDROCK_VERSION = process.env.MC_BEDROCK_VERSION || '';
// NetherNet standardmaessig nur ueber IPv4 (siehe nethernet-http.js: sonst antwortet der Server
// teils ueber IPv6, und die Router-Firewall laesst das nach ein paar Minuten nicht mehr durch)
// MC_BEDROCK_NETHERNET_IPV6=only: NUR IPv6 (beide Richtungen) - wenn der Server ueber IPv4 nicht antwortet
const MC_BEDROCK_NETHERNET_IPV6 = /^(only|nur|ipv6|v6)$/i.test(process.env.MC_BEDROCK_NETHERNET_IPV6 || '')
  ? 'only'
  : /^(1|true|ja|yes|beide|both)$/i.test(process.env.MC_BEDROCK_NETHERNET_IPV6 || '');
// WebRTC-Umsetzung fuer NetherNet: 'auto' (Standard: nativ ueber @roamhq/wrtc, wenn installiert,
// sonst werift in reinem JavaScript), 'wrtc' oder 'werift'. Das native WebRTC arbeitet in eigenen
// Threads und bestaetigt empfangene Daten auch, wenn der Manager-Prozess gerade ausgelastet ist.
const MC_BEDROCK_NETHERNET_WEBRTC = ['auto', 'wrtc', 'werift'].includes(String(process.env.MC_BEDROCK_NETHERNET_WEBRTC || '').toLowerCase())
  ? String(process.env.MC_BEDROCK_NETHERNET_WEBRTC).toLowerCase() : 'auto';
// Paketfilter: Ein AFK-Bot braucht von den 800-1500 Paketen pro Sekunde, die der Server schickt
// (Bewegungen, Entities, Chunks, Inventar ...), nur eine Handvoll. Alle anderen werden direkt am
// Paketkopf erkannt und verworfen, statt sie aufwendig zu entschluesseln - das ist der groesste
// Teil der Rechenlast. Abschalten: MC_BEDROCK_PACKET_FILTER=0. Weitere Pakete behalten (Namen
// aus minecraft-data, durch Komma getrennt): MC_BEDROCK_KEEP_PACKETS=text,transfer
const MC_BEDROCK_PACKET_FILTER = !/^(0|false|nein|no|aus)$/i.test(process.env.MC_BEDROCK_PACKET_FILTER || '');
// Inventar und Formulare von Bedrock-Accounts im Dashboard (bedrock-inventar.js). Die Pakete
// dafuer kommen selten (Einloggen, Inventar aendert sich, Formular geht auf). Aus: MC_BEDROCK_INVENTORY=0
const MC_BEDROCK_INVENTORY = !/^(0|false|nein|no|aus)$/i.test(process.env.MC_BEDROCK_INVENTORY || '');
// Fallen, Rueckstoss, Schleichen und Klicks von Bedrock-Accounts (bedrock-bewegung.js) - ohne das
// bleiben sie nach einem Teleport in der Luft stehen. Aus: MC_BEDROCK_PHYSICS=0
const MC_BEDROCK_PHYSICS = !/^(0|false|nein|no|aus)$/i.test(process.env.MC_BEDROCK_PHYSICS || '');
const BEDROCK_KEEP_PACKETS = bedrockTuning.keepPacketNames(
  [process.env.MC_BEDROCK_KEEP_PACKETS || '', ...(MC_BEDROCK_INVENTORY ? bedrockInventar.PACKETS : []),
    ...(MC_BEDROCK_PHYSICS ? bedrockBewegung.PAKETE : [])].filter(Boolean).join(','));
const bedrockPacketTotals = { read: 0, dropped: 0 }; // alle Bedrock-Bots zusammen (fuer die Diagnose-Zeile)

// Filter im Haupt-Thread (RakNet bzw. NetherNet ohne eigenen Thread) - Code in bedrock-tuning.js
function installBedrockPacketFilter(client, counters) {
  if (!MC_BEDROCK_PACKET_FILTER) return false;
  return bedrockTuning.installPacketFilter(client, {
    names: BEDROCK_KEEP_PACKETS,
    counters,
    onCount: (read) => { if (read) bedrockPacketTotals.read++; else bedrockPacketTotals.dropped++; },
  });
}

// Jeder NetherNet-Account in einem eigenen Thread (bedrock-worker.js), damit die Arbeit auf
// mehrere Prozessorkerne verteilt wird. Nur mit werift (das native WebRTC laeuft nicht in
// Threads). Abschalten: MC_BEDROCK_THREADS=0 - dann wie frueher alles im Haupt-Thread.
const MC_BEDROCK_THREADS = !/^(0|false|nein|no|aus)$/i.test(process.env.MC_BEDROCK_THREADS || '');
let BedrockThreadClient = null;
try {
  ({ BedrockThreadClient } = require('./bedrock-thread'));
} catch (e) {
  console.warn('bedrock-thread.js fehlt - Bedrock-Accounts laufen im Haupt-Thread:', e.message);
}
function bedrockUsesThreads() {
  return MC_BEDROCK_THREADS && !!BedrockThreadClient && MC_BEDROCK_NETHERNET_WEBRTC !== 'wrtc';
}
// Nur fuer die eigenen Tests: Bedrock-Accounts ohne Microsoft-Login (gegen einen Testserver)
const BEDROCK_TEST_OFFLINE = process.env.AFK_TEST_BEDROCK_OFFLINE === '1';

function nativeWebrtcAvailable() {
  // So suchen, wie es das NetherNet-Paket selbst tut (von seinem Ordner aus)
  try {
    const bp = path.dirname(require.resolve('bedrock-protocol'));
    const nnDir = path.dirname(require.resolve('nethernet/package.json', { paths: [bp] }));
    require.resolve('@roamhq/wrtc', { paths: [nnDir] });
    return true;
  } catch (_) {
    return false;
  }
}
const HIDE_DELAY_MS = parseInt(process.env.HIDE_DELAY_MS || '60000', 10);
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD;
// Name des Owner-Benutzers, der beim allerersten Start angelegt wird (danach egal)
const DASHBOARD_OWNER = /^[A-Za-z0-9_.-]{1,32}$/.test(process.env.DASHBOARD_OWNER || '')
  ? process.env.DASHBOARD_OWNER
  : 'admin';
const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const ACCOUNTS_BACKUP_FILE = path.join(__dirname, 'accounts.backup.json');
const CHAT_HISTORY_MS = 10 * 60 * 1000; // 10 Minuten

const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || '';
const DISCORD_CHAT_WEBHOOK_URL = process.env.DISCORD_CHAT_WEBHOOK_URL || '';
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || '';
const DISCORD_CHANNEL_ID = process.env.DISCORD_CHANNEL_ID || '';
const DISCORD_COMMAND_PREFIX = process.env.DISCORD_COMMAND_PREFIX || '!mc';
const DISCORD_SUMMARY_HOUR = parseInt(process.env.DISCORD_SUMMARY_HOUR || '23', 10);
const DISCORD_SUMMARY_MINUTE = parseInt(process.env.DISCORD_SUMMARY_MINUTE || '55', 10);
// Account-Übersicht, die immer ganz unten im Bot-Kanal steht und sich selbst aktualisiert
// (DISCORD_STATUS_MESSAGE=0: aus, dann antwortet !list wieder mit einer eigenen Übersicht).
// DISCORD_STATUS_CHANNEL_ID: optional ein anderer Kanal dafür.
const DISCORD_STATUS_MESSAGE = process.env.DISCORD_STATUS_MESSAGE !== '0';
const DISCORD_STATUS_CHANNEL_ID = String(process.env.DISCORD_STATUS_CHANNEL_ID || '').trim();
const DISCORD_STATUS_FILE = path.join(__dirname, 'discord-status.json');
// Erst nach so vielen anderen Nachrichten im Kanal kommt die Uebersicht wieder nach unten (Standard 5)
const DISCORD_STATUS_EVERY = Math.max(1, parseInt(process.env.DISCORD_STATUS_EVERY, 10) || 5);
let discordStatus = null; // die Status-Nachricht (discord-status.js), sobald der Bot verbunden ist
const DISCORD_ALLOWED_ROLE_IDS = (process.env.DISCORD_ALLOWED_ROLE_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function hasAllowedRole(member) {
  if (DISCORD_ALLOWED_ROLE_IDS.length === 0) return true; // keine Einschraenkung konfiguriert
  if (!member || !member.roles) return false;
  return member.roles.cache.some((role) => DISCORD_ALLOWED_ROLE_IDS.includes(role.id));
}


// ---------- Mehrbenutzer-Login (Owner / Admin / User, per Cookie-Sitzung) ----------
const USERS_FILE = path.join(__dirname, 'users.json');
const USERS_BACKUP_FILE = path.join(__dirname, 'users.backup.json');
const SESSION_COOKIE = 'afk_session';
// Session-Token -> { id, username, ip, device, ua, createdAt, lastSeen, lastIp }
// (im Speicher, geht bei Neustart verloren - ein Neustart meldet also alle Geraete ab)
const sessions = new Map();
const audit = require('./audit');

// ---- Passwort-Hashing: Node's eingebautes crypto.scrypt, keine zusaetzliche Abhaengigkeit ----
// Synchrone Variante: nur fuer die einmalige Migration beim Start (vor dem Hochfahren des
// Servers). Im laufenden Betrieb IMMER die async-Varianten unten benutzen - scryptSync
// blockiert den ganzen Prozess (alle Bots, Discord, Webseite) fuer die Dauer der Berechnung.
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
// Gleiche Parameter wie scryptSync -> erzeugt/prueft exakt dieselben Hashes wie bisher,
// bestehende Passwoerter in users.json funktionieren also weiter.
const scryptAsync = promisify(crypto.scrypt);
async function hashPasswordAsync(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await scryptAsync(password, salt, 64)).toString('hex');
  return `${salt}:${hash}`;
}
async function verifyPasswordAsync(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const check = await scryptAsync(password, salt, 64);
  const a = Buffer.from(hash, 'hex');
  if (a.length !== check.length) return false;
  return crypto.timingSafeEqual(a, check);
}

// ---- Bremse gegen Passwort-Raten: Die Seite ist ueber das Internet erreichbar, und jede
// Passwortpruefung kostet Rechenzeit. Nach zu vielen Fehlversuchen von derselben IP wird
// eine Zeit lang gar nicht mehr gerechnet. ----
const LOGIN_MAX_FAILS = 8;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const loginFails = new Map(); // IP -> Zeitstempel der letzten Fehlversuche
function loginClientIp(req) {
  // Hinter dem Cloudflare-Tunnel steht die echte Besucher-IP in diesem Header
  return String(req.headers['cf-connecting-ip'] || req.ip || 'unbekannt');
}
// ---------- Protokoll (audit.js): wer hat was gemacht ----------
// Webseite: Eintrag mit Benutzer, Rolle, IP-Adresse, Geraet und Sitzung
function auditWeb(req, action, target = null, detail = '', extra = {}) {
  const user = extra.user || req.user;
  const sess = extra.session || req.sessionInfo;
  const ua = String(req.headers['user-agent'] || '');
  return audit.write({
    src: 'web',
    who: extra.who || (user ? user.username : '(nicht angemeldet)'),
    role: user ? user.role : undefined,
    ip: loginClientIp(req),
    device: audit.deviceFromUA(ua),
    ua,
    session: sess ? sess.id : undefined,
    action,
    target: target || undefined,
    detail: detail || undefined,
  });
}

// Discord: Eintrag mit Discord-Name und -ID und Kanal
function discordWho(u) {
  if (!u) return '?';
  const name = u.globalName && u.globalName !== u.username ? `${u.globalName} (@${u.username})` : `@${u.username || u.tag || '?'}`;
  return `${name} [${u.id}]`;
}
function auditDiscord(user, channel, action, target = null, detail = '') {
  return audit.write({
    src: 'discord',
    who: discordWho(user),
    discordId: user && user.id,
    channel: channel ? (channel.name || channel.id || String(channel)) : undefined,
    action,
    target: target || undefined,
    detail: detail || undefined,
  });
}

// Sicherheitsrelevantes optional zusaetzlich sofort nach Discord (Kanal fuer Benachrichtigungen).
// Standard: AUS - das Protokoll gibt es nur im Dashboard (nur fuer den Owner).
// Einschalten: AUDIT_DISCORD=1 in der .env
const AUDIT_DISCORD = /^(1|true|ja|yes|an)$/i.test(process.env.AUDIT_DISCORD || '');
function securityNotice(text, ip, device) {
  if (!AUDIT_DISCORD) return;
  try {
    sendDiscordEmbed({
      title: '🛡️ Protokoll',
      description: `${text}\n\nIP-Adresse: \`${ip || '?'}\` · Gerät: ${device || '?'}\n_Nicht du? Dashboard → Admin → Aktive Anmeldungen, Passwort ändern._`,
      color: DISCORD_COLOR_WARN,
    });
  } catch (e) {
    console.error('[Protokoll] Discord-Meldung fehlgeschlagen:', e.message);
  }
}

// Alle Sitzungen eines Benutzers beenden (ausser exceptToken). Gibt die Anzahl zurueck.
function endSessionsOf(username, exceptToken = null) {
  let n = 0;
  for (const [token, sess] of sessions.entries()) {
    if (sess.username === username && token !== exceptToken) {
      sessions.delete(token);
      n++;
    }
  }
  return n;
}

function loginRecentFails(ip) {
  const now = Date.now();
  const list = (loginFails.get(ip) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
  if (list.length > 0) loginFails.set(ip, list);
  else loginFails.delete(ip);
  return list;
}
setInterval(() => {
  for (const ip of [...loginFails.keys()]) loginRecentFails(ip);
}, LOGIN_WINDOW_MS).unref();

// ---- Benutzer laden/speichern (gleiches atomisches Muster wie bei accounts.json) ----
function loadUsers() {
  for (const file of [USERS_FILE, USERS_BACKUP_FILE]) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(raw)) continue;
      if (raw.length === 0 && file === USERS_FILE && fs.existsSync(USERS_BACKUP_FILE)) continue;
      if (file === USERS_BACKUP_FILE) console.warn('users.json nicht lesbar/leer - Backup wird verwendet!');
      return raw.map((u) => ({
        username: u.username,
        passwordHash: u.passwordHash,
        role: u.role === 'owner' || u.role === 'admin' ? u.role : 'user',
        // Nur fuer role 'user' relevant: welche Minecraft-Accounts sichtbar/bedienbar sind
        allowedAccounts: Array.isArray(u.allowedAccounts) ? u.allowedAccounts : [],
        // Nur fuer role 'user': Discord-Nutzer/-Rollen, die diese Accounts im Discord bedienen duerfen
        ...(u.role !== 'owner' && u.role !== 'admin' ? discordLinkOf(u) : {}),
      }));
    } catch (e) {
      console.error(`Fehler beim Laden von ${file}:`, e.message);
    }
  }
  return [];
}

// ---------- Discord-Verknuepfung (nur Rolle "user") ----------
// Wer im Discord diese Nutzer-ID oder eine dieser Rollen hat, darf die Accounts dieses
// Dashboard-Nutzers im Bot-Kanal bedienen (!start, !stop, !mc, !list, Start-Knopf, Auswahlfeld) - nicht mehr.
const DISCORD_ID_RE = /^\d{17,20}$/;
const MAX_DISCORD_IDS = 10;
// Liste aus Array oder "1, 2 3" -> { ok: [...] } oder { error }
function parseDiscordIds(value, what) {
  if (value === undefined || value === null) return { ok: null }; // nicht angegeben: nicht aendern
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,;]+/) : null;
  if (!list) return { error: `${what}: ungültige Angabe` };
  const ids = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
  const bad = ids.find((x) => !DISCORD_ID_RE.test(x));
  if (bad !== undefined) return { error: `${what}: „${bad.slice(0, 30)}“ ist keine Discord-ID (17–20 Ziffern)` };
  if (ids.length > MAX_DISCORD_IDS) return { error: `${what}: höchstens ${MAX_DISCORD_IDS}` };
  return { ok: ids };
}
// Fuer Protokoll-Eintraege: ", Discord: Nutzer 123, Rolle 456"
function discordLinkText(u) {
  const l = discordLinkOf(u);
  const parts = [...l.discordUserIds.map((x) => `Nutzer ${x}`), ...l.discordRoleIds.map((x) => `Rolle ${x}`)];
  return parts.length ? `, Discord: ${parts.join(', ')}` : '';
}
// Welche Dashboard-Nutzer (Rolle user) sind mit diesem Discord-Mitglied verknuepft? ->
// { names: Set der Minecraft-Accounts, via: ['max', ...] } oder null
function discordLinkFor(discordUser, member) {
  const uid = discordUser && discordUser.id ? String(discordUser.id) : '';
  const hasRole = (ids) => ids.length > 0 && !!(member && member.roles && member.roles.cache &&
    typeof member.roles.cache.some === 'function' && member.roles.cache.some((r) => r && ids.includes(String(r.id))));
  const names = new Set();
  const via = [];
  for (const u of users) {
    if (u.role !== 'user') continue;
    const l = discordLinkOf(u);
    if ((uid && l.discordUserIds.includes(uid)) || hasRole(l.discordRoleIds)) {
      via.push(u.username);
      for (const a of u.allowedAccounts) names.add(a);
    }
  }
  return via.length ? { names, via } : null;
}
function discordLinkOf(u) {
  const clean = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && DISCORD_ID_RE.test(x)).slice(0, MAX_DISCORD_IDS) : []);
  return { discordUserIds: clean(u.discordUserIds), discordRoleIds: clean(u.discordRoleIds) };
}

function saveUsers() {
  if (users.length === 0) {
    try {
      const existing = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      if (Array.isArray(existing) && existing.length > 0) {
        console.error('saveUsers: Versuch, users.json mit leerer Liste zu ueberschreiben - abgebrochen!');
        return;
      }
    } catch (_) { /* Datei existiert noch nicht - leere Liste ist ok */ }
  }
  const tmp = USERS_FILE + '.tmp';
  const data = JSON.stringify(users, null, 2);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, USERS_FILE);
  try {
    fs.writeFileSync(USERS_BACKUP_FILE, data);
  } catch (e) {
    console.error('Backup-Schreiben (users) fehlgeschlagen (nicht kritisch):', e.message);
  }
}

let users = loadUsers();

// Migration: beim allerersten Start (noch keine users.json) automatisch einen Owner-Account
// aus dem bisherigen DASHBOARD_PASSWORD anlegen, damit niemand ausgesperrt wird.
if (users.length === 0 && DASHBOARD_PASSWORD) {
  users.push({
    username: DASHBOARD_OWNER,
    passwordHash: hashPassword(DASHBOARD_PASSWORD),
    role: 'owner',
    allowedAccounts: [],
  });
  saveUsers();
  console.log(`Erster Start: Owner-Benutzer "${DASHBOARD_OWNER}" mit dem Passwort aus DASHBOARD_PASSWORD angelegt.`);
}

function findUser(username) {
  if (!username) return null;
  return users.find((u) => u.username.toLowerCase() === username.toLowerCase()) || null;
}

// Pseudo-Nutzer fuer den Fall, dass gar kein DASHBOARD_PASSWORD gesetzt ist - das Dashboard
// ist dann komplett ungeschuetzt (wie bisher), jeder Besucher hat vollen Owner-Zugriff.
const NO_AUTH_USER = { username: '(kein Login)', role: 'owner', allowedAccounts: [] };

function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx > -1) {
      cookies[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
    }
  });
  return cookies;
}

// Liefert den eingeloggten Benutzer (mit role + allowedAccounts) oder null.
function getUserFromReq(req) {
  if (!DASHBOARD_PASSWORD) return NO_AUTH_USER;
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  const sess = token ? sessions.get(token) : null;
  if (!sess) return null;
  const user = findUser(sess.username);
  if (!user) return null;
  // Fuer das Protokoll: zuletzt gesehen + von welcher Adresse
  sess.lastSeen = Date.now();
  sess.lastIp = loginClientIp(req);
  req.sessionInfo = sess;
  req.sessionToken = token;
  return user;
}

function isAuthenticated(req) {
  return !!getUserFromReq(req);
}

function checkAuth(req, res, next) {
  if (!DASHBOARD_PASSWORD) {
    req.user = NO_AUTH_USER;
    return next();
  }
  // Login-Seite und Login-Endpunkt sind immer erreichbar, auch ohne Sitzung
  if (req.path === '/login' || req.path === '/api/login') return next();

  const user = getUserFromReq(req);
  if (user) {
    req.user = user;
    return next();
  }

  if (req.path.startsWith('/api/') || req.path.startsWith('/socket.io/')) {
    return res.status(401).json({ error: 'Nicht angemeldet' });
  }
  return res.redirect('/login');
}

// Middleware: nur Owner darf weiter (Admins anlegen/loeschen/befoerdern)
function requireOwner(req, res, next) {
  if (!req.user || req.user.role !== 'owner') {
    return res.status(403).json({ error: 'Das darf nur der Owner.' });
  }
  next();
}

// Middleware: Owner ODER Admin duerfen weiter (Nutzerverwaltung, Minecraft-Account-Verwaltung)
function requireAdmin(req, res, next) {
  if (!req.user || (req.user.role !== 'owner' && req.user.role !== 'admin')) {
    return res.status(403).json({ error: 'Keine Berechtigung.' });
  }
  next();
}

// Darf dieser Nutzer auf diesen einen Minecraft-Account zugreifen (starten/chatten/steuern)?
function canAccessAccount(user, mcUsername) {
  if (!user) return false;
  if (user.role !== 'user') return true; // Owner/Admin duerfen alles
  // Rechte gelten pro Account - fuer alle seine Verbindungen (alpha und alpha@lobby)
  return user.allowedAccounts.includes(connUser(String(mcUsername || '')));
}

// Middleware-Fabrik: prueft canAccessAccount fuer req.params.username
function requireAccountAccess(req, res, next) {
  if (!canAccessAccount(req.user, req.params.username)) {
    return res.status(403).json({ error: 'Kein Zugriff auf diesen Account.' });
  }
  next();
}

// Middleware: Minecraft-Accounts VERWALTEN (anlegen, umbenennen, loeschen, Auto-Chat
// bearbeiten, Chat-Quelle per Stern festlegen) duerfen nur Owner/Admin - normale
// User-Rollen bekommen nur Start/Stop, Chat und Steuerung (siehe canAccessAccount oben).
function requireManageRights(req, res, next) {
  if (!req.user || req.user.role === 'user') {
    return res.status(403).json({ error: 'Keine Berechtigung.' });
  }
  next();
}

io.use((socket, next) => {
  if (!DASHBOARD_PASSWORD) {
    socket.user = NO_AUTH_USER;
    return next();
  }
  const cookies = parseCookies({ headers: { cookie: socket.handshake.headers.cookie } });
  const token = cookies[SESSION_COOKIE];
  const sess = token ? sessions.get(token) : null;
  const user = sess ? findUser(sess.username) : null;
  if (user) {
    socket.user = user;
    return next();
  }
  next(new Error('unauthorized'));
});

app.use(checkAuth);
app.use(express.json());

// Die HTML-Seiten enthalten Platzhalter fuer den Servernamen, die hier ersetzt werden
// (dynamisch: Name des Standardservers laesst sich in der Verwaltung aendern)
function pageValues() {
  const name = defaultServer.name;
  const host = defaultServer.host;
  return {
    // Seitentitel: DASHBOARD_TITLE aus der .env, sonst der Name des Standardservers
    '{{TITEL}}': htmlText(process.env.DASHBOARD_TITLE ? DASHBOARD_TITLE : name),
    '{{SERVER}}': htmlText(host && name.toLowerCase() !== host.toLowerCase() ? `${name} (${host})` : (host || name)),
  };
}
function htmlText(v) {
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function sendPage(res, file) {
  fs.readFile(file, 'utf8', (err, html) => {
    if (err) return res.status(500).send('Seite fehlt: ' + path.basename(file));
    for (const [key, value] of Object.entries(pageValues())) html = html.split(key).join(value);
    res.type('html').set('Cache-Control', 'no-cache').send(html);
  });
}

app.get('/login', (req, res) => {
  sendPage(res, path.join(__dirname, 'login.html'));
});

app.get('/admin', (req, res) => {
  if (!req.user || (req.user.role !== 'owner' && req.user.role !== 'admin')) {
    return res.redirect('/');
  }
  sendPage(res, path.join(__dirname, 'admin.html'));
});

app.post('/api/login', async (req, res) => {
  if (!DASHBOARD_PASSWORD) return res.json({ ok: true });
  const ip = loginClientIp(req);
  if (loginRecentFails(ip).length >= LOGIN_MAX_FAILS) {
    return res.status(429).json({ error: 'Zu viele Fehlversuche. Bitte in ein paar Minuten erneut versuchen.' });
  }
  try {
    const { username, password } = req.body || {};
    const user = findUser(username);
    const passwordText = typeof password === 'string' ? password : '';
    if (user && (await verifyPasswordAsync(passwordText, user.passwordHash))) {
      loginFails.delete(ip);
      const token = crypto.randomBytes(24).toString('hex');
      const ua = String(req.headers['user-agent'] || '');
      const sess = {
        id: crypto.randomBytes(6).toString('hex'),
        username: user.username,
        ip,
        ua,
        device: audit.deviceFromUA(ua),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        lastIp: ip,
      };
      sessions.set(token, sess);
      const newIp = audit.isNewIpFor(user.username, ip);
      auditWeb(req, 'Anmeldung', null, newIp ? 'erste Anmeldung von dieser IP-Adresse' : '', { user, session: sess });
      if (newIp) {
        securityNotice(`🔑 **${user.username}** hat sich im Dashboard von einer neuen IP-Adresse angemeldet`, sess.ip, sess.device);
      }
      res.setHeader(
        'Set-Cookie',
        `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`
      );
      return res.json({ ok: true });
    }
    loginFails.set(ip, [...loginRecentFails(ip), Date.now()]);
    auditWeb(req, 'Anmeldung fehlgeschlagen', null, `Benutzername "${String(username || '').slice(0, 40)}"${user ? '' : ' (gibt es nicht)'}`, { who: '(nicht angemeldet)' });
    return res.status(401).json({ error: 'Benutzername oder Passwort falsch' });
  } catch (e) {
    console.error('Login-Fehler:', e.message);
    return res.status(500).json({ error: 'Login fehlgeschlagen (Serverfehler)' });
  }
});

app.post('/api/logout', (req, res) => {
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE] && sessions.has(cookies[SESSION_COOKIE])) {
    auditWeb(req, 'Abmeldung');
    sessions.delete(cookies[SESSION_COOKIE]);
  }
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  res.json({
    username: req.user.username,
    role: req.user.role,
    allowedAccounts: req.user.allowedAccounts,
  });
});

// ---------- Benutzerverwaltung (nur Owner/Admin) ----------

// Owner sieht alle Benutzer (Owner, Admins, Users). Admin sieht nur normale User-Accounts,
// nicht andere Admins oder den Owner.
// Eigenes Passwort aendern (jeder angemeldete Benutzer, auch Owner und Admins)
app.post('/api/me/password', async (req, res) => {
  if (!req.user || !req.user.passwordHash) return res.status(400).json({ error: 'Ohne Benutzerkonto nicht moeglich' });
  const { currentPassword, newPassword } = req.body || {};
  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return res.status(400).json({ error: 'Das neue Passwort muss mindestens 8 Zeichen haben' });
  }
  const ok = await verifyPasswordAsync(typeof currentPassword === 'string' ? currentPassword : '', req.user.passwordHash).catch(() => false);
  if (!ok) {
    auditWeb(req, 'Passwortänderung abgelehnt', req.user.username, 'aktuelles Passwort falsch');
    return res.status(403).json({ error: 'Das aktuelle Passwort stimmt nicht' });
  }
  try {
    req.user.passwordHash = await hashPasswordAsync(newPassword);
  } catch (e) {
    return res.status(500).json({ error: 'Passwort konnte nicht verarbeitet werden' });
  }
  saveUsers();
  const ended = endSessionsOf(req.user.username, req.sessionToken);
  auditWeb(req, 'Eigenes Passwort geändert', req.user.username, ended ? `${ended} andere(s) Gerät(e) abgemeldet` : '');
  securityNotice(`🔒 **${req.user.username}** hat das eigene Dashboard-Passwort geändert${ended ? ` (${ended} andere(s) Gerät(e) abgemeldet)` : ''}`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
  res.json({ ok: true, ended });
});

app.get('/api/users', requireAdmin, (req, res) => {
  // Admin sieht ALLE Benutzer (auch andere Admins und den Owner) - darf sie aber ueber
  // PUT/DELETE unten nicht bearbeiten oder loeschen, nur normale User-Accounts.
  res.json(
    users.map((u) => ({
      username: u.username,
      role: u.role,
      allowedAccounts: u.allowedAccounts,
      discordUserIds: u.role === 'user' ? (u.discordUserIds || []) : [],
      discordRoleIds: u.role === 'user' ? (u.discordRoleIds || []) : [],
    }))
  );
});

app.post('/api/users', requireAdmin, async (req, res) => {
  const { username, password, role, allowedAccounts } = req.body || {};
  const dUsers = parseDiscordIds((req.body || {}).discordUserIds, 'Discord-Nutzer-ID');
  const dRoles = parseDiscordIds((req.body || {}).discordRoleIds, 'Discord-Rollen-ID');
  if (dUsers.error || dRoles.error) return res.status(400).json({ error: dUsers.error || dRoles.error });
  if (!username || typeof username !== 'string' || !username.trim()) {
    return res.status(400).json({ error: 'Benutzername fehlt' });
  }
  // Nur einfache Zeichen - der Name erscheint auf der Admin-Seite und im Protokoll
  if (!/^[A-Za-z0-9_.-]{1,32}$/.test(username.trim())) {
    return res.status(400).json({ error: 'Benutzername: nur Buchstaben, Ziffern, _ . - (hoechstens 32 Zeichen)' });
  }
  if (!password || typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'Passwort muss mindestens 8 Zeichen haben' });
  }
  if (findUser(username)) {
    return res.status(400).json({ error: 'Benutzername existiert schon' });
  }

  // Admins duerfen nur normale User-Accounts anlegen, keine Admins
  let finalRole = role === 'admin' ? 'admin' : 'user';
  if (req.user.role === 'admin') {
    finalRole = 'user';
  }

  let newPasswordHash;
  try {
    newPasswordHash = await hashPasswordAsync(password);
  } catch (e) {
    return res.status(500).json({ error: 'Passwort konnte nicht verarbeitet werden' });
  }
  // Waehrend der Berechnung kann ein anderer Request denselben Namen angelegt haben
  if (findUser(username)) {
    return res.status(400).json({ error: 'Benutzername existiert schon' });
  }

  const newUser = {
    username: username.trim(),
    passwordHash: newPasswordHash,
    role: finalRole,
    allowedAccounts: finalRole === 'user' && Array.isArray(allowedAccounts)
      ? allowedAccounts.filter((a) => typeof a === 'string')
      : [],
    ...(finalRole === 'user' ? { discordUserIds: dUsers.ok || [], discordRoleIds: dRoles.ok || [] } : {}),
  };
  users.push(newUser);
  saveUsers();
  auditWeb(req, 'Benutzer angelegt', newUser.username, `Rolle ${newUser.role}${newUser.allowedAccounts.length ? `, Accounts: ${newUser.allowedAccounts.join(', ')}` : ''}${discordLinkText(newUser)}`);
  securityNotice(`👤 Neuer Dashboard-Benutzer **${newUser.username}** (Rolle ${newUser.role}) angelegt von **${req.user.username}**`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
  res.json({ ok: true, username: newUser.username, role: newUser.role, allowedAccounts: newUser.allowedAccounts, ...discordLinkOf(newUser) });
});

app.put('/api/users/:username', requireAdmin, async (req, res) => {
  const target = findUser(req.params.username);
  if (!target) return res.status(404).json({ error: 'Benutzer nicht gefunden' });

  // Admins duerfen ausschliesslich normale User-Accounts bearbeiten - keine anderen
  // Admins und nicht den Owner.
  if (req.user.role === 'admin' && target.role !== 'user') {
    return res.status(403).json({ error: 'Keine Berechtigung fuer diesen Benutzer.' });
  }

  const { password, allowedAccounts, role } = req.body || {};
  const changes = [];
  const roleBefore = target.role;
  const dUsers = parseDiscordIds((req.body || {}).discordUserIds, 'Discord-Nutzer-ID');
  const dRoles = parseDiscordIds((req.body || {}).discordRoleIds, 'Discord-Rollen-ID');
  if (dUsers.error || dRoles.error) return res.status(400).json({ error: dUsers.error || dRoles.error });

  if (password) {
    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'Passwort muss mindestens 8 Zeichen haben' });
    }
    try {
      target.passwordHash = await hashPasswordAsync(password);
    } catch (e) {
      return res.status(500).json({ error: 'Passwort konnte nicht verarbeitet werden' });
    }
    changes.push('Passwort geändert');
    // Ein neues Passwort meldet alle anderen Geraete dieses Benutzers ab
    const ended = endSessionsOf(target.username, req.sessionToken);
    if (ended) changes.push(`${ended} Gerät(e) abgemeldet`);
  }

  if (Array.isArray(allowedAccounts) && target.role === 'user') {
    const before = target.allowedAccounts.join(', ');
    target.allowedAccounts = allowedAccounts.filter((a) => typeof a === 'string');
    const after = target.allowedAccounts.join(', ');
    if (before !== after) changes.push(`Accounts: ${after || '(keine)'}`);
  }

  if (target.role === 'user') {
    const link = discordLinkOf(target);
    if (dUsers.ok && dUsers.ok.join(',') !== link.discordUserIds.join(',')) {
      target.discordUserIds = dUsers.ok;
      changes.push(`Discord-Nutzer: ${dUsers.ok.join(', ') || '(keine)'}`);
    }
    if (dRoles.ok && dRoles.ok.join(',') !== link.discordRoleIds.join(',')) {
      target.discordRoleIds = dRoles.ok;
      changes.push(`Discord-Rollen: ${dRoles.ok.join(', ') || '(keine)'}`);
    }
  }

  // Nur der Owner darf Rollen aendern (admin <-> user), und nie zu/von "owner"
  if (role && req.user.role === 'owner' && (role === 'admin' || role === 'user') && target.role !== 'owner') {
    target.role = role;
    if (role === 'admin') {
      target.allowedAccounts = []; // Admins brauchen keine Einschraenkung
      // ... und bekommen ihre Discord-Rechte ueber DISCORD_ALLOWED_ROLE_IDS, nicht ueber die Verknuepfung
      if ((target.discordUserIds || []).length || (target.discordRoleIds || []).length) changes.push('Discord-Verknüpfung entfernt');
      delete target.discordUserIds;
      delete target.discordRoleIds;
      forgetUserInPaused(target.username);
    }
  }
  if (target.role !== roleBefore) changes.push(`Rolle ${roleBefore} -> ${target.role}`);

  saveUsers();
  if (changes.length) {
    auditWeb(req, 'Benutzer geändert', target.username, changes.join(', '));
    if (changes.some((c) => c.startsWith('Passwort') || c.startsWith('Rolle') || c.startsWith('Discord'))) {
      securityNotice(`👤 Dashboard-Benutzer **${target.username}** geändert von **${req.user.username}**: ${changes.join(', ')}`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
    }
  }
  res.json({ ok: true, username: target.username, role: target.role, allowedAccounts: target.allowedAccounts, ...(target.role === 'user' ? discordLinkOf(target) : { discordUserIds: [], discordRoleIds: [] }) });
});

app.delete('/api/users/:username', requireAdmin, (req, res) => {
  const target = findUser(req.params.username);
  if (!target) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
  if (target.role === 'owner') {
    return res.status(403).json({ error: 'Der Owner-Account kann nicht geloescht werden.' });
  }
  if (req.user.role === 'admin' && target.role !== 'user') {
    return res.status(403).json({ error: 'Keine Berechtigung fuer diesen Benutzer.' });
  }
  if (target.username === req.user.username) {
    return res.status(403).json({ error: 'Du kannst dich nicht selbst loeschen.' });
  }

  users = users.filter((u) => u.username !== target.username);
  saveUsers();
  forgetUserInPaused(target.username);
  // Alle bestehenden Sitzungen dieses Benutzers sofort ungueltig machen
  endSessionsOf(target.username);
  auditWeb(req, 'Benutzer gelöscht', target.username, `Rolle ${target.role}`);
  securityNotice(`👤 Dashboard-Benutzer **${target.username}** wurde von **${req.user.username}** gelöscht`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
  res.json({ ok: true });
});

// ---------- Protokoll und aktive Anmeldungen (Admin-Seite, nur fuer den Owner) ----------
app.get('/api/audit', requireOwner, (req, res) => {
  const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 500));
  res.json({ entries: audit.readRecent(limit) });
});

// Nur der Owner sieht (und beendet) Anmeldungen - dann alle
function visibleSessions() {
  return [...sessions.entries()].map(([token, sess]) => ({ token, sess }));
}

app.get('/api/sessions', requireOwner, (req, res) => {
  res.json({
    sessions: visibleSessions()
      .map(({ token, sess }) => ({
        id: sess.id,
        username: sess.username,
        ip: sess.ip,
        lastIp: sess.lastIp,
        device: sess.device,
        createdAt: sess.createdAt,
        lastSeen: sess.lastSeen,
        current: token === req.sessionToken,
      }))
      .sort((a, b) => b.lastSeen - a.lastSeen),
  });
});

app.delete('/api/sessions/:id', requireOwner, (req, res) => {
  const hit = visibleSessions().find(({ sess }) => sess.id === req.params.id);
  if (!hit) return res.status(404).json({ error: 'Anmeldung nicht gefunden' });
  sessions.delete(hit.token);
  auditWeb(req, 'Gerät abgemeldet', hit.sess.username, `${hit.sess.device}, IP ${hit.sess.lastIp || hit.sess.ip}`);
  res.json({ ok: true });
});

app.post('/api/sessions/end-others', requireOwner, (req, res) => {
  let n = 0;
  for (const { token } of visibleSessions()) {
    if (token === req.sessionToken) continue;
    sessions.delete(token);
    n++;
  }
  auditWeb(req, 'Alle anderen Geräte abgemeldet', null, `${n} Anmeldung(en) beendet`);
  res.json({ ok: true, ended: n });
});

// Skripte, die Erweiterungen fuer die Verwaltungsseite mitbringen - nur fuer den Owner
app.get('/erweiterungen/admin.js', (req, res) => {
  res.type('application/javascript').set('Cache-Control', 'no-store');
  if (!req.user || req.user.role !== 'owner') return res.send('');
  res.send(extAdminScripts.map((code) => `;(function () {\n${code}\n})();`).join('\n'));
});

app.get(['/', '/index.html'], (req, res) => {
  sendPage(res, path.join(__dirname, 'public', 'index.html'));
});
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Accounts laden/speichern ----------
// Einen gespeicherten Eintrag (accounts.json, pausierte Accounts) auf die bekannten Felder bringen
function normalizeAccount(a) {
  return {
    username: a.username,
    authType: 'premium',
    // Wurde dieser Account schon mindestens einmal erfolgreich verbunden?
    // Wichtig, damit /hide auch nach einem Serverneustart (also einem "Reconnect" aus
    // Sicht des Minecraft-Servers) korrekt gesendet wird, nicht nur bei einem echten
    // ersten Join seit dem letzten Programmstart.
    everJoined: a.everJoined === true,
    // Welcher Account SOLL eigentlich die Chat-Quelle sein (unabhaengig davon, ob er
    // gerade temporaer verdraengt wurde, weil er woanders eingeloggt ist).
    preferredChatSource: a.preferredChatSource === true,
    // Fester, NIE veraenderlicher Schluessel, mit dem sich prismarine-auth die
    // Microsoft-Zugangsdaten merkt. Bleibt beim Umbenennen unangetastet, damit man
    // sich nach einem Rename nicht neu per Microsoft anmelden muss.
    authCacheId: a.authCacheId || a.username,
    // Bedrock: fester Schluessel fuer den Login-Speicher von bedrock-protocol (der Gamertag beim
    // ersten Anlegen). Frueher war das der aktuelle Name - nach einem Umbenennen war der
    // gespeicherte Login dann weg. Bestehende Accounts behalten ihren bisherigen Schluessel.
    ...(isBedrockAccount(a.username)
      ? { bedrockCacheId: typeof a.bedrockCacheId === 'string' && a.bedrockCacheId ? a.bedrockCacheId : a.username.slice(1) }
      : {}),
    // Liste von Auto-Chat-Aktionen nach jedem Reconnect.
    // Format: [{ text: '/hide', delaySeconds: 60 }, ...]
    // Leer = keine automatischen Nachrichten.
    autoChat: Array.isArray(a.autoChat) ? a.autoChat : [],
    // Soll bei "anderswo eingeloggt" eine Discord-Nachricht kommen? Neue Accounts bekommen
    // beim Anlegen "aus"; aeltere Eintraege ohne diese Angabe bleiben wie bisher "an".
    notifyElsewhere: a.notifyElsewhere !== false,
    // Offene "anderswo eingeloggt"-Meldung mit Start-Knopf (wird beim naechsten Start aktualisiert)
    elsewhereNotice: a.elsewhereNotice && a.elsewhereNotice.channelId && a.elsewhereNotice.messageId
      ? { channelId: String(a.elsewhereNotice.channelId), messageId: String(a.elsewhereNotice.messageId) }
      : undefined,
    // Vom Benutzer gestoppt -> bleibt auch nach einem Neustart des Managers aus, bis jemand startet
    ...(a.stopped === true ? { stopped: true } : {}),
    ...(a.stopped === true && a.stoppedElsewhere === true ? { stoppedElsewhere: true } : {}),
  };
}

function loadAccounts() {
  // Versuche zuerst die Hauptdatei zu laden, bei Fehler automatisch das Backup verwenden
  for (const file of [ACCOUNTS_FILE, ACCOUNTS_BACKUP_FILE]) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(raw)) continue; // Leere oder kaputte Datei -> naechste versuchen
      if (raw.length === 0 && file === ACCOUNTS_FILE && fs.existsSync(ACCOUNTS_BACKUP_FILE)) {
        // Hauptdatei ist leer aber Backup existiert -> sicherheitshalber Backup bevorzugen
        console.warn('accounts.json ist leer - versuche accounts.backup.json...');
        continue;
      }
      if (file === ACCOUNTS_BACKUP_FILE) {
        console.warn('accounts.json nicht lesbar oder leer - Backup wird verwendet!');
      }
      // Migration: alte Eintraege bereinigen
      const result = raw.map(normalizeAccount);
      // Falls (z.B. nach einem Update) noch niemand als bevorzugte Chat-Quelle markiert ist,
      // ist das per Definition der erste Account in der Liste.
      if (result.length > 0 && !result.some((a) => a.preferredChatSource)) {
        result[0].preferredChatSource = true;
      }
      return result;
    } catch (e) {
      console.error(`Fehler beim Laden von ${file}:`, e.message);
    }
  }
  return [];
}

// Bedrock-Accounts erkennt man am fuehrenden Punkt im Namen (Geyser-Konvention).
// Der echte Xbox-Gamertag hat keinen Punkt - der wird beim Auth-Flow ohne Punkt verwendet.
function isBedrockAccount(username) {
  return typeof username === 'string' && username.startsWith('.');
}
// Schluessel fuer den Bedrock-Login-Speicher (siehe bedrockCacheId beim Laden)
function bedrockCacheIdOf(acc) {
  return (acc && acc.bedrockCacheId) || String((acc && acc.username) || '').replace(/^\./, '');
}

function saveAccounts({ allowEmpty = false } = {}) {
  // Sicherheits-Check: NIE eine leere Liste speichern wenn zuvor Accounts vorhanden waren.
  // Verhindert, dass ein Bug oder Race-Condition die accounts.json leer ueberschreibt.
  // (allowEmpty: der letzte Account wurde gerade absichtlich entfernt oder pausiert)
  if (accounts.length === 0 && !allowEmpty) {
    try {
      const existing = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
      if (Array.isArray(existing) && existing.length > 0) {
        console.error('saveAccounts: Versuch, accounts.json mit leerer Liste zu ueberschreiben obwohl noch Eintraege vorhanden sind - abgebrochen!');
        return;
      }
    } catch (_) { /* Datei existiert noch nicht - leere Liste ist ok */ }
  }

  // Atomisches Schreiben: erst in eine Temp-Datei, dann umbenennen.
  // Verhindert eine halbgeschriebene/korrupte Datei wenn der Prozess mitten im Schreiben stirbt.
  const tmp = ACCOUNTS_FILE + '.tmp';
  const data = JSON.stringify(accounts, null, 2);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, ACCOUNTS_FILE);

  // Backup separat schreiben - wird verwendet wenn die Hauptdatei kuenftig leer/korrupt ist
  try {
    fs.writeFileSync(ACCOUNTS_BACKUP_FILE, data);
  } catch (e) {
    console.error('Backup-Schreiben fehlgeschlagen (nicht kritisch):', e.message);
  }
}

// Loescht die von prismarine-auth gespeicherten Microsoft-Zugangsdaten fuer einen Account.
// Die Bibliothek benennt die Cache-Dateien nach einem SHA1-Hash (erste 6 Zeichen) des
// uebergebenen Cache-Schluessels, z.B. "a1b2c3_xbl-cache.json", "a1b2c3_live-cache.json" usw.
function deleteAuthCacheFiles(authCacheId) {
  try {
    const cacheDir = path.join(minecraftFolderPath, 'nmp-cache');
    if (!fs.existsSync(cacheDir)) return;
    const hash = crypto.createHash('sha1').update(authCacheId ?? '', 'binary').digest('hex').substring(0, 6);
    const files = fs.readdirSync(cacheDir).filter((f) => f.startsWith(`${hash}_`) && f.endsWith('-cache.json'));
    files.forEach((f) => {
      fs.unlinkSync(path.join(cacheDir, f));
      console.log(`Login-Cache-Datei geloescht: ${f}`);
    });
    if (files.length > 0) {
      console.log(`${files.length} Login-Cache-Datei(en) fuer Account geloescht (Cache-Schluessel: ${authCacheId})`);
    }
  } catch (e) {
    console.error('Fehler beim Loeschen der Login-Cache-Dateien:', e.message);
  }
}

function deleteBedrockCacheFiles(username) {
  // Bedrock-protocol speichert seinen Auth-Cache in einem eigenen Unterordner.
  // Der Cache-Schluessel ist ein SHA1-Hash des Xbox-Gamertags (ohne fuehrenden Punkt).
  try {
    const bedrockCacheDir = path.join(minecraftFolderPath, 'nmp-cache', 'bedrock');
    if (!fs.existsSync(bedrockCacheDir)) return;
    const gamertag = username.startsWith('.') ? username.slice(1) : username;
    const hash = crypto.createHash('sha1').update(gamertag ?? '', 'binary').digest('hex').substring(0, 6);
    const files = fs.readdirSync(bedrockCacheDir).filter((f) => f.startsWith(`${hash}_`));
    files.forEach((f) => {
      fs.unlinkSync(path.join(bedrockCacheDir, f));
      console.log(`Bedrock-Cache-Datei geloescht: ${f}`);
    });
    if (files.length > 0) {
      console.log(`${files.length} Bedrock-Cache-Datei(en) fuer ${username} geloescht`);
    }
  } catch (e) {
    console.error('Fehler beim Loeschen der Bedrock-Cache-Dateien:', e.message);
  }
}

let accounts = loadAccounts(); // [{ username, authType: 'premium', everJoined: bool, preferredChatSource: bool }]

// ---------- Pausierte Accounts (pausierte-accounts.json) ----------
// Laengerfristig pausiert: Der Account steht nicht mehr in "accounts" und ist damit ueberall weg
// (Liste, Alle starten, Warteschlange, Discord ...), als waere er entfernt. Hier liegt alles, was
// zum Zurueckholen noetig ist: Einstellungen, Verbindungen zu weiteren Servern, wer ihn bedienen
// durfte und sein Platz in der Liste. Der gespeicherte Microsoft-Login bleibt liegen.
const PAUSED_FILE = path.join(__dirname, 'pausierte-accounts.json');
const PAUSED_BACKUP_FILE = path.join(__dirname, 'pausierte-accounts.backup.json');
function cleanPausedEntry(e) {
  if (!e || typeof e !== 'object' || !e.account || typeof e.account.username !== 'string' || !e.account.username) return null;
  const names = (x) => (Array.isArray(x) ? x.filter((n) => typeof n === 'string') : []);
  const time = (x) => (Number.isFinite(x) && x > 0 ? x : null);
  const login = e.login && typeof e.login === 'object' ? e.login : {};
  return {
    account: normalizeAccount(e.account),
    connections: Array.isArray(e.connections) ? e.connections.filter((c) => c && typeof c === 'object') : [],
    users: names(e.users), // Dashboard-Benutzer, die ihn bedienen durften
    before: names(e.before), // Accounts, die in der Liste ueber bzw. unter ihm standen
    after: names(e.after),
    pausedAt: time(e.pausedAt),
    pausedBy: typeof e.pausedBy === 'string' ? e.pausedBy.slice(0, 64) : '',
    login: {
      okAt: time(login.okAt), // zuletzt erneuert (null = es gab nie einen Login)
      triedAt: time(login.triedAt),
      expired: login.expired === true,
      error: typeof login.error === 'string' ? login.error.slice(0, 160) : '',
    },
  };
}
function loadPausedAccounts() {
  for (const file of [PAUSED_FILE, PAUSED_BACKUP_FILE]) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || !Array.isArray(raw.accounts)) throw new Error('unerwarteter Inhalt');
      if (file === PAUSED_BACKUP_FILE) console.warn('[Pausiert] pausierte-accounts.json nicht lesbar - Sicherung wird verwendet!');
      const seen = new Set(accounts.map((a) => a.username.toLowerCase()));
      return raw.accounts.map(cleanPausedEntry).filter((e) => {
        // Steht er (z.B. nach einem Absturz mitten im Pausieren) auch in der normalen Liste, gilt die
        if (!e || seen.has(e.account.username.toLowerCase())) return false;
        seen.add(e.account.username.toLowerCase());
        return true;
      });
    } catch (e) {
      console.error(`[Pausiert] Fehler beim Laden von ${path.basename(file)}:`, e.message);
      if (file === PAUSED_FILE) {
        try { fs.copyFileSync(file, `${file}.vorher`); } catch (_) { /* dann eben ohne Kopie */ }
      }
    }
  }
  return [];
}
let pausedAccounts = loadPausedAccounts();
function savePausedAccounts() {
  const data = JSON.stringify({ version: 1, accounts: pausedAccounts }, null, 2);
  const tmp = PAUSED_FILE + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, PAUSED_FILE);
  try {
    fs.writeFileSync(PAUSED_BACKUP_FILE, data);
  } catch (e) {
    console.error('[Pausiert] Sicherung fehlgeschlagen (nicht kritisch):', e.message);
  }
}
function pausedByName(name) {
  const n = String(name).toLowerCase();
  return pausedAccounts.find((p) => p.account.username.toLowerCase() === n) || null;
}
// Geloeschte Benutzer (und neue Admins) bekommen beim Zurueckholen keine Rechte mehr
function forgetUserInPaused(username) {
  if (!pausedAccounts.some((p) => p.users.includes(username))) return;
  pausedAccounts.forEach((p) => { p.users = p.users.filter((u) => u !== username); });
  savePausedAccounts();
}
// Schluessel fuer den gespeicherten Login eines neuen Accounts. Hiess ein anderer Account frueher so
// (umbenannt), gehoert der Schluessel noch ihm - sonst teilten sich beide einen Login.
function freeCacheId(id, field) {
  const used = new Set([...accounts, ...pausedAccounts.map((p) => p.account)].map((a) => a[field]).filter(Boolean));
  let out = id;
  for (let n = 2; used.has(out); n++) out = `${id}#${n}`;
  return out;
}
function newCacheIds(username) {
  return {
    authCacheId: freeCacheId(username, 'authCacheId'),
    ...(isBedrockAccount(username) ? { bedrockCacheId: freeCacheId(username.slice(1), 'bedrockCacheId') } : {}),
  };
}

// ---------- Mehrere Server: Schalter (.env) ----------
// Java-Accounts auf weiteren Servern: Standard AN (ohne weitere Server merkt man davon nichts)
const MULTI_SERVER_JAVA = !/^(0|false|nein|no|aus|off)$/i.test(String(process.env.MULTI_SERVER_JAVA || '').trim());
// Bedrock-Accounts auf weiteren Servern: Standard AUS (mehr Last, erst testen), plus Obergrenze
const MULTI_SERVER_BEDROCK = /^(1|true|ja|yes|an|on)$/i.test(String(process.env.MULTI_SERVER_BEDROCK || '').trim());
const MULTI_SERVER_BEDROCK_MAX = Math.max(0, Math.min(50, parseInt(process.env.MULTI_SERVER_BEDROCK_MAX || '2', 10) || 0));

// ---------- Serverliste (servers.json) ----------
// Der Standardserver steht NICHT in der Datei, er kommt immer aus der .env. In servers.json
// stehen nur die weiteren Server und die Auto-Chat-Vorlagen. Aeltere Versionen kennen die
// Datei nicht und ignorieren sie - ein Zurueck zur alten Version ist also jederzeit moeglich.
const SERVERS_FILE = path.join(__dirname, 'servers.json');
const SERVERS_BACKUP_FILE = path.join(__dirname, 'servers.backup.json');
// Unveraenderte Kopie der accounts.json vom ersten Start der Mehrserver-Version
const ACCOUNTS_PREMULTI_FILE = path.join(__dirname, 'accounts.vor-mehrserver.json');
const SERVER_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;
// "standard" ist der Standardserver, "alle" steht in Discord fuer alle Server
const RESERVED_SERVER_IDS = new Set(['standard', 'default', 'alle', 'all']);
const SERVER_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._#()+-]{0,31}$/u;
const HOSTNAME_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const MAX_EXTRA_SERVERS = 20;
const AUTOCHAT_TEMPLATE_MAX = 10;
const AUTOCHAT_TEXT_MAX = 256;
const AUTOCHAT_DELAY_MAX = 24 * 60 * 60;

// Erste Sicherung vor der Mehrserver-Version: accounts.json einmalig unveraendert kopieren
function backupAccountsBeforeMultiServer() {
  try {
    if (fs.existsSync(ACCOUNTS_FILE) && !fs.existsSync(ACCOUNTS_PREMULTI_FILE)) {
      fs.copyFileSync(ACCOUNTS_FILE, ACCOUNTS_PREMULTI_FILE, fs.constants.COPYFILE_EXCL);
      console.log('[Server] Sicherung angelegt: accounts.vor-mehrserver.json (Stand vor der Mehrserver-Version)');
    }
  } catch (e) {
    console.error('[Server] Sicherung accounts.vor-mehrserver.json fehlgeschlagen:', e.message);
  }
}

function cleanText(v) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
}
function parsePort(v) {
  if (v === undefined || v === null || v === '') return { value: null };
  const str = String(v).trim();
  if (str === '') return { value: null };
  if (!/^\d{1,5}$/.test(str)) return { error: 'Port muss eine Zahl von 1 bis 65535 sein' };
  const n = parseInt(str, 10);
  if (n < 1 || n > 65535) return { error: 'Port muss eine Zahl von 1 bis 65535 sein' };
  return { value: n };
}
function normalizeHost(v) {
  let h = cleanText(v).toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1); // [IPv6]
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}
function hostProblem(h) {
  if (!h) return 'Adresse fehlt';
  if (net.isIP(h)) return null;
  if (/:\d+$/.test(h)) return 'Bitte die Adresse ohne Port eintragen - der Port kommt ins eigene Feld';
  if (!HOSTNAME_RE.test(h)) return 'Ungültige Adresse (erlaubt: z.B. play.example.net oder 192.168.1.20)';
  return null;
}
// Eine Auto-Chat-Aktion pruefen (fuer Vorlagen)
function cleanAutoChatEntry(e) {
  const text = cleanText(e && e.text);
  if (!text) return { error: 'Text fehlt' };
  if (text.length > AUTOCHAT_TEXT_MAX) return { error: `Text zu lang (max. ${AUTOCHAT_TEXT_MAX} Zeichen)` };
  const str = String(e && e.delaySeconds !== undefined ? e.delaySeconds : '').trim();
  if (!/^\d{1,6}$/.test(str)) return { error: 'Wartezeit muss eine ganze Zahl (Sekunden) sein' };
  const delay = parseInt(str, 10);
  if (delay > AUTOCHAT_DELAY_MAX) return { error: 'Wartezeit höchstens 24 Stunden' };
  return { value: { text, delaySeconds: delay } };
}
function cleanTemplate(list) {
  if (!Array.isArray(list)) return [];
  return list.map(cleanAutoChatEntry).filter((r) => r.value).map((r) => r.value).slice(0, AUTOCHAT_TEMPLATE_MAX);
}

// Kuerzel aus dem Namen bauen: "Mein Lobby-Server" -> "mein-lobby-server"
function serverIdFromName(name, taken) {
  let base = String(name).toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 20).replace(/-+$/, '');
  if (!base || RESERVED_SERVER_IDS.has(base)) base = base ? `${base}-1` : 'server';
  let id = base;
  for (let i = 2; taken.has(id) || RESERVED_SERVER_IDS.has(id); i++) id = `${base}-${i}`;
  return id;
}

// Eingaben fuer einen weiteren Server pruefen. others = alle anderen Server (inkl. Standardserver).
// Gibt { value } oder { error } zurueck.
function validateServerInput(body, { others, existing = null }) {
  const b = body || {};
  const name = cleanText(b.name !== undefined ? b.name : existing && existing.name);
  if (!name) return { error: 'Name fehlt' };
  if (!SERVER_NAME_RE.test(name)) return { error: 'Name: 1-32 Zeichen, Buchstaben, Ziffern, Leerzeichen und . _ # ( ) + -' };
  if (others.some((o) => o.name.toLowerCase() === name.toLowerCase())) return { error: 'Einen Server mit diesem Namen gibt es schon' };

  let id = existing ? existing.id : cleanText(b.id).toLowerCase();
  // vergeben: Kuerzel aller anderen Server (beim Standardserver auch sein selbst gewaehltes)
  const taken = new Set(others.flatMap((o) => [o.id, o.tag].filter(Boolean)));
  if (!existing) {
    if (!id) id = serverIdFromName(name, taken);
    if (!SERVER_ID_RE.test(id)) return { error: 'Kürzel: 1-24 Zeichen, nur a-z, 0-9 und - (nicht am Anfang/Ende)' };
    if (RESERVED_SERVER_IDS.has(id)) return { error: `Das Kürzel "${id}" ist reserviert` };
    if (taken.has(id)) return { error: 'Dieses Kürzel ist schon vergeben' };
  }

  const host = normalizeHost(b.host !== undefined ? b.host : existing && existing.host);
  const hp = hostProblem(host);
  if (hp) return { error: hp };
  const jp = parsePort(b.javaPort !== undefined ? b.javaPort : existing && existing.javaPort);
  if (jp.error) return { error: `Java-${jp.error}` };
  const bp = parsePort(b.bedrockPort !== undefined ? b.bedrockPort : existing && existing.bedrockPort);
  if (bp.error) return { error: `Bedrock-${bp.error}` };
  if (!jp.value && !bp.value) return { error: 'Mindestens einen Port eintragen (Java und/oder Bedrock)' };
  // Gleicher Server zweimal -> derselbe Account wuerde sich selbst rauswerfen ("anderswo eingeloggt")
  const same = others.find((o) => o.host && o.host.toLowerCase() === host &&
    ((jp.value && o.javaPort === jp.value) || (bp.value && o.bedrockPort === bp.value)));
  if (same) return { error: `Diese Adresse mit diesem Port ist schon als "${same.name}" eingetragen` };

  return {
    value: {
      id,
      name,
      host,
      javaPort: jp.value,
      bedrockPort: bp.value,
      autoChatTemplate: existing ? existing.autoChatTemplate : cleanTemplate(b.autoChatTemplate),
    },
  };
}

// Discord-Kanal fuer den Chat eines Servers (optional): eine Kanal-ID, als Text
const CHANNEL_ID_RE = /^\d{15,22}$/;
function parseChannelId(v) {
  if (v === undefined || v === null) return { value: null };
  if (typeof v !== 'string') return { error: 'Kanal-ID bitte als Text (nur Ziffern)' };
  const t = v.trim();
  if (!t) return { value: null };
  if (!CHANNEL_ID_RE.test(t)) return { error: 'Discord-Kanal-ID: nur Ziffern (15-22), z.B. 1528570358175764512 - in Discord: Rechtsklick auf den Kanal -> "Kanal-ID kopieren"' };
  return { value: t };
}

// Name und Kuerzel des Standardservers aus servers.json (in der Verwaltung geaendert)
function cleanDefaultServerFields(raw) {
  const out = { name: null, tag: null, chatChannelId: null };
  if (!raw || typeof raw !== 'object') return out;
  const ch = parseChannelId(raw.chatChannelId);
  if (ch.value) out.chatChannelId = ch.value;
  const name = cleanText(raw.name);
  if (name && SERVER_NAME_RE.test(name)) out.name = name;
  else if (name) console.warn(`[Server] Name des Standardservers in servers.json ungültig, nehme den aus der .env: ${JSON.stringify(raw.name).slice(0, 60)}`);
  const tag = cleanText(raw.tag).toLowerCase();
  if (tag && SERVER_ID_RE.test(tag) && !RESERVED_SERVER_IDS.has(tag)) out.tag = tag;
  else if (tag) console.warn(`[Server] Kürzel des Standardservers in servers.json ungültig, nehme "standard": ${JSON.stringify(raw.tag).slice(0, 40)}`);
  return out;
}

function loadServerFile() {
  const empty = { defaultTemplate: [], defaultName: null, defaultTag: null, servers: [] };
  for (const file of [SERVERS_FILE, SERVERS_BACKUP_FILE]) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.servers)) continue;
      if (file === SERVERS_BACKUP_FILE) console.warn('[Server] servers.json nicht lesbar - Sicherung wird verwendet!');
      const list = [];
      const def = cleanDefaultServerFields(raw.defaultServer);
      const others = [{ id: DEFAULT_SERVER_ID, tag: def.tag, name: def.name || DASHBOARD_TITLE, host: MC_SERVER_HOST.toLowerCase(), javaPort: MC_SERVER_PORT, bedrockPort: MC_BEDROCK_PORT }];
      for (const entry of raw.servers) {
        if (!entry || typeof entry !== 'object') continue;
        const r = validateServerInput({ ...entry, id: entry && entry.id }, { others: [...others, ...list] });
        if (r.error) {
          console.warn(`[Server] Eintrag in servers.json übersprungen (${r.error}):`, JSON.stringify(entry).slice(0, 200));
          continue;
        }
        if (r.value.id !== cleanText(entry.id).toLowerCase()) {
          console.warn(`[Server] Eintrag ohne gültiges Kürzel übersprungen: ${JSON.stringify(entry).slice(0, 200)}`);
          continue;
        }
        const ch = parseChannelId(entry.chatChannelId);
        if (ch.error) console.warn(`[Server] Chat-Kanal von "${r.value.name}" ungültig, ignoriert: ${JSON.stringify(entry.chatChannelId).slice(0, 40)}`);
        r.value.chatChannelId = ch.value || null;
        list.push(r.value);
      }
      return {
        defaultTemplate: cleanTemplate(raw.defaultServer && raw.defaultServer.autoChatTemplate),
        defaultName: def.name,
        defaultTag: def.tag,
        defaultChatChannelId: def.chatChannelId,
        servers: list.slice(0, MAX_EXTRA_SERVERS),
      };
    } catch (e) {
      console.error(`[Server] Fehler beim Laden von ${path.basename(file)}:`, e.message);
    }
  }
  return empty;
}

function saveServers() {
  const data = JSON.stringify({
    version: 1,
    defaultServer: {
      // Name/Kuerzel nur, wenn in der Verwaltung geaendert (sonst gilt die .env)
      ...(defaultServer.customName ? { name: defaultServer.customName } : {}),
      ...(defaultServer.tag ? { tag: defaultServer.tag } : {}),
      ...(defaultServer.chatChannelId ? { chatChannelId: defaultServer.chatChannelId } : {}),
      autoChatTemplate: defaultServer.autoChatTemplate || [],
    },
    servers: servers.filter((sv) => !sv.isDefault).map((sv) => ({
      id: sv.id,
      name: sv.name,
      host: sv.host,
      javaPort: sv.javaPort,
      bedrockPort: sv.bedrockPort,
      ...(sv.chatChannelId ? { chatChannelId: sv.chatChannelId } : {}),
      autoChatTemplate: sv.autoChatTemplate || [],
    })),
  }, null, 2);
  const tmp = SERVERS_FILE + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, SERVERS_FILE);
  try {
    fs.writeFileSync(SERVERS_BACKUP_FILE, data);
  } catch (e) {
    console.error('[Server] Sicherung servers.backup.json fehlgeschlagen (nicht kritisch):', e.message);
  }
}

backupAccountsBeforeMultiServer();

// ---------- Server und Verbindungen ----------
// Eine Verbindung = ein Account auf einem Server. Alles, was pro Verbindung gilt (Bot, Status,
// Reconnect, Statistik, everJoined, Auto-Chat ...), haengt am Verbindungs-Schluessel:
//  - Standardserver: einfach der Accountname (wie vor der Mehrserver-Version)
//  - weitere Server: "Accountname@serverId"
// Accountnamen enthalten nie ein "@" (siehe ACCOUNT_NAME_RE), der Schluessel ist also eindeutig.
// Der Microsoft-Login (authCacheId) gehoert dem Account und wird von allen seinen
// Verbindungen geteilt; die Warteschlange (eine Verbindung nach der anderen) gilt fuer alle.
// Intern heisst der Standardserver immer "standard" (Schluessel, Chat, Statistik haengen daran).
// Name und Kuerzel fuer Discord ("tag") lassen sich in der Verwaltung aendern; die Adresse und
// die Ports kommen aus der .env.
const DEFAULT_SERVER_ID = 'standard';
const defaultServer = {
  id: DEFAULT_SERVER_ID,
  tag: null,          // selbst gewaehltes Kuerzel (z.B. "clash"), sonst "standard"
  customName: null,   // in der Verwaltung gesetzter Name, sonst DASHBOARD_TITLE / MC_SERVER_HOST
  name: DASHBOARD_TITLE,
  host: MC_SERVER_HOST,
  javaPort: MC_SERVER_PORT,
  bedrockPort: MC_BEDROCK_PORT,
  isDefault: true,
};
// Weitere Server (servers.json) + Auto-Chat-Vorlagen; siehe "Serverliste" weiter unten
const serverFile = loadServerFile();
defaultServer.autoChatTemplate = serverFile.defaultTemplate;
defaultServer.customName = serverFile.defaultName || null;
defaultServer.tag = serverFile.defaultTag || null;
defaultServer.chatChannelId = serverFile.defaultChatChannelId || null;
if (defaultServer.customName) defaultServer.name = defaultServer.customName;
let servers = [defaultServer, ...serverFile.servers];
// Verbindungen zu weiteren Servern: [{ username, server, everJoined, autoChat, ... }]
// (verbindungen.json - aeltere Versionen kennen die Datei nicht und ignorieren sie)
const CONNECTIONS_FILE = path.join(__dirname, 'verbindungen.json');
const CONNECTIONS_BACKUP_FILE = path.join(__dirname, 'verbindungen.backup.json');
let invalidConnections = []; // Eintraege, die gerade nicht passen (bleiben in der Datei erhalten)
let extraConnections = loadExtraConnections();

function connKey(username, serverId) {
  return !serverId || serverId === DEFAULT_SERVER_ID ? username : `${username}@${serverId}`;
}
function connUser(key) {
  const i = String(key).lastIndexOf('@');
  return i > 0 ? key.slice(0, i) : key;
}
function connServerId(key) {
  const i = String(key).lastIndexOf('@');
  return i > 0 ? key.slice(i + 1) : DEFAULT_SERVER_ID;
}
function isDefaultConn(key) {
  return connServerId(key) === DEFAULT_SERVER_ID;
}
function getServer(id) {
  return servers.find((s) => s.id === id) || null;
}
function serverOf(key) {
  return getServer(connServerId(key));
}
function accountOf(key) {
  const u = connUser(key);
  return accounts.find((a) => a.username === u) || null;
}
// Einstellungen genau dieser Verbindung (everJoined, autoChat, preferredChatSource,
// notifyElsewhere, elsewhereNotice). Beim Standardserver stehen sie direkt am Account.
function connSettings(key) {
  if (isDefaultConn(key)) return accountOf(key);
  const u = connUser(key);
  const sid = connServerId(key);
  return extraConnections.find((c) => c.username === u && c.server === sid) || null;
}
function connectionExists(key) {
  return !!(accountOf(key) && serverOf(key) && connSettings(key));
}
function saveConnSettings(key) {
  if (isDefaultConn(key)) saveAccounts();
  else saveExtraConnections();
}
function cleanConnEntry(e) {
  if (!e || typeof e !== 'object') return { error: 'kein Eintrag' };
  const username = typeof e.username === 'string' ? e.username : '';
  const server = typeof e.server === 'string' ? e.server : '';
  if (!accounts.some((a) => a.username === username)) return { error: `Account "${username}" gibt es nicht` };
  const sv = getServer(server);
  if (!sv || sv.isDefault) return { error: `Server "${server}" gibt es nicht` };
  return {
    value: {
      username,
      server,
      everJoined: e.everJoined === true,
      preferredChatSource: e.preferredChatSource === true,
      autoChat: Array.isArray(e.autoChat) ? e.autoChat.map(cleanAutoChatEntry).filter((r) => r.value).map((r) => r.value) : [],
      notifyElsewhere: e.notifyElsewhere !== false,
      elsewhereNotice: e.elsewhereNotice && e.elsewhereNotice.channelId && e.elsewhereNotice.messageId
        ? { channelId: String(e.elsewhereNotice.channelId), messageId: String(e.elsewhereNotice.messageId) }
        : undefined,
      ...(e.stopped === true ? { stopped: true } : {}),
      ...(e.stopped === true && e.stoppedElsewhere === true ? { stoppedElsewhere: true } : {}),
    },
  };
}

function loadExtraConnections() {
  for (const file of [CONNECTIONS_FILE, CONNECTIONS_BACKUP_FILE]) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.connections)) continue;
      if (file === CONNECTIONS_BACKUP_FILE) console.warn('[Server] verbindungen.json nicht lesbar - Sicherung wird verwendet!');
      const list = [];
      invalidConnections = [];
      for (const entry of raw.connections) {
        const r = cleanConnEntry(entry);
        const dup = r.value && list.some((c) => c.username === r.value.username && c.server === r.value.server);
        if (r.error || dup) {
          console.warn(`[Server] Verbindung wird nicht benutzt (${r.error || 'doppelt'}): ${JSON.stringify(entry).slice(0, 200)}`);
          if (!dup) invalidConnections.push(entry);
          continue;
        }
        list.push(r.value);
      }
      return list;
    } catch (e) {
      console.error(`[Server] Fehler beim Laden von ${path.basename(file)}:`, e.message);
    }
  }
  return [];
}

function saveExtraConnections() {
  const data = JSON.stringify({ version: 1, connections: [...extraConnections, ...invalidConnections] }, null, 2);
  const tmp = CONNECTIONS_FILE + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, CONNECTIONS_FILE);
  try {
    fs.writeFileSync(CONNECTIONS_BACKUP_FILE, data);
  } catch (e) {
    console.error('[Server] Sicherung verbindungen.backup.json fehlgeschlagen (nicht kritisch):', e.message);
  }
}

// Anzeigename einer Verbindung fuer Meldungen: "alpha" bzw. "alpha (Lobby)"
function connLabel(key) {
  if (isDefaultConn(key)) return key;
  const sv = serverOf(key);
  return `${connUser(key)} (${sv ? sv.name : connServerId(key)})`;
}
// Warum kann diese Verbindung gerade nicht starten? (null = alles in Ordnung)
function connectionTargetProblem(key) {
  const target = serverOf(key);
  if (!target) return 'Server gibt es nicht mehr';
  if (!target.host) return 'Kein Server eingetragen (MC_SERVER_HOST in der .env)';
  const bedrock = isBedrockAccount(connUser(key));
  if (bedrock && !target.bedrockPort) return 'Server hat keinen Bedrock-Port';
  if (!bedrock && !target.javaPort) return 'Server hat keinen Java-Port';
  if (!target.isDefault && !bedrock && !MULTI_SERVER_JAVA) return 'Java auf weiteren Servern ist ausgeschaltet (MULTI_SERVER_JAVA in der .env)';
  if (!target.isDefault && bedrock && !MULTI_SERVER_BEDROCK) return 'Bedrock auf weiteren Servern ist ausgeschaltet (MULTI_SERVER_BEDROCK in der .env)';
  if (!target.isDefault && bedrock) {
    // Obergrenze (falls sie nachtraeglich gesenkt wurde): die obersten in der Liste duerfen
    const extraBedrock = allConnKeys().filter((k) => !isDefaultConn(k) && isBedrockAccount(connUser(k)));
    if (extraBedrock.indexOf(key) >= MULTI_SERVER_BEDROCK_MAX) return `Über der Obergrenze für Bedrock auf weiteren Servern (MULTI_SERVER_BEDROCK_MAX=${MULTI_SERVER_BEDROCK_MAX})`;
  }
  return null;
}

// Auto-Chat-Vorlage eines Servers als Startwert fuer eine neue Verbindung (Kopie)
function templateFor(serverId) {
  const sv = getServer(serverId);
  return sv && Array.isArray(sv.autoChatTemplate) ? sv.autoChatTemplate.map((e) => ({ ...e })) : [];
}

// Alle Verbindungen eines Accounts, Standardserver zuerst
function connKeysOfAccount(username) {
  return [username, ...extraConnections.filter((c) => c.username === username).map((c) => connKey(username, c.server))];
}
// "Vom Benutzer gestoppt" merken bzw. vergessen. Gestoppte Verbindungen bleiben auch nach einem
// Neustart des Managers aus, bis jemand auf Start drueckt (Dashboard, Discord, Knopf).
// how.elsewhere: nicht vom Benutzer gestoppt, sondern weil der Account anderswo eingeloggt wurde
// (kein Auto-Reconnect). Das zaehlt bei "Alle Accounts wieder online" als fehlend - ein mit dem
// Stop-Knopf gestoppter Account zaehlt dagegen nicht mit, solange er gestoppt ist. Wird ein
// gestoppter Account wieder gestartet, kommt die Meldung, sobald alle da sind.
function setUserStopped(key, stopped, how = {}) {
  const cs = connectionExists(key) ? connSettings(key) : null;
  if (!cs) return;
  const elsewhere = !!(stopped && how.elsewhere);
  if (stopped ? cs.stopped === true && !!cs.stoppedElsewhere === elsewhere : !cs.stopped) return; // schon so
  if (stopped) {
    cs.stopped = true;
    if (elsewhere) cs.stoppedElsewhere = true;
    else delete cs.stoppedElsewhere;
  } else {
    delete cs.stopped;
    delete cs.stoppedElsewhere;
    // Wieder gestartet: sobald alle da sind, kommt "Alle Accounts wieder online" (immer - nach
    // einem Neustart des Managers fasst das stattdessen die Start-Meldung zusammen)
    markNotableOutage(connServerId(key));
  }
  saveConnSettings(key);
  scheduleAllOnlineCheck(); // zaehlt jetzt anders bei "Alle Accounts online" -> gleich neu bewerten
}
let allOnlineCheckPending = false;
function scheduleAllOnlineCheck() {
  if (allOnlineCheckPending) return;
  allOnlineCheckPending = true;
  setTimeout(() => {
    allOnlineCheckPending = false;
    checkAllOnlineMessages();
  }, 0);
}
// Mit dem Stop-Knopf / !stop gestoppt (zaehlt bei "Alle Accounts online" nicht mit)
function isUserStopped(key) {
  const cs = connSettings(key) || {};
  return !!cs.stopped && !cs.stoppedElsewhere;
}
// Wegen "anderswo eingeloggt" aus (startet nicht von selbst, gilt aber als Ausfall)
function isStoppedElsewhere(key) {
  const cs = connSettings(key) || {};
  return !!cs.stopped && !!cs.stoppedElsewhere;
}
// Vom Benutzer gestoppt: stoppen und merken
function stopByUser(key) {
  stopBot(key);
  setUserStopped(key, true);
}

// Alle Verbindungen in der Reihenfolge der Account-Liste (oben nach unten)
function allConnKeys() {
  return accounts.flatMap((a) => connKeysOfAccount(a.username));
}

const bots = {}; // Verbindung -> { bot, status, hideTimer, manualStop }
const reconnectTimers = {}; // Verbindung -> Timeout (Verzoegerung vor einem Reconnect-Versuch)
const reconnectFailCount = {}; // Verbindung -> Anzahl aufeinanderfolgender Fehlschlaege

// Bedrock-Schutz gegen Dauer-Neuverbindungen (Erklaerung bei bedrockRetryAfterFailure / im close-Handler)
const BEDROCK_PAUSE_AFTER_FAILS = Math.max(2, parseInt(process.env.MC_BEDROCK_PAUSE_AFTER_FAILS || '5', 10) || 5);
const BEDROCK_PAUSE_MS = Math.max(1, parseInt(process.env.MC_BEDROCK_PAUSE_MIN || '15', 10) || 15) * 60 * 1000;
// Pro Server: ein Server, der gerade keine Bedrock-Verbindungen annimmt, pausiert nur SEINE
// Bedrock-Accounts. fails = Fehlschlaege vor dem Spawn seit dem letzten Spawn auf diesem Server.
const bedrockPauses = {}; // serverId -> { until, timer, waiting: Set, probe, fails, unreachableNoticeAt }
function bpOf(serverId) {
  const sid = serverId || DEFAULT_SERVER_ID;
  return bedrockPauses[sid] || (bedrockPauses[sid] = { until: 0, timer: null, waiting: new Set(), probe: null, fails: 0, unreachableNoticeAt: 0 });
}
// Pause-Zustand der Verbindung (ueber ihren Server)
function bpFor(key) {
  return bpOf(connServerId(key));
}
// Verbindungen, die kurz nach dem Spawn wieder abbrechen: ab 3 in Folge laengere Pause
const SHORT_SESSION_MS = 5 * 60 * 1000;
const shortSessionCount = {}; // username -> Anzahl Verbindungen hintereinander, die kuerzer als 5 min hielten

// Berechnet Wartezeit mit exponentiellem Backoff:
// 1. Fehlschlag: 10s, 2.: 30s, 3.: 60s, 4.: 2min, 5.+: 5min (Maximum)
function getBackoffDelay(username) {
  const fails = reconnectFailCount[username] || 0;
  const delays = [10, 30, 60, 120, 300]; // Sekunden
  return (delays[Math.min(fails, delays.length - 1)] || 300) * 1000;
}
const RECONNECT_DELAY_MS = 10 * 1000; // 10 Sekunden

// ---------- Vor dem Reconnect: steht der Account noch in der Spielerliste? (nur Java) ----------
// Loggt sich jemand mit einem Account selbst ein, kickt der Server normalerweise den Bot mit
// "duplicate_login" - dann gibt es ohnehin keinen Auto-Reconnect. Manchmal kommt die Meldung aber
// nicht an (die Verbindung wird hart zurueckgesetzt, "read ECONNRESET"). Ohne Meldung verband
// sich der Bot nach 10 s neu und warf den Spieler wieder raus.
// Deshalb: Endet eine Verbindung OHNE Kick-Meldung, schaut der Account kurz bevor er wieder dran
// ist in die Spielerliste (Tab-Liste) der anderen Java-Bots auf demselben Server:
//  - nicht drin (oder kein anderer Bot zum Nachsehen da) -> Reconnect wie bisher
//  - gerade NEU dazugekommen -> jemand hat sich eingeloggt -> wie "anderswo eingeloggt"
//  - noch drin, aber nicht neu (der Server hat den alten Eintrag evtl. noch nicht entfernt) ->
//    warten und alle paar Sekunden nachsehen; verschwindet er, Reconnect; steht er nach einer
//    Minute immer noch drin -> wie "anderswo eingeloggt"
// Abschalten: MC_ELSEWHERE_TABLIST=0
const ELSEWHERE_TABLIST = process.env.MC_ELSEWHERE_TABLIST !== '0';
const TABLIST_CONFIRM_MS = 60 * 1000;   // so lange nach dem Abbruch darf ein alter Eintrag stehen bleiben
const TABLIST_POLL_MS = 2500;           // Abstand der Blicke in die Liste, waehrend der Account wartet
const TABLIST_SETTLE_MS = 10 * 1000;    // Liste eines Beobachters gilt erst so lange nach SEINEM Login (vorher ist jeder "neu")
const TABLIST_LOOKBACK_MS = 5 * 1000;   // "neu dazugekommen" zaehlt ab so kurz VOR dem Abbruch (Pakete koennen sich ueberholen)
const recentTabListJoins = new Map();   // "<Server>|n:<name>" bzw. "<Server>|u:<uuid>" -> Zeitpunkt

// ---------- Sequentieller Start/Reconnect ----------
// Egal ob "Alle starten", Autostart nach einem Neustart, oder alle Accounts wurden
// gleichzeitig vom Server gekickt: es wird IMMER strikt einer nach dem anderen abgearbeitet,
// in der Reihenfolge der Account-Liste (oben nach unten):
//   1. Account 1 versucht sich zu verbinden.
//      - Klappt es nicht -> nach 60 s wird GENAU DERSELBE Account nochmal versucht (nicht der naechste).
//        Er behaelt so lange seinen Platz: in der Zwischenzeit klopft KEIN anderer Account an.
//      - Klappt es -> erst wenn er 10 s nach dem Login noch online ist, ist der naechste dran.
//        Fliegt er vorher wieder raus (z.B. "Wartungsarbeiten" waehrend eines Neustarts), zaehlt das
//        als Fehlschlag: nach 60 s nochmal derselbe.
//   Zwischen zwei Verbindungsversuchen liegen immer mindestens CONNECT_MIN_GAP_MS (Paper drosselt
//   standardmaessig Verbindungen derselben IP, die weniger als 4 s auseinander liegen: "Connection
//   throttled! Please wait before reconnecting.").
//   Sicherheitsventil: Scheitert derselbe Java-Account QUEUE_HOLD_MAX_FAILS-mal hintereinander, laesst
//   er den anderen wartenden Accounts den Vortritt (sonst wuerde ein kaputter Account alle blockieren).
//   Bedrock-Accounts warten nach einem Fehlschlag ausserhalb der Warteschlange (steigende Pausen, siehe
//   bedrockRetryAfterFailure) - sie laufen ueber Geyser und sollen Java-Accounts nicht aufhalten.
// Es ist also nie mehr als EIN Account gleichzeitig "am Verbinden", was die 429-Fehler
// durch gleichzeitige Microsoft/Xbox-Logins und die Drosselung durch den Server verhindert.
//
// Wichtig: Wer "als naechstes dran ist" wird IMMER frisch aus der echten Account-Liste (oben
// nach unten) ermittelt, NICHT danach, in welcher Reihenfolge Accounts zufaellig (je nach
// Netzwerk-Timing der Kick-Events) eingereiht wurden. Ein Set speichert nur WER wartet, die
// tatsaechliche Reihenfolge kommt immer aus accounts.find(...).
let pendingReconnectSet = new Set(); // Usernamen, die auf ihren naechsten Verbindungsversuch warten
let currentlyProcessing = null; // Username, der gerade versucht sich zu verbinden (oder null)
let sequentialWatchdogTimer = null;
const SEQUENTIAL_STEP_DELAY_MS = 10 * 1000; // Pause nach einem ERFOLGREICHEN Login, bevor der naechste startet
const SEQUENTIAL_RETRY_DELAY_MS = 60 * 1000; // Pause nach einem FEHLGESCHLAGENEN Versuch, bevor derselbe Account nochmal versucht wird
const SEQUENTIAL_WATCHDOG_MS = 45 * 1000; // Sicherheitsnetz, falls mal weder login noch end kommt (haengender Login-Versuch)
const CONNECT_MIN_GAP_MS = Math.max(0, parseFloat(process.env.MC_CONNECT_MIN_GAP_S || '5') || 0) * 1000; // Mindestabstand zwischen zwei Verbindungsversuchen
const QUEUE_HOLD_MAX_FAILS = Math.max(1, parseInt(process.env.MC_QUEUE_HOLD_MAX_FAILS || '10', 10) || 10);
let lastConnectAttemptAt = 0;
const manualWaiting = new Set(); // selbst gestartet, wartet auf einen anderen, der gerade verbindet
let slotWaitingFor = null; // Inhaber des Platzes sitzt nur seine 60 s nach einem Fehlschlag ab (verbindet gerade nicht) // Start des letzten Verbindungsversuchs (fuer CONNECT_MIN_GAP_MS)
let connectGapTimer = null;
let sequentialSettleTimer = null; // laeuft nach einem Login: erst danach ist der naechste dran
const queueFails = {}; // Verbindung -> Fehlschlaege hintereinander, waehrend sie den Platz in der Warteschlange hatte
const queueDeferred = new Set(); // Verbindungen, die nach zu vielen Fehlschlaegen den anderen den Vortritt lassen
// Der Account, der gerade den Platz hat, ist wirklich online (bzw. hat ihn sonst sauber abgegeben)
function sequentialSucceeded(username) {
  delete queueFails[username];
  queueDeferred.delete(username);
}
// Sicherheitsnetz pro Java-Account (unabhaengig von der Warteschlange): so lange darf ein Verbindungsversuch
// ohne Login dauern, bevor er abgebrochen und neu gestartet wird. Die Zeit, in der ein Login-Code offen ist,
// zaehlt nicht mit (darauf wartet ein Mensch).
const JAVA_CONNECT_GUARD_MS = Math.max(1, parseFloat(process.env.MC_JAVA_CONNECT_TIMEOUT_MIN) || 3) * 60 * 1000;
// Microsoft-Login-Codes: Ein Code gilt so lange, wie Microsoft es vorgibt (meist 15 Minuten).
// Laeuft er ab, fordert die Login-Bibliothek selbst einen neuen an. Bleiben MSA_MAX_CODES Codes
// hintereinander unbenutzt, wird der Login fuer diesen Account pausiert (bis jemand auf Start
// drueckt), statt endlos weiter neue Codes zu schicken.
const MSA_MAX_CODES = 4;
const MSA_CODE_GRACE_MS = parseInt(process.env.MSA_CODE_GRACE_MS || '30000', 10); // Puffer nach Ablauf eines Codes
// Der Microsoft-Login gehoert dem ACCOUNT (alle seine Verbindungen teilen sich den Login-Cache):
// Zaehler und Pause gelten deshalb pro Account, die Discord-Nachricht pro Verbindung.
// Waehrend eine Verbindung auf die Code-Eingabe wartet, warten die anderen Verbindungen
// desselben Accounts in der Warteschlange - nie zwei Logins fuer denselben Cache gleichzeitig.
const msaCodeCount = {};      // Account -> Anzahl gezeigter Codes seit dem letzten Login/Start
const msaPaused = new Set();  // Accounts, deren Login wegen unbenutzter Codes pausiert ist
const msaCodeMessages = {};   // Verbindung -> { msg, label }: Discord-Nachricht mit dem aktuellen Code

// Wartet gerade eine ANDERE Verbindung desselben Accounts auf die Code-Eingabe?
function loginBusySibling(key) {
  for (const k of connKeysOfAccount(connUser(key))) {
    if (k === key) continue;
    const st = bots[k];
    if (st && st.bot && st.msaTimer) return k;
  }
  return null;
}
// Andere Verbindungen desselben Accounts, die in der Warteschlange warten, wieder anstossen
function wakeLoginSiblings(key) {
  const waiting = connKeysOfAccount(connUser(key)).some((k) => k !== key && pendingReconnectSet.has(k));
  if (waiting) setTimeout(() => advanceSequentialQueue(), SEQUENTIAL_STEP_DELAY_MS);
}

// opts.manual: jemand hat auf Start gedrueckt (Webseite, Discord) - auch waehrend einer Bedrock-Pause
// opts.probe:  der eine Probe-Versuch am Ende einer Bedrock-Pause
function requestBotStart(username, opts = {}) {
  if (opts.manual) {
    setUserStopped(username, false);
    // Wer selbst auf Start drueckt: normaler Platz in der Reihenfolge, und ein Kick ist wieder eine Meldung wert
    queueDeferred.delete(username);
    delete queueFails[username];
    delete kickNotifyThrottle[username];
  }
  // Wer selbst auf Start drueckt, will ihn jetzt - kein Warten auf die Spielerliste mehr
  if (opts.manual && bots[username] && bots[username].tabCheck) {
    bots[username].tabCheck = null;
    if (reconnectTimers[username] && !bots[username].bot) { clearTimeout(reconnectTimers[username]); delete reconnectTimers[username]; }
  }
  // Wer einen pausierten Login (zu viele unbenutzte Codes) wieder startet, faengt neu an zu zaehlen.
  // Automatische Starts (z.B. einer anderen Verbindung desselben Accounts) heben die Pause nicht auf.
  const msaAccount = connUser(username);
  if (msaPaused.has(msaAccount)) {
    if (opts.manual || isDefaultConn(username) && connKeysOfAccount(msaAccount).length === 1) {
      msaPaused.delete(msaAccount);
      msaCodeCount[msaAccount] = 0;
    } else {
      if (bots[username] && !bots[username].bot) {
        bots[username].status = 'Login nötig – Start drücken';
        bots[username].msaSkipped = true;
        broadcastAccountList();
      }
      return;
    }
  }
  if (bots[username]) bots[username].msaSkipped = false;
  if (bots[username] && bots[username].bot) return; // laeuft schon
  if (bots[username] && bots[username].pendingStart) return; // Bedrock: wartet gerade auf die Transport-Wahl
  if (currentlyProcessing === username) {
    // wird gerade schon versucht - wartet er nur auf seinen naechsten Versuch und jemand drueckt
    // Start, dann jetzt gleich (mit Mindestabstand) statt erst nach Ablauf der Wartezeit
    if (opts.manual && reconnectTimers[username] && !(bots[username] && bots[username].bot)) {
      clearTimeout(reconnectTimers[username]);
      delete reconnectTimers[username];
      attemptSequentialStart(username);
    }
    return;
  }
  const targetProblem = connectionTargetProblem(username);
  if (targetProblem) {
    console.warn(`[Server] ${username} startet nicht: ${targetProblem}`);
    if (bots[username] && !bots[username].bot) {
      bots[username].status = targetProblem;
      broadcastAccountList();
    }
    return;
  }
  // Wer/was startet? Steht spaeter in der aktualisierten "anderswo eingeloggt"-Meldung
  if (opts.source) startSources[username] = opts.source;
  else delete startSources[username];
  if (isBedrockAccount(username)) {
    if (opts.manual) {
      bpFor(username).waiting.delete(username);
      if (reconnectTimers[username]) { clearTimeout(reconnectTimers[username]); delete reconnectTimers[username]; }
      if (shortSessionCount[username]) shortSessionCount[username] = 0; // Start-Klick hebt die Kurzverbindungs-Pause auf
    } else if (!opts.probe && bedrockPauseActive(connServerId(username))) {
      parkBedrockAccount(username); // waehrend der Bedrock-Pause nicht anklopfen
      return;
    }
  }
  // Wer selbst auf Start drueckt, muss nicht warten, nur weil ein anderer Account gerade seine 60 s
  // nach einem Fehlschlag absitzt - in der Zeit verbindet sich ja keiner. Der Mindestabstand gilt
  // trotzdem; der andere stellt sich nach seiner Wartezeit wieder an.
  if (opts.manual && currentlyProcessing && currentlyProcessing !== username && slotWaitingFor === currentlyProcessing &&
      !loginBusySibling(username)) {
    const waiting = currentlyProcessing;
    logChat(username, `--- Start gedrueckt: verbindet jetzt (${connLabel(waiting)} wartet noch auf seinen naechsten Versuch) ---`);
    pendingReconnectSet.delete(username);
    currentlyProcessing = null;
    attemptSequentialStart(username);
    return;
  }
  pendingReconnectSet.add(username);
  if (opts.manual) manualWaiting.add(username);
  // Status sofort auf "Warteschlange" setzen damit es auf der Webseite sichtbar ist
  if (bots[username] && bots[username].status !== 'online') {
    bots[username].status = 'Warteschlange...';
    broadcastAccountList();
  }
  advanceSequentialQueue();
}

// Ein gemeinsamer Timer fuer ALLE Accounts, die (fast) gleichzeitig rausgeflogen sind.
// Dadurch werden bei einem Server-Neustart erst alle Kicks gesammelt und danach strikt in
// Listenreihenfolge (oben nach unten) abgearbeitet - statt dass der Account zuerst startet,
// dessen individueller Timer zufaellig als Erster ablief.
let groupedReconnectTimer = null;

function scheduleGroupedReconnect(username) {
  if (bots[username] && bots[username].bot) return; // laeuft schon wieder
  if (currentlyProcessing === username) return;
  pendingReconnectSet.add(username);
  // Status auf "Warteschlange" setzen damit es auf der Webseite sichtbar ist
  if (bots[username]) {
    bots[username].status = 'Warteschlange...';
    broadcastAccountList();
  }

  if (groupedReconnectTimer) return; // Timer laeuft schon - dieser Account faehrt einfach mit
  groupedReconnectTimer = setTimeout(() => {
    groupedReconnectTimer = null;
    advanceSequentialQueue();
  }, RECONNECT_DELAY_MS);
}

function advanceSequentialQueue() {
  if (currentlyProcessing) return; // es ist schon jemand dran
  if (pendingReconnectSet.size === 0) return;
  // Mindestabstand zum letzten Verbindungsversuch (siehe CONNECT_MIN_GAP_MS)
  const gapLeft = lastConnectAttemptAt + CONNECT_MIN_GAP_MS - Date.now();
  if (gapLeft > 0) {
    if (!connectGapTimer) connectGapTimer = setTimeout(() => { connectGapTimer = null; advanceSequentialQueue(); }, gapLeft);
    return;
  }

  // IMMER von oben nach unten durch die echte Account-Liste gehen und den ersten warteneden
  // Account nehmen - so ist die Reihenfolge garantiert, egal wann wer eingereiht wurde.
  const allKeys = allConnKeys();
  for (const k of pendingReconnectSet) {
    if (!allKeys.includes(k)) pendingReconnectSet.delete(k); // Karteileichen (z.B. geloeschte Accounts)
  }
  for (const k of queueDeferred) if (!allKeys.includes(k)) queueDeferred.delete(k);
  // Wer nach zu vielen Fehlschlaegen den Vortritt laesst, kommt erst nach den anderen dran
  const keys = allKeys.filter((k) => !queueDeferred.has(k)).concat(allKeys.filter((k) => queueDeferred.has(k)));
  let nextKey = null;
  for (const k of keys) {
    if (!pendingReconnectSet.has(k)) continue;
    if (msaPaused.has(connUser(k))) {
      // Login dieses Accounts ist pausiert (zu viele unbenutzte Codes) -> nicht anklopfen
      pendingReconnectSet.delete(k);
      if (bots[k] && !bots[k].bot) {
        bots[k].status = 'Login nötig – Start drücken';
        bots[k].msaSkipped = true;
        broadcastAccountList();
      }
      continue;
    }
    const busy = loginBusySibling(k);
    if (busy) {
      if (bots[k] && !bots[k].bot && !/^Wartet auf den Microsoft-Login/.test(bots[k].status)) {
        bots[k].status = `Wartet auf den Microsoft-Login (${connLabel(busy)})`;
        broadcastAccountList();
      }
      continue;
    }
    nextKey = k;
    break;
  }
  if (!nextKey) return;

  const username = nextKey;
  pendingReconnectSet.delete(username);
  if (bots[username] && bots[username].bot) {
    advanceSequentialQueue();
    return;
  }
  // Verbindung endete ohne Kick-Meldung: erst in die Spielerliste schauen (siehe ELSEWHERE_TABLIST)
  if (holdForTabList(username)) {
    advanceSequentialQueue();
    return;
  }

  attemptSequentialStart(username);
}

// ---------- Spielerliste der anderen Bots (siehe ELSEWHERE_TABLIST) ----------
function normUuid(u) {
  const s = String(u || '').replace(/-/g, '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(s) ? s : null;
}
function tabListKeys(name, uuid) {
  const out = [];
  if (typeof name === 'string' && name) out.push(`n:${name.toLowerCase()}`);
  const u = normUuid(uuid);
  if (u) out.push(`u:${u}`);
  return out;
}
// Ein Beobachter-Bot hat jemanden neu in seiner Liste (seine eigene Liste ist schon eingeschwungen)
function noteTabListJoin(serverId, player) {
  if (!player) return;
  const now = Date.now();
  for (const k of tabListKeys(player.username, player.uuid)) recentTabListJoins.set(`${serverId}|${k}`, now);
  if (recentTabListJoins.size > 500) {
    for (const [k, at] of recentTabListJoins) if (now - at > 10 * 60 * 1000) recentTabListJoins.delete(k);
  }
}
function tabListJoinedSince(serverId, who, since) {
  return tabListKeys(who.name, who.uuid).some((k) => (recentTabListJoins.get(`${serverId}|${k}`) || 0) >= since);
}
// Andere Java-Bots, die gerade auf demselben Server online sind
function tabListObservers(username) {
  const sid = connServerId(username);
  const out = [];
  for (const k of allConnKeys()) {
    if (k === username || isBedrockAccount(k) || connServerId(k) !== sid) continue;
    const st = bots[k];
    if (st && st.bot && st.status === 'online' && st.bot.players && typeof st.bot.players === 'object') out.push(st);
  }
  return out;
}
function tabListHas(observers, who) {
  const name = who.name ? who.name.toLowerCase() : null;
  const uuid = normUuid(who.uuid);
  for (const st of observers) {
    for (const p of Object.values(st.bot.players)) {
      if (!p) continue;
      if (uuid && normUuid(p.uuid) === uuid) return true;
      if (name && typeof p.username === 'string' && p.username.toLowerCase() === name) return true;
    }
  }
  return false;
}
// 'free' (nicht drin / niemand zum Nachsehen), 'new' (gerade neu dazugekommen) oder 'present'
function tabListVerdict(username, chk) {
  const observers = tabListObservers(username);
  if (!observers.length || !tabListHas(observers, chk)) return 'free';
  if (tabListJoinedSince(connServerId(username), chk, chk.joinSince)) return 'new';
  return 'present';
}
// Wird aufgerufen, wenn der Account in der Warteschlange dran waere. true = (noch) nicht starten.
function holdForTabList(username) {
  const st = bots[username];
  const chk = st && st.tabCheck;
  if (!chk) return false;
  const verdict = tabListVerdict(username, chk);
  if (verdict === 'free') { st.tabCheck = null; return false; }
  if (verdict === 'new') { stopElsewhereByTabList(username, chk, 'gerade neu dazugekommen'); return true; }
  logChat(username, `--- ${chk.name} steht noch in der Spielerliste der anderen Bots - Reconnect wartet (vielleicht ist der Account woanders eingeloggt) ---`);
  st.status = 'Noch in der Spielerliste – Reconnect wartet...';
  broadcastAccountList();
  scheduleTabListLook(username, chk);
  return true;
}
function scheduleTabListLook(username, chk) {
  if (reconnectTimers[username]) clearTimeout(reconnectTimers[username]);
  reconnectTimers[username] = setTimeout(() => {
    delete reconnectTimers[username];
    const st = bots[username];
    if (!st || st.tabCheck !== chk || st.bot || st.manualStop || !connectionExists(username)) return;
    const verdict = tabListVerdict(username, chk);
    if (verdict === 'new') { stopElsewhereByTabList(username, chk, 'gerade neu dazugekommen'); return; }
    if (verdict === 'present' && Date.now() - chk.endedAt >= TABLIST_CONFIRM_MS) {
      stopElsewhereByTabList(username, chk, `steht seit ${Math.round((Date.now() - chk.endedAt) / 1000)} s nach dem Abbruch noch drin`);
      return;
    }
    if (verdict === 'present') { scheduleTabListLook(username, chk); return; }
    // Nicht mehr drin: wieder in die Warteschlange (dort wird beim Drankommen nochmal geschaut)
    logChat(username, `--- ${chk.name} ist nicht mehr in der Spielerliste - Reconnect ---`);
    pendingReconnectSet.add(username);
    st.status = 'Warteschlange...';
    broadcastAccountList();
    advanceSequentialQueue();
  }, TABLIST_POLL_MS);
}
// Laut Spielerliste ist jemand mit dem Account eingeloggt -> wie beim Kick "duplicate_login"
function stopElsewhereByTabList(username, chk, detail) {
  const st = bots[username];
  if (st) {
    st.tabCheck = null;
    st.status = 'gestoppt';
  }
  if (reconnectTimers[username]) { clearTimeout(reconnectTimers[username]); delete reconnectTimers[username]; }
  pendingReconnectSet.delete(username);
  markLoggedInElsewhere(username,
    `--- ${chk.name} ist laut Spielerliste der anderen Bots auf dem Server (${detail}) - Account scheint anderswo eingeloggt zu sein, kein Auto-Reconnect (bitte manuell auf Start druecken, wenn du fertig bist) ---`);
  broadcastAccountList();
}

function forceKillBot(username) {
  const state = bots[username];
  if (state) state.pendingStart = null; // ein Bedrock-Start, der noch auf die Transport-Wahl wartet, entfaellt
  if (state && state.msaTimer) {
    clearTimeout(state.msaTimer);
    state.msaTimer = null;
  }
  if (state && state.boat) state.boat.stop();
  if (state && state.bot) {
    const oldBot = state.bot;
    // Zuerst abkoppeln: Der end/close-Handler soll den abgeschossenen Bot ignorieren - auch wenn
    // ein Client 'close' noch waehrend close() selbst meldet (sonst plant er einen neuen Versuch)
    state.bot = null;
    try {
      if (typeof oldBot.quit === 'function') oldBot.quit('Erzwungener Abbruch');
      else if (typeof oldBot.close === 'function') oldBot.close(); // Bedrock-Client
      else if (typeof oldBot.end === 'function') oldBot.end();
      else if (oldBot._client && typeof oldBot._client.end === 'function') oldBot._client.end();
    } catch (e) {
      console.error(`Fehler beim erzwungenen Abbruch von ${username}:`, e.message);
    }
    neutralizeLoginAttempt(username, oldBot);
    // Der end/close-Handler ignoriert den abgeschossenen Bot (state.bot ist null) - die
    // Online-Zeit muss deshalb hier enden, sonst zaehlt ein gestoppter Account weiter
    markOffline(username);
  }
}

// Sorgt dafuer, dass ein abgebrochener Verbindungsversuch wirklich tot ist. Die Microsoft-
// Anmeldung laeuft in den Bibliotheken unabhaengig vom Bot weiter. Ohne das hier hat ein
// abgebrochener Versuch noch bis zu einer Stunde lang neue Login-Codes angefordert (die in
// Discord landeten, auch wenn der Account laengst eingeloggt war) und sich nach einer spaeten
// Code-Eingabe sogar unsichtbar mit dem Server verbunden.
function neutralizeLoginAttempt(username, botObj) {
  if (!botObj) return;
  try {
    if (isBedrockAccount(username)) {
      // bedrock-protocol verbindet erst nach 'connect_allowed' bzw. nach der Anmeldung ('session')
      if (typeof botObj.removeAllListeners === 'function') {
        botObj.removeAllListeners('connect_allowed');
        botObj.removeAllListeners('session');
      }
      return;
    }
    const client = botObj._client;
    if (!client) return;
    const msa = client.authflow && client.authflow.msa;
    if (msa) {
      msa.polling = false; // laufendes Warten auf die Code-Eingabe beenden
      msa.authDeviceCode = async () => { throw new Error('Login-Versuch wurde abgebrochen'); };
    }
    // Falls die Anmeldung trotzdem noch durchgeht: keine Verbindung mehr aufbauen
    client.setSocket = (socket) => {
      try { socket.destroy(); } catch (_) { /* egal */ }
    };
  } catch (e) {
    console.error(`Fehler beim Abklemmen eines alten Login-Versuchs von ${username}:`, e.message);
  }
}

// ---------- Microsoft-Login-Codes ----------
// Wird von der Login-Bibliothek aufgerufen, wenn fuer einen Account ein Code eingegeben werden
// muss. "attempt" gehoert zu genau EINEM Verbindungsversuch (attempt.ref = Bot/Client-Objekt).
function handleMsaCode(username, attempt, data, label) {
  const state = bots[username];
  // Codes aus einem bereits abgebrochenen Versuch oder fuer einen inzwischen eingeloggten
  // Account werden verworfen.
  if (!state || (attempt.ref && state.bot !== attempt.ref) || state.status === 'online') {
    console.log(`[${username}] Microsoft-Code ${data.user_code} aus einem alten Login-Versuch verworfen`);
    return;
  }
  const msaAccount = connUser(username);
  msaCodeCount[msaAccount] = (msaCodeCount[msaAccount] || 0) + 1;
  const lifetimeSec = Number(data.expires_in) > 0 ? Number(data.expires_in) : 900;
  const expiresAt = Date.now() + lifetimeSec * 1000;
  console.log(`[${username}] Microsoft-Login noetig: ${data.user_code} auf ${msaDirectLink(data)} (Code ${msaCodeCount[msaAccount]}/${MSA_MAX_CODES}, gueltig ${Math.round(lifetimeSec / 60)} Min.)`);

  state.status = 'Login nötig (Code eingeben)';
  broadcastAccountList();
  io.emit('msa-code', {
    username,
    label: connLabel(username),
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    directUri: msaDirectLink(data),
    message: data.message,
  });
  queueMsaDiscord(username, () => announceMsaCode(username, label, data, expiresAt));

  // Das Warten auf die Code-Eingabe blockiert die Warteschlange nicht mehr: die anderen
  // Accounts verbinden sich in der Zwischenzeit ganz normal.
  if (currentlyProcessing === username) {
    if (sequentialWatchdogTimer) {
      clearTimeout(sequentialWatchdogTimer);
      sequentialWatchdogTimer = null;
    }
    currentlyProcessing = null;
    setTimeout(() => advanceSequentialQueue(), SEQUENTIAL_STEP_DELAY_MS);
  }

  // Eigene Frist fuer GENAU diesen Code: so lange, wie Microsoft ihn gelten laesst (+ Puffer).
  // Vorher wurde der Versuch schon nach 10 Minuten abgebrochen, obwohl der Code noch 5 Minuten
  // gueltig war - wer ihn dann noch eingab, bekam trotzdem einen neuen.
  if (state.msaTimer) clearTimeout(state.msaTimer);
  const ref = attempt.ref;
  state.msaTimer = setTimeout(() => msaCodeExpired(username, ref), lifetimeSec * 1000 + MSA_CODE_GRACE_MS);
}

function msaCodeExpired(username, ref) {
  const state = bots[username];
  if (!state || state.bot !== ref || state.status === 'online') return;
  state.msaTimer = null;
  io.emit('msa-code-clear', { username });
  forceKillBot(username);
  if ((msaCodeCount[connUser(username)] || 0) >= MSA_MAX_CODES) {
    msaPaused.add(connUser(username));
    state.status = 'Login nötig – Start drücken';
    state.msaSkipped = true;
    broadcastAccountList();
    wakeLoginSiblings(username); // wartende Verbindungen desselben Accounts sehen jetzt die Pause
    logChat(username, `--- ${MSA_MAX_CODES} Login-Codes nicht eingegeben, Login pausiert (zum Fortsetzen auf Start druecken) ---`);
    updateMsaCodeMessage(username, 'paused');
    return;
  }
  updateMsaCodeMessage(username, 'expired');
  logChat(username, '--- Login-Code abgelaufen, neuer Versuch ---');
  requestBotStart(username);
}

// Microsoft hat die Anmeldung nach der Code-Eingabe abgelehnt (z.B. "user interaction is
// required"). Ein neuer Code hilft dann meist nicht - erst muss jemand das Konto pruefen. Deshalb:
// Login pausieren, verstaendlich melden, Start drueckt man, wenn das Konto in Ordnung ist.
function msaLoginRejected(username, ref, err) {
  const st = bots[username];
  if (!st || st.bot !== ref) return;
  const reason = String((err && err.message) || '').replace(/^Microsoft hat die Anmeldung abgelehnt\s*/, '').split('\n')[0].slice(0, 300);
  console.warn(`[${username}] Microsoft hat die Anmeldung abgelehnt ${reason}`);
  io.emit('msa-code-clear', { username });
  forceKillBot(username);
  msaPaused.add(connUser(username));
  st.msaSkipped = true;
  st.status = 'Microsoft lehnt Login ab – Konto prüfen';
  if (currentlyProcessing === username) {
    if (sequentialWatchdogTimer) { clearTimeout(sequentialWatchdogTimer); sequentialWatchdogTimer = null; }
    currentlyProcessing = null;
    setTimeout(() => advanceSequentialQueue(), SEQUENTIAL_STEP_DELAY_MS);
  }
  logChat(username, `--- Microsoft hat die Anmeldung abgelehnt ${reason} ---`);
  logChat(username, '--- Bitte das Microsoft-Konto prüfen (auf account.microsoft.com anmelden, offene Abfragen bestätigen, ggf. Zwei-Schritt-Verifizierung einschalten), dann Start drücken ---');
  updateMsaCodeMessage(username, 'rejected', reason);
  broadcastAccountList();
  wakeLoginSiblings(username);
}

// Microsoft-Login ist durch (Code eingegeben), die Verbindung zum Server baut sich aber noch auf.
// Ohne das stand bis zum Spawn weiter "Login nötig (Code eingeben)" - bei Bedrock (NetherNet)
// dauert das manchmal lange oder klappt gar nicht, dann sah es aus, als hätte der Code nicht geklappt.
function msaAuthDone(username, ref) {
  const st = bots[username];
  if (!st || st.bot !== ref) return;
  const waitedForCode = st.status === 'Login nötig (Code eingeben)';
  if (!waitedForCode && !st.msaTimer && !msaCodeMessages[username]) return; // es war kein Code offen
  if (waitedForCode) st.status = 'verbinde...';
  io.emit('msa-code-clear', { username });
  msaLoginSucceeded(username);
  logChat(username, '--- Microsoft-Login erfolgreich, verbinde mit dem Server ---');
  broadcastAccountList();
}

function msaLoginSucceeded(username) {
  const state = bots[username];
  if (state && state.msaTimer) {
    clearTimeout(state.msaTimer);
    state.msaTimer = null;
  }
  const msaAccount = connUser(username);
  if (msaCodeMessages[username]) updateMsaCodeMessage(username, 'ok');
  msaCodeCount[msaAccount] = 0;
  msaPaused.delete(msaAccount);
  // Andere Verbindungen desselben Accounts, die wegen des Logins warten mussten, duerfen jetzt
  for (const k of connKeysOfAccount(msaAccount)) {
    if (k !== username && bots[k] && bots[k].msaSkipped && !bots[k].manualStop) requestBotStart(k);
  }
  wakeLoginSiblings(username);
}

// Discord-Nachrichten zu Login-Codes pro Account strikt nacheinander abarbeiten - sonst kann
// z.B. "angemeldet" ankommen, bevor die Code-Nachricht selbst verschickt ist.
const msaDiscordQueue = {};
function queueMsaDiscord(username, fn) {
  const next = (msaDiscordQueue[username] || Promise.resolve())
    .then(fn)
    .catch((e) => console.error(`Discord: Login-Code-Nachricht fuer ${username} fehlgeschlagen:`, e.message));
  msaDiscordQueue[username] = next;
  return next;
}

function updateMsaCodeMessage(username, how, extra) {
  return queueMsaDiscord(username, () => updateMsaCodeMessageNow(username, how, extra));
}

// Microsoft-Link, in dem der Code schon steckt (".../link?otc=CODE") - ein Klick genuegt.
// So baut ihn auch die verbreitete Bibliothek MinecraftAuth. Unterstuetzt eine Seite das
// nicht, fragt sie einfach wie gewohnt nach dem Code.
function msaDirectLink(data) {
  if (data && data.verification_uri_complete) return String(data.verification_uri_complete);
  const base = String((data && data.verification_uri) || 'https://www.microsoft.com/link');
  if (!data || !data.user_code || /[?&]otc=/.test(base)) return base;
  return `${base}${base.includes('?') ? '&' : '?'}otc=${encodeURIComponent(data.user_code)}`;
}

function msaLoginButtonRow(link) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(link).setLabel('🔑 Jetzt anmelden (Code ist schon drin)')
  );
}

async function announceMsaCode(username, label, data, expiresAt) {
  await updateMsaCodeMessageNow(username, 'replaced');
  const unix = Math.floor(expiresAt / 1000);
  const n = msaCodeCount[connUser(username)] || 1;
  const link = msaDirectLink(data);
  const msg = await discordSend('notify', {
    embeds: [{
      title: `🔑 Login nötig für ${label}`,
      description:
        `**[👉 Hier klicken und anmelden](${link})** – der Code ist im Link schon eingetragen.\n` +
        `Falls doch nach einem Code gefragt wird: \`${data.user_code}\` (auf ${data.verification_uri})\n` +
        `Gültig bis <t:${unix}:t> (<t:${unix}:R>). Ältere Codes für diesen Account gelten nicht mehr.` +
        (n > 1 ? `\nCode ${n} von ${MSA_MAX_CODES} – danach wird der Login pausiert.` : ''),
      color: DISCORD_COLOR_INFO,
      timestamp: new Date().toISOString(),
    }],
    components: [msaLoginButtonRow(link)],
  });
  if (msg) msaCodeMessages[username] = { msg, label };
}

// Aktualisiert die Discord-Nachricht mit dem letzten Code, statt neue Nachrichten zu stapeln.
async function updateMsaCodeMessageNow(username, how, extra) {
  const entry = msaCodeMessages[username];
  const label = entry ? entry.label : username;
  const rejectedText = `Microsoft hat die Anmeldung abgelehnt${extra ? `: „${String(extra).slice(0, 300)}“` : '.'}\n` +
    'Bitte das Microsoft-Konto prüfen (auf account.microsoft.com anmelden, offene Abfragen bestätigen, ggf. Zwei-Schritt-Verifizierung einschalten) und dann auf Start drücken.';
  const texts = {
    rejected: { title: `❌ Login für ${label} abgelehnt`, description: rejectedText, color: DISCORD_COLOR_WARN },
    ok: { title: `✅ ${label} ist angemeldet`, description: 'Der Login hat geklappt, der Code wird nicht mehr gebraucht.', color: DISCORD_COLOR_OK },
    replaced: { title: `⌛ Code für ${label} abgelaufen`, description: 'Es gibt einen neuen Code (nächste Nachricht).', color: DISCORD_COLOR_WARN },
    expired: { title: `⌛ Code für ${label} abgelaufen`, description: 'Gleich kommt ein neuer Code.', color: DISCORD_COLOR_WARN },
    stopped: { title: `⏹️ Login für ${label} abgebrochen`, description: 'Der Account wurde gestoppt, der Code wird nicht mehr gebraucht.', color: DISCORD_COLOR_WARN },
    paused: { title: `⏸️ Login für ${label} pausiert`, description: `${MSA_MAX_CODES} Codes hintereinander wurden nicht eingegeben. Klick auf Start, wenn du dich anmelden willst.`, color: DISCORD_COLOR_WARN },
  };
  const t = texts[how];
  if (!t) return;
  if (!entry) {
    // Keine Code-Nachricht zum Aendern (z.B. per Webhook gesendet) - nur Pause/Ablehnung sind wichtig genug
    if (how === 'paused') {
      await notifyDiscordChannelWithStartButton(username, `⏸️ **Login für ${label} pausiert:** ${MSA_MAX_CODES} Codes hintereinander wurden nicht eingegeben. Klick unten, wenn du dich anmelden willst:`);
    } else if (how === 'rejected') {
      await notifyDiscordChannelWithStartButton(username, `❌ **Login für ${label} abgelehnt.** ${rejectedText}`);
    }
    return;
  }
  delete msaCodeMessages[username];
  const payload = { embeds: [{ ...t, timestamp: new Date().toISOString() }], components: [] };
  if (how === 'paused' || how === 'rejected') payload.components = [startButtonRow(username)];
  try {
    await entry.msg.edit(payload);
  } catch (e) {
    console.error(`Discord: Code-Nachricht fuer ${username} konnte nicht aktualisiert werden:`, e.message);
    if (how === 'paused') await notifyDiscordChannelWithStartButton(username, `⏸️ **Login für ${label} pausiert.** Klick unten, wenn du dich anmelden willst:`);
    if (how === 'rejected') await notifyDiscordChannelWithStartButton(username, `❌ **Login für ${label} abgelehnt.** ${rejectedText}`);
  }
}

// Der Java-Account mit dem Platz in der Warteschlange hat es nicht geschafft (vor dem Login gescheitert,
// kurz danach rausgeflogen oder der Versuch hing): nach 60 s DERSELBE nochmal, und er behaelt so lange
// seinen Platz. Erst nach QUEUE_HOLD_MAX_FAILS Fehlschlaegen in Folge laesst er den anderen den Vortritt.
function sequentialFailed(username, what) {
  queueFails[username] = (queueFails[username] || 0) + 1;
  const othersWaiting = [...pendingReconnectSet].some((k) => k !== username);
  if (queueFails[username] >= QUEUE_HOLD_MAX_FAILS && othersWaiting) {
    logChat(username, `--- ${what}, ${queueFails[username]} Versuche hintereinander gescheitert - erst sind die anderen wartenden Accounts dran ---`);
    delete queueFails[username];
    queueDeferred.add(username);
    if (currentlyProcessing === username) currentlyProcessing = null;
    if (bots[username]) bots[username].status = 'Warteschlange... (lässt den anderen den Vortritt)';
    broadcastAccountList();
    if (reconnectTimers[username]) clearTimeout(reconnectTimers[username]);
    reconnectTimers[username] = setTimeout(() => {
      delete reconnectTimers[username];
      if (bots[username] && bots[username].bot) return;
      if (!connectionExists(username) || (bots[username] && bots[username].manualStop)) return;
      pendingReconnectSet.add(username);
      advanceSequentialQueue();
    }, SEQUENTIAL_RETRY_DELAY_MS);
    advanceSequentialQueue();
    return;
  }
  currentlyProcessing = username; // Platz behalten - kein anderer klopft in der Zwischenzeit an
  logChat(username, `--- ${what}, erneuter Versuch in ${SEQUENTIAL_RETRY_DELAY_MS / 1000}s${othersWaiting ? ' (die anderen warten so lange)' : ''} ---`);
  scheduleSequentialRetry(username);
}

function scheduleSequentialRetry(username) {
  if (bots[username]) {
    bots[username].status = `Erneuter Versuch in ${SEQUENTIAL_RETRY_DELAY_MS / 1000}s...`;
    broadcastAccountList();
  }
  slotWaitingFor = username;
  reconnectTimers[username] = setTimeout(() => {
    delete reconnectTimers[username];
    if (slotWaitingFor === username) slotWaitingFor = null;
    // Nach der Wartezeit entscheidet wieder die Reihenfolge der Liste: steht ein anderer wartender
    // Account weiter oben (z.B. nach einem Server-Neustart, bei dem alle rausflogen), ist der zuerst dran.
    if (currentlyProcessing === username) currentlyProcessing = null;
    if (bots[username] && bots[username].bot) { advanceSequentialQueue(); return; }
    if (!connectionExists(username) || (bots[username] && bots[username].manualStop)) { advanceSequentialQueue(); return; }
    pendingReconnectSet.add(username);
    if (currentlyProcessing) {
      // In der Zwischenzeit hat jemand einen anderen Account selbst gestartet - nicht dazwischenfunken
      if (bots[username]) { bots[username].status = 'Warteschlange...'; broadcastAccountList(); }
      logChat(username, `--- erneuter Versuch wartet in der Warteschlange (gerade verbindet ${connLabel(currentlyProcessing)}) ---`);
      return;
    }
    advanceSequentialQueue();
  }, SEQUENTIAL_RETRY_DELAY_MS);
  // Hat jemand waehrend des gescheiterten Versuchs einen anderen Account selbst gestartet, ist der
  // in der Wartezeit dran (wie bei einem Start-Klick waehrend der Wartezeit, siehe requestBotStart)
  const keys = allConnKeys();
  for (const k of manualWaiting) if (!keys.includes(k) || !pendingReconnectSet.has(k)) manualWaiting.delete(k);
  const next = keys.find((k) => k !== username && manualWaiting.has(k) && !msaPaused.has(connUser(k)) && !loginBusySibling(k) &&
    !(bots[k] && (bots[k].bot || bots[k].manualStop)));
  if (next && currentlyProcessing === username) {
    logChat(next, `--- selbst gestartet: verbindet jetzt (${connLabel(username)} wartet noch auf seinen naechsten Versuch) ---`);
    pendingReconnectSet.delete(next);
    currentlyProcessing = null;
    attemptSequentialStart(next);
  }
}

function attemptSequentialStart(username) {
  // Ist gerade ein ANDERER Account dran (z.B. laeuft die 60-s-Wiederholung eines gescheiterten Accounts ab,
  // waehrend der naechste schon verbindet): nicht dazwischenfunken. Frueher wurde hier dessen
  // Sicherheitsnetz abgeschaltet - hing sein Versuch, stand er fuer immer auf "verbinde...".
  // Stattdessen in die Warteschlange; dort entscheidet wie immer die Reihenfolge der Liste.
  if (currentlyProcessing && currentlyProcessing !== username) {
    pendingReconnectSet.add(username);
    if (bots[username] && !bots[username].bot) {
      bots[username].status = 'Warteschlange...';
      broadcastAccountList();
    }
    logChat(username, `--- erneuter Versuch wartet in der Warteschlange (gerade verbindet ${connLabel(currentlyProcessing)}) ---`);
    return;
  }
  // Mindestabstand zum letzten Versuch (siehe CONNECT_MIN_GAP_MS) - der Platz bleibt so lange reserviert
  const gapLeft = lastConnectAttemptAt + CONNECT_MIN_GAP_MS - Date.now();
  if (gapLeft > 0) {
    currentlyProcessing = username;
    slotWaitingFor = null;
    if (reconnectTimers[username]) clearTimeout(reconnectTimers[username]);
    reconnectTimers[username] = setTimeout(() => { delete reconnectTimers[username]; attemptSequentialStart(username); }, gapLeft);
    return;
  }
  currentlyProcessing = username;
  slotWaitingFor = null;
  manualWaiting.delete(username);
  lastConnectAttemptAt = Date.now();
  if (sequentialSettleTimer) { clearTimeout(sequentialSettleTimer); sequentialSettleTimer = null; }
  if (bots[username]) {
    bots[username].status = 'verbinde...';
    broadcastAccountList();
  }
  startBot(username);

  if (sequentialWatchdogTimer) clearTimeout(sequentialWatchdogTimer);
  sequentialWatchdogTimer = setTimeout(() => {
    if (currentlyProcessing === username) {
      console.log(`Sequenz-Sicherheitsnetz ausgeloest fuer ${username} (kein login/end-Event erhalten)`);
      if (isBedrockAccount(username)) {
        // Bedrock: Client erst abhaengen, dann schliessen (sonst behandelt der close-Handler den
        // Abbruch ein zweites Mal) - und die Warteschlange nicht blockieren
        const s = bots[username];
        const client = s && s.bot;
        if (s) { s.bot = null; s.pendingStart = null; }
        if (client) {
          try { client.close(); } catch (_) { /* egal */ }
          neutralizeLoginAttempt(username, client);
        }
        markOffline(username);
        const step = s && s.nnStep ? `, zuletzt: ${s.nnStep}` : '';
        bedrockRetryAfterFailure(username, `keine Antwort nach ${SEQUENTIAL_WATCHDOG_MS / 1000}s${step}`, s && s.transport);
        return;
      }
      forceKillBot(username);
      sequentialFailed(username, `Login-Versuch hing (keine Antwort nach ${SEQUENTIAL_WATCHDOG_MS / 1000}s)`);
    }
  }, SEQUENTIAL_WATCHDOG_MS);
}
let chatHistory = []; // [{ username, text, ts }] - nur vom primaeren Account

// Nach dem Login/Spawn des Accounts, der den Platz hat: erst wenn er nach SEQUENTIAL_STEP_DELAY_MS
// noch mit derselben Verbindung online ist, ist der naechste dran
function holdUntilSettled(username, conn) {
  if (sequentialSettleTimer) clearTimeout(sequentialSettleTimer);
  sequentialSettleTimer = setTimeout(() => {
    sequentialSettleTimer = null;
    if (currentlyProcessing !== username) return;
    const st = bots[username];
    if (!st || st.bot !== conn || st.status !== 'online') return; // inzwischen beendet - das regelt das Verbindungsende
    currentlyProcessing = null;
    sequentialSucceeded(username);
    advanceSequentialQueue();
  }, SEQUENTIAL_STEP_DELAY_MS);
}

// ---------- Uptime-Tracking (wie lange ein Account heute schon online war) ----------
const accountStats = {}; // username -> { totalMs, sessionStart, day, segments: [[start, ende], ...] }

function getTodayStr(date) {
  // Bewusst LOKALE Zeit statt toISOString() (=UTC): sonst wird der Tageszaehler mitten in
  // der Nacht um 02:00 lokaler Zeit zurueckgesetzt (Sommerzeit = UTC+2).
  const d = date || new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function ensureStats(username) {
  if (!accountStats[username]) {
    accountStats[username] = { totalMs: 0, sessionStart: null, day: getTodayStr(), segments: [] };
  }
  if (!Array.isArray(accountStats[username].segments)) accountStats[username].segments = [];
  return accountStats[username];
}

// ---------- Zeitleiste: wann war die Verbindung heute online? ----------
// Abgeschlossene Online-Zeiten von heute als [start, ende] (ms). Lücken unter einer Minute werden
// zusammengefasst (sieht man im Balken eh nicht); höchstens 150 Abschnitte - darüber wird die
// kleinste Lücke geschlossen, damit eine Nacht voller Reconnects die Liste nicht aufbläht.
const SEG_MERGE_GAP_MS = 60 * 1000;
const SEG_MAX = 150;
function addSegment(s, start, end) {
  if (!(end > start)) return;
  const segs = s.segments || (s.segments = []);
  const last = segs[segs.length - 1];
  if (last && start - last[1] <= SEG_MERGE_GAP_MS) last[1] = Math.max(last[1], end);
  else segs.push([start, end]);
  while (segs.length > SEG_MAX) {
    let best = 1;
    let gap = Infinity;
    for (let i = 1; i < segs.length; i++) {
      const g = segs[i][0] - segs[i - 1][1];
      if (g < gap) { gap = g; best = i; }
    }
    segs[best - 1][1] = Math.max(segs[best - 1][1], segs[best][1]);
    segs.splice(best, 1);
  }
}
function startOfToday(now = Date.now()) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
// Uhrzeit als Sekunden seit 0 Uhr (Wanduhr, auch an Tagen mit Zeitumstellung: 13:00 ist immer 13:00)
function wallSec(ms) {
  const d = new Date(ms);
  return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}
// Für das Dashboard: [[von, bis], ...] in Sekunden ab 0 Uhr, inkl. der laufenden Sitzung
function getTimeline(username) {
  const s = accountStats[username];
  if (!s) return [];
  const now = Date.now();
  const mid = startOfToday(now);
  const list = (s.segments || []).map(([a, b]) => [a, b]);
  if (s.sessionStart) {
    // laufende Sitzung; nach einem kurzen Wackler (unter einer Minute) an die letzte Zeit anhängen
    const last = list[list.length - 1];
    if (last && s.sessionStart - last[1] <= SEG_MERGE_GAP_MS) last[1] = Math.max(last[1], now);
    else list.push([s.sessionStart, now]);
  }
  const out = [];
  for (const [a, b] of list) {
    const A = wallSec(Math.max(a, mid));
    const B = wallSec(Math.min(b, now));
    if (Math.min(b, now) > Math.max(a, mid) && B > A) out.push([A, B]);
  }
  return out;
}

// Setzt alle Tageszaehler auf 0 zurueck (laufende Sitzungen bleiben aktiv).
// Wird explizit um Mitternacht aufgerufen, NACHDEM die Zusammenfassung gesendet wurde.
function resetDailyStats() {
  const today = getTodayStr();
  for (const username of Object.keys(accountStats)) {
    const s = accountStats[username];
    s.totalMs = 0;
    s.day = today;
    s.segments = [];
    if (s.sessionStart) s.sessionStart = Date.now();
  }
}

function markOnline(username) {
  const s = ensureStats(username);
  if (!s.sessionStart) s.sessionStart = Date.now();
}

function markOffline(username) {
  const s = ensureStats(username);
  if (s.sessionStart) {
    const now = Date.now();
    s.totalMs += now - s.sessionStart;
    addSegment(s, s.sessionStart, now);
    s.sessionStart = null;
  }
}

function getUptimeMs(username) {
  const s = ensureStats(username);
  let total = s.totalMs;
  if (s.sessionStart) total += Date.now() - s.sessionStart;
  return total;
}

function formatDurationServer(ms) {
  const totalMin = Math.floor((ms || 0) / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0 && m === 0) return `${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

// ---------- Discord: Benachrichtigungen per Webhook ----------
const DISCORD_COLOR_INFO = 0x4f8cff;
const DISCORD_COLOR_OK = 0x52e08a;
const DISCORD_COLOR_WARN = 0xf6b94f;
const DISCORD_COLOR_DANGER = 0xef5b5b;

async function postToDiscordWebhook(url, payload) {
  if (!url) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    console.error('Discord-Webhook Fehler:', e.message);
  }
}

// ---------- Discord: alle Meldungen laufen ueber den Bot ----------
// Ist ein Discord-Bot eingerichtet, schickt ER alle Meldungen (Login-Codes, Kicks, Online/
// Offline, Start, Tageszusammenfassung, Chat-Spiegel) - und zwar in dieselben Kanaele, in die
// bisher die Webhooks geschrieben haben (die Kanal-ID wird aus der Webhook-Adresse ermittelt).
// Die Webhooks dienen nur noch als Rueckfall: wenn kein Bot eingerichtet ist, er beim Start nicht
// verbunden wird oder im Kanal nicht schreiben darf (fehlende Rechte, Kanal weg).
// Ist Discord nur kurz nicht erreichbar (Internet weg, z.B. die naechtliche Zwangstrennung des
// Routers, oder Discord hat eine Stoerung), werden die Meldungen aufgehoben und vom Bot
// nachgeschickt, sobald es wieder geht - in der richtigen Reihenfolge und mit der Uhrzeit, zu der
// es passiert ist. Erst wenn das laenger als 15 Minuten dauert, geht es per Webhook raus.
// Optional in der .env, um die Kanaele fest vorzugeben:
//   DISCORD_NOTIFY_CHANNEL_ID  Kanal fuer alle Meldungen
//   DISCORD_CHAT_CHANNEL_ID    Kanal fuer den Chat-Spiegel
const DISCORD_NOTIFY_CHANNEL_ID = process.env.DISCORD_NOTIFY_CHANNEL_ID || '';
const DISCORD_CHAT_CHANNEL_ID = process.env.DISCORD_CHAT_CHANNEL_ID || '';
const DISCORD_READY_WAIT_MS = 45 * 1000;        // so lange werden Meldungen beim Start aufgehoben
const DISCORD_BOT_RETRY_MS = 10 * 60 * 1000;    // Bot darf nicht schreiben -> so lange per Webhook
const DISCORD_OUTBOX_MAX_MS = 15 * 60 * 1000;   // so lange wird eine Stoerung ausgesessen
const DISCORD_OUTBOX_DELAYS_MS = [10 * 1000, 20 * 1000, 30 * 1000, 60 * 1000]; // Abstand der Versuche
const DISCORD_OUTBOX_MAX = 300;                 // mehr wird nicht aufgehoben (zuerst fliegt Chat raus)
const DISCORD_TEMP = Symbol('discord-voruebergehend'); // Senden ging gerade nicht, spaeter nochmal
let discordClient = null;                       // wird gesetzt, wenn der Bot eingerichtet ist
let discordReady = false;
let discordStartedAt = 0;
const discordTargets = { notify: null, chat: null };
const discordBotBrokenSince = { notify: 0, chat: 0 };
const discordPending = [];
const discordOutbox = [];                       // aufgehobene Meldungen: { kind, payload, resolve, since, tries }
let discordOutboxTimer = null;
let discordOutboxBusy = false;
let discordOutageSince = 0;                     // seit wann Discord nicht erreichbar ist (0 = alles gut)

async function webhookChannelId(url) {
  if (!url) return null;
  try {
    const res = await fetch(url.split('?')[0], { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const info = await res.json();
    return info.channel_id || null;
  } catch (e) {
    return null;
  }
}

async function resolveDiscordTargets() {
  discordTargets.notify = DISCORD_NOTIFY_CHANNEL_ID || (await webhookChannelId(DISCORD_WEBHOOK_URL)) || DISCORD_CHANNEL_ID || null;
  discordTargets.chat = DISCORD_CHAT_CHANNEL_ID || (await webhookChannelId(DISCORD_CHAT_WEBHOOK_URL)) || null;
  console.log(`Discord: Meldungen kommen vom Bot in Kanal ${discordTargets.notify || '-'}, Chat-Spiegel in Kanal ${discordTargets.chat || '- (aus)'}`);
}

// Fehler, bei denen es gleich nochmal klappen kann: kein Internet, Zeitueberschreitung, Stoerung
// bei Discord (5xx) oder zu viele Anfragen (429). Alles andere (fehlende Rechte, Kanal geloescht,
// ungueltige Nachricht) bleibt so, bis jemand etwas aendert.
function discordTemporaryError(e) {
  if (!e) return false;
  const status = Number(e.status);
  if (status === 429 || status >= 500) return true;
  if (Number.isFinite(status) && status > 0) return false; // andere Antwort von Discord
  if (typeof e.code === 'number') return false;            // Discord-Fehlercode (z.B. 50013 Rechte)
  const cause = e.cause || {};
  const code = String(e.code || cause.code || '');
  if (/^(ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_\w+)$/.test(code)) return true;
  return e.name === 'AbortError' || e.name === 'TimeoutError' || /fetch failed|socket hang up|network|timed? ?out|aborted/i.test(`${e.message} ${cause.message || ''}`);
}

// Rueckgabe: gesendete Bot-Nachricht, undefined (Bot nicht nutzbar -> Webhook) oder DISCORD_TEMP
// (gerade nicht erreichbar -> aufheben und spaeter nochmal)
// kind: 'notify', 'chat' (Chat-Spiegel aus der .env) oder 'chat#<Kanal-ID>' (Chat-Kanal, der in
// der Verwaltung bei einem Server eingetragen ist - dafuer gibt es keinen Webhook)
const isChannelKind = (kind) => typeof kind === 'string' && kind.startsWith('chat#');
function discordChannelOfKind(kind) {
  return isChannelKind(kind) ? kind.slice(5) : discordTargets[kind];
}

async function sendViaBot(kind, payload) {
  if (!discordClient || !discordReady) return undefined;
  const channelId = discordChannelOfKind(kind);
  if (!channelId) return undefined;
  if (Date.now() - (discordBotBrokenSince[kind] || 0) < DISCORD_BOT_RETRY_MS) return undefined;
  try {
    const channel = await discordClient.channels.fetch(channelId);
    if (!channel || typeof channel.send !== 'function') throw new Error('Kanal nicht gefunden');
    return await channel.send({ allowedMentions: { parse: [] }, ...payload });
  } catch (e) {
    if (discordTemporaryError(e)) {
      if (!discordOutageSince) {
        discordOutageSince = Date.now();
        console.warn(`Discord: gerade nicht erreichbar (${e.message}) - Meldungen werden aufgehoben und nachgeschickt, sobald es wieder geht`);
      }
      return DISCORD_TEMP;
    }
    discordBotBrokenSince[kind] = Date.now();
    if (isChannelKind(kind)) {
      console.error(`Discord: Bot kann nicht in den Chat-Kanal ${channelId} schreiben (${e.message}) - der Chat dorthin pausiert 10 Minuten. Hat der Bot dort die Rechte "Kanal ansehen" und "Nachrichten senden"?`);
    } else {
      console.error(`Discord: Bot kann nicht in Kanal ${channelId} schreiben (${e.message}) - nutze 10 Minuten lang den Webhook. Hat der Bot dort die Rechte "Kanal ansehen", "Nachrichten senden" und "Links einbetten"?`);
    }
    return undefined;
  }
}

// ---------- Aufgehobene Meldungen nachschicken ----------
function scheduleDiscordOutbox(delay) {
  if (discordOutboxTimer) return;
  discordOutboxTimer = setTimeout(() => {
    discordOutboxTimer = null;
    processDiscordOutbox();
  }, delay);
}

function queueDiscordOutbox(kind, payload, tries) {
  return new Promise((resolve) => {
    discordOutbox.push({ kind, payload, resolve, since: Date.now(), tries });
    while (discordOutbox.length > DISCORD_OUTBOX_MAX) {
      // zu viel aufgehoben: zuerst alte Chat-Zeilen weglassen, sonst die aelteste Meldung
      let i = discordOutbox.findIndex((x) => x.kind === 'chat' || isChannelKind(x.kind));
      if (i < 0) i = 0;
      const [weg] = discordOutbox.splice(i, 1);
      weg.resolve(null);
      if (!discordOutbox.droppedLogged) console.warn(`Discord: mehr als ${DISCORD_OUTBOX_MAX} Meldungen aufgehoben - die ältesten fallen weg`);
      discordOutbox.droppedLogged = true;
    }
    const delay = DISCORD_OUTBOX_DELAYS_MS[Math.min(tries, DISCORD_OUTBOX_DELAYS_MS.length) - 1] || DISCORD_OUTBOX_DELAYS_MS[0];
    scheduleDiscordOutbox(delay);
  });
}

async function processDiscordOutbox() {
  if (discordOutboxBusy) return;
  discordOutboxBusy = true;
  let sentCount = 0;
  let viaWebhook = 0;
  try {
    while (discordOutbox.length) {
      const item = discordOutbox[0];
      const tooOld = Date.now() - item.since > DISCORD_OUTBOX_MAX_MS;
      const sent = tooOld ? undefined : await sendViaBot(item.kind, item.payload);
      if (sent === DISCORD_TEMP) {
        item.tries++;
        scheduleDiscordOutbox(DISCORD_OUTBOX_DELAYS_MS[Math.min(item.tries, DISCORD_OUTBOX_DELAYS_MS.length) - 1]);
        return;
      }
      discordOutbox.shift();
      if (sent === undefined) {
        await sendViaWebhook(item.kind, item.payload);
        viaWebhook++;
      } else {
        sentCount++;
      }
      item.resolve(sent === undefined ? null : sent);
    }
    if (discordOutageSince) {
      const min = Math.max(1, Math.round((Date.now() - discordOutageSince) / 60000));
      if (sentCount > 0) {
        console.log(`Discord: wieder erreichbar (nach ca. ${min} Min.) - ${sentCount} aufgehobene Meldung(en) nachgeschickt${viaWebhook ? `, ${viaWebhook} nach über 15 Minuten per Webhook` : ''}`);
      } else if (viaWebhook > 0) {
        console.warn(`Discord: Bot kommt seit über 15 Minuten nicht durch - ${viaWebhook} Meldung(en) per Webhook geschickt`);
      }
    }
    discordOutageSince = 0;
    discordOutbox.droppedLogged = false;
  } finally {
    discordOutboxBusy = false;
  }
}

// Bot zuerst; ist Discord gerade nicht erreichbar, aufheben (und alles Weitere dahinter einreihen,
// damit die Reihenfolge stimmt), darf der Bot nicht schreiben, per Webhook.
// Rueckgabe sofort: { done: Nachricht|null } oder { later: Promise } (aufgehoben)
async function deliverDiscordNow(kind, payload) {
  if (discordOutbox.length) return { later: queueDiscordOutbox(kind, payload, 1) };
  const sent = await sendViaBot(kind, payload);
  if (sent === DISCORD_TEMP) return { later: queueDiscordOutbox(kind, payload, 1) };
  if (sent !== undefined) return { done: sent };
  await sendViaWebhook(kind, payload);
  return { done: null };
}

async function sendViaWebhook(kind, payload) {
  if (isChannelKind(kind)) return; // eigener Chat-Kanal: nur ueber den Bot (sonst landete es im falschen Kanal)
  const url = kind === 'chat' ? DISCORD_CHAT_WEBHOOK_URL : DISCORD_WEBHOOK_URL;
  if (!url) return;
  const body = { allowed_mentions: { parse: [] } };
  if (payload.content) body.content = payload.content;
  if (payload.embeds) body.embeds = payload.embeds;
  const hasActionButtons = (payload.components || []).some((row) => {
    const r = row && typeof row.toJSON === 'function' ? row.toJSON() : row;
    return ((r && r.components) || []).some((c) => c.style !== ButtonStyle.Link);
  });
  if (hasActionButtons) {
    // Webhooks koennen keine Knoepfe
    body.content = `${body.content || ''}\n_(Ohne Discord-Bot gibt es hier keinen Start-Knopf: bitte im Dashboard auf Start drücken.)_`.trim();
  }
  await postToDiscordWebhook(url, body);
}

// kind: 'notify' (Meldungen), 'chat' (Chat-Spiegel) oder 'chat#<Kanal-ID>' (Chat eines Servers)
async function discordSend(kind, payload) {
  if (instanceIdle) return null; // doppelt gestartete Instanz: nichts nach Discord schicken
  if (discordClient && !discordReady && Date.now() - discordStartedAt < DISCORD_READY_WAIT_MS) {
    // Bot verbindet sich gerade (z.B. direkt nach dem Programmstart) -> kurz aufheben
    return new Promise((resolve) => discordPending.push({ kind, payload, resolve }));
  }
  const r = await deliverDiscordNow(kind, payload);
  return r.later ? r.later : r.done;
}

async function flushDiscordPending() {
  const items = discordPending.splice(0);
  for (const item of items) {
    // nicht abwarten, bis eine aufgehobene Meldung wirklich raus ist - nur die Reihenfolge zaehlt
    const r = await deliverDiscordNow(item.kind, item.payload);
    if (r.later) r.later.then(item.resolve);
    else item.resolve(r.done);
  }
}

function sendDiscordEmbed(embed) {
  return discordSend('notify', { embeds: [{ ...embed, timestamp: new Date().toISOString() }] });
}

// Account-Übersicht (Status-Nachricht im Discord bzw. Antwort auf !list)
const statusEmoji = (st) => (st === 'online' ? '🟢' : st === 'gestoppt' ? '⚪' : '🟡');
function accountOverviewEmbed({ live = false } = {}) {
  const statusOf = (k) => (bots[k] ? bots[k].status : 'gestoppt');
  const emojiOf = statusEmoji;
  const lines = [];
  accounts.forEach((acc) => {
    const status = statusOf(acc.username);
    const primaryTag = acc.username === getPrimaryUsername() ? ' *(Chat-Quelle)*' : '';
    lines.push(`${emojiOf(status)} **${acc.username}**${primaryTag} — ${status}`);
    connKeysOfAccount(acc.username).slice(1).forEach((k) => {
      const st = statusOf(k);
      const sv = serverOf(k);
      lines.push(`　↳ ${emojiOf(st)} ${sv ? sv.name : connServerId(k)} — ${st}`);
    });
  });
  const keys = allConnKeys();
  const onlineCount = keys.filter((k) => statusOf(k) === 'online').length;
  let description = lines.join('\n') || 'Keine Accounts vorhanden.';
  if (description.length > 4000) description = description.slice(0, 3990) + '\n…';
  const embed = {
    title: `📋 Account-Übersicht (${onlineCount}/${keys.length} online)`,
    description,
    color: DISCORD_COLOR_INFO,
  };
  if (live) embed.footer = { text: 'Aktualisiert sich von selbst' };
  return embed;
}

// Ist die Verbindung "an" (online oder versucht es von selbst weiter)? Sonst hilft nur Start.
function isConnActive(key) {
  const st = bots[key];
  if (!st) return false;
  if (st.bot) return true;
  if (/^(gestoppt$|Login nötig – Start drücken|Microsoft lehnt Login ab)/.test(st.status || '')) return false;
  return st.status !== connectionTargetProblem(key); // z.B. "Server hat keinen Bedrock-Port"
}

// Auswahlfeld unter der Übersicht: Auswählen stoppt einen Account, der an ist, und startet einen,
// der aus ist. Discord erlaubt 25 Einträge pro Feld und 5 Felder pro Nachricht.
// Im Wert steht, was passiert ("stop:alpha") - so gilt immer das, was dastand, auch wenn sich der
// Status im selben Moment geändert hat. accountSelectRound ändert nach jeder Auswahl die Kennung:
// sonst bliebe der Eintrag bei Discord ausgewählt und ließe sich nicht noch einmal antippen.
const ACCOUNT_SELECT_PREFIX = 'acc_toggle:';
const SELECT_OPTIONS_MAX = 25;
const SELECT_ROWS_MAX = 5;
let accountSelectRound = 0;
function accountSelectRows() {
  const keys = allConnKeys().slice(0, SELECT_OPTIONS_MAX * SELECT_ROWS_MAX);
  const rows = [];
  for (let from = 0; from < keys.length; from += SELECT_OPTIONS_MAX) {
    const part = keys.slice(from, from + SELECT_OPTIONS_MAX);
    const range = keys.length > SELECT_OPTIONS_MAX ? ` (${from + 1}–${from + part.length})` : '';
    rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`${ACCOUNT_SELECT_PREFIX}${rows.length}:${accountSelectRound}`)
        .setPlaceholder(`Account starten / stoppen …${range}`)
        .addOptions(part.map((k) => {
          const status = bots[k] ? bots[k].status : 'gestoppt';
          const active = isConnActive(k);
          return {
            label: connLabel(k).slice(0, 100),
            value: `${active ? 'stop' : 'start'}:${k}`,
            description: `${active ? 'Stoppen' : 'Starten'} – gerade: ${status}`.slice(0, 100),
            emoji: { name: statusEmoji(status) },
          };
        }))
    ));
  }
  return rows;
}
// Nachricht mit Übersicht und Auswahlfeld
const accountOverviewMessage = (opts) => ({ embeds: [accountOverviewEmbed(opts)], components: accountSelectRows() });

// Status-Nachricht beim Beenden: niemand soll einem veralteten "online" glauben
const STATUS_OFF_EMBED = {
  title: '⏸️ AFK-Manager ist aus',
  description: 'Der AFK-Manager wurde beendet (z.B. für ein Update oder einen Neustart). Welche Accounts online sind, ist gerade unbekannt. Sobald er wieder läuft, steht hier die aktuelle Übersicht.',
  color: DISCORD_COLOR_WARN,
  footer: { text: 'Beendet' },
};

function startButtonRow(username) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`start_${username}`)
      .setLabel(`▶️ ${connLabel(username)} starten`.slice(0, 80))
      .setStyle(ButtonStyle.Primary)
  );
}

// Manche Server (z.B. bei "Server startet neu") schicken den Kick-Grund als tief
// verschachteltes Chat-Komponenten-Objekt statt als einfachen Text - und das sogar in
// unterschiedlichen Formaten je nach Situation. Das hier zieht per rekursivem Durchlauf
// nur den eigentlich lesbaren Text raus, egal wie die Struktur im Detail aussieht.
const CHAT_META_KEYS = new Set([
  'color', 'bold', 'italic', 'underlined', 'strikethrough', 'obfuscated',
  'clickEvent', 'hoverEvent', 'insertion', 'font',
]);

function extractChatText(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number' || typeof node === 'boolean') return '';
  if (Array.isArray(node)) return node.map(extractChatText).join('');
  if (typeof node !== 'object') return '';

  // Sonderfall eines aelteren Formats: {"type":"string","value":"..."} -> value ist der Text
  if (node.type === 'string' && typeof node.value === 'string') {
    return node.value;
  }

  let result = '';
  for (const key of Object.keys(node)) {
    if (key === 'type' || CHAT_META_KEYS.has(key)) continue;
    result += extractChatText(node[key]);
  }
  return result;
}

function extractReadableKickReason(raw) {
  try {
    const parsed = JSON.parse(raw);
    const text = extractChatText(parsed).replace(/\n{2,}/g, '\n').trim();
    return text || raw;
  } catch (e) {
    return raw;
  }
}

// Warum eine Java-Verbindung zu Ende ging - fuer die Log-Zeile "Verbindung beendet (...)".
// reason kommt von minecraft-protocol ('socketClosed', 'keepAliveError', ...), dazu der letzte
// Kick bzw. Fehler DIESER Verbindung, falls er gerade erst kam (er erklaert dann das Ende).
function describeJavaEnd(reason, lastKick, lastError) {
  const recent = (x) => x && Date.now() - x.at < 15 * 1000;
  const short = (s) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > 80 ? t.slice(0, 80) + '...' : t; };
  if (recent(lastKick)) return `gekickt: ${short(lastKick.reason)}`;
  const r = String(reason || '');
  if (r === 'keepAliveError') return 'Server hat 30 s lang kein Lebenszeichen geschickt';
  if (recent(lastError)) {
    const m = short(lastError.message);
    if (/ECONNRESET|EPIPE/.test(m)) return `vom Server oder unterwegs abgebrochen (${m})`;
    if (/ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND/.test(m)) return `Netzwerkfehler (${m})`;
    return `nach Fehler: ${m}`;
  }
  if (!r || r === 'socketClosed') return 'Server hat die Verbindung ohne Meldung geschlossen';
  return short(r);
}

// Dauer einer Verbindung fuer die Log-Zeilen (wie bei Bedrock: "nach 2.3 min")
function sessionLengthText(sinceMs) {
  return sinceMs ? `nach ${((Date.now() - sinceMs) / 60000).toFixed(1)} min` : 'vor dem Login';
}

// ---------- Discord: Kick-Benachrichtigungen sammeln ----------
// Wenn z.B. der Server neu startet oder das Internet kurz weg ist, werden oft ALLE
// Accounts gleichzeitig gekickt. Statt dafuer eine einzelne Nachricht pro Account zu
// schicken, werden Kicks kurz gesammelt: kommen mehrere im selben Zeitfenster,
// gibt's nur EINE gemeinsame Nachricht.
// Pro Server gesammelt: ein Neustart von Server A soll nicht mit Kicks auf Server B vermischt werden
const kickBatches = {}; // serverId -> { list: [{ username, readableReason }], timer }
const KICK_BATCH_WINDOW_MS = 6000; // etwas grosszuegiger, falls Kicks leicht gestaffelt reinkommen
const lastMassKickAt = {}; // serverId -> Zeitpunkt; damit "Alle offline" nicht doppelt kommt

// Verhindert Dauerspam, wenn EIN Account (z.B. der vorderste in der Warteschlange bei
// einer laengeren Wartung) alle 60s erneut versucht und dabei immer wieder gekickt wird.
// Wurde ein Account als gekickt gemeldet, kommt fuer ihn keine weitere Kick-Meldung, bis er wieder
// KICK_REARM_MS am Stueck online war (oder jemand selbst auf Start drueckt). Frueher reichte schon
// der Login - flog er waehrend eines Neustarts gleich wieder raus ("Wartungsarbeiten"), kam fuer
// denselben Ausfall eine zweite Meldung.
const kickNotifyThrottle = {}; // username -> Zeitpunkt der letzten Meldung (solange gesetzt: keine neue)
const KICK_REARM_MS = Math.max(10, parseFloat(process.env.MC_KICK_REARM_S || '120') || 120) * 1000;

function queueKickNotification(username, readableReason) {
  const sid = connServerId(username);
  lastMassKickAt[sid] = Date.now();
  const b = kickBatches[sid] || (kickBatches[sid] = { list: [], timer: null });
  b.list.push({ username, readableReason });
  if (b.timer) clearTimeout(b.timer);
  b.timer = setTimeout(() => flushKickBatch(sid), KICK_BATCH_WINDOW_MS);
}

function flushKickBatch(sid) {
  const b = kickBatches[sid];
  if (!b) return;
  b.timer = null;
  let batch = b.list;
  b.list = [];
  if (batch.length === 0) return;
  const sv = getServer(sid);
  const where = !sv ? '' : ` (${sv.name})`;

  // Schon gemeldet und seitdem nicht wieder stabil online -> derselbe Ausfall, keine neue Meldung
  const fresh = batch.filter((x) => !kickNotifyThrottle[x.username]);
  if (fresh.length < batch.length) {
    const skipped = batch.filter((x) => kickNotifyThrottle[x.username]).map((x) => connLabel(x.username));
    console.log(`[Discord] Kick-Meldung fuer ${skipped.join(', ')} uebersprungen (seit der letzten Meldung nicht wieder stabil online)`);
  }
  if (fresh.length === 0) return;
  batch = fresh;
  if (batch.length > 1) {
    // Mehrere gleichzeitig -> eine gemeinsame Nachricht statt Einzelspam
    const reason = batch[0].readableReason;
    const usernames = batch.map((x) => connUser(x.username)).join(', ');
    sendDiscordEmbed({
      title: `⚠️ ${batch.length} Accounts wurden gekickt${where}`,
      description: `${reason.length > 300 ? reason.slice(0, 300) + '...' : reason}\n\nBetroffen: ${usernames}`,
      color: DISCORD_COLOR_DANGER,
    });
    batch.forEach((x) => (kickNotifyThrottle[x.username] = Date.now()));
    markNotableOutage(sid);
  } else {
    const { username, readableReason } = batch[0];
    kickNotifyThrottle[username] = Date.now();
    sendDiscordEmbed({
      title: `⚠️ ${connLabel(username)} wurde gekickt`,
      description: readableReason.length > 300 ? readableReason.slice(0, 300) + '...' : readableReason,
      color: DISCORD_COLOR_DANGER,
    });
  }
}

// Meldung mit Start-Knopf (ueber den Bot; ohne Bot per Webhook, dann ohne Knopf)
function notifyDiscordChannelWithStartButton(username, text) {
  return discordSend('notify', { content: text, components: [startButtonRow(username)] });
}

// ---------- "anderswo eingeloggt"-Meldung aktualisieren ----------
// Die Meldung (mit Start-Knopf) wird pro Account gemerkt - auch ueber einen Neustart hinweg
// (accounts.json). Startet der Account danach auf irgendeinem Weg (Dashboard, !start,
// Neustart des Managers ...), wird sie bearbeitet wie bei einem Klick auf den Knopf.
const startSources = {}; // username -> z.B. "über das Dashboard (nils)"
const discordReadyWaiters = []; // laufen, sobald der Discord-Bot verbunden ist

function rememberElsewhereNotice(username, sent) {
  const acc = connSettings(username);
  if (!acc || !sent || !sent.id || !sent.channelId) return;
  acc.elsewhereNotice = { channelId: String(sent.channelId), messageId: String(sent.id) };
  saveConnSettings(username);
}

function forgetElsewhereNotice(username, onlyMessageId) {
  const acc = connSettings(username);
  if (!acc || !acc.elsewhereNotice) return null;
  if (onlyMessageId && acc.elsewhereNotice.messageId !== String(onlyMessageId)) return null;
  const notice = acc.elsewhereNotice;
  delete acc.elsewhereNotice;
  saveConnSettings(username);
  return notice;
}

function resolveElsewhereNotice(username) {
  const source = startSources[username];
  delete startSources[username];
  const acc = connSettings(username);
  if (!acc || !acc.elsewhereNotice || !discordClient || instanceIdle) return;
  const notice = forgetElsewhereNotice(username);
  const time = new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  const edit = async () => {
    try {
      const channel = await discordClient.channels.fetch(notice.channelId);
      const msg = await channel.messages.fetch(notice.messageId);
      await msg.edit({
        content: `${msg.content}\n\n▶️ **${connLabel(username)}** wurde${source ? ` ${source}` : ''} wieder gestartet (${time} Uhr).`,
        components: [],
        allowedMentions: { parse: [] },
      });
    } catch (e) {
      console.warn(`Discord: "anderswo eingeloggt"-Meldung von ${username} konnte nicht aktualisiert werden (${e.message})`);
    }
  };
  if (discordReady) edit();
  else discordReadyWaiters.push(edit);
}

// ---------- Discord: Chat-Spiegel (Minecraft-Chat -> eigener Discord-Kanal) ----------
// Jeder Server kann in der Verwaltung einen eigenen Discord-Kanal fuer seinen Chat bekommen
// (sv.chatChannelId, nur ueber den Bot). Ohne Eintrag: Standardserver wie bisher in den Kanal
// aus der .env (DISCORD_CHAT_CHANNEL_ID bzw. Chat-Webhook), weitere Server gar nicht.
const discordChatBuffers = new Map(); // kind -> Zeilen

function discordChatEnabled() {
  return !!(DISCORD_CHAT_WEBHOOK_URL || DISCORD_CHAT_CHANNEL_ID);
}

function chatKindOf(sv) {
  if (!sv) return null;
  if (sv.chatChannelId) return `chat#${sv.chatChannelId}`;
  if (sv.isDefault && discordChatEnabled()) return 'chat';
  return null;
}

// Kanal-ID, in die der Chat eines Servers gerade geht (zum Vergleich, ob sich Server einen teilen)
function chatChannelOf(sv) {
  const kind = chatKindOf(sv);
  return kind ? (discordChannelOfKind(kind) || kind) : null;
}

function queueDiscordChatLine(text, ts, serverId = DEFAULT_SERVER_ID) {
  const sv = getServer(serverId);
  const kind = chatKindOf(sv);
  if (!kind) return;
  const time = new Date(ts).toLocaleTimeString('de-DE');
  const safeText = text.replace(/`/g, "'");
  let line = formatDiscordChatLine(safeText, time);
  // Teilen sich mehrere Server einen Kanal, steht der Server vorne dran
  const channel = chatChannelOf(sv);
  if (servers.some((o) => o !== sv && chatChannelOf(o) === channel)) line = `**${String(sv.name).replace(/[\\*_~`|>]/g, '\\$&')}** ${line}`;
  if (!discordChatBuffers.has(kind)) discordChatBuffers.set(kind, []);
  discordChatBuffers.get(kind).push(line);
}

// Packt nur Uhrzeit + Spielername in einen Code-Kasten (schuetzt vor Markdown-Verzerrung
// durch Unterstriche im Namen), der Rest der Nachricht bleibt normaler Text.
// Bekannte Vanilla-Mob-/Entity-Namen, die NICHT geboxt werden sollen (sind keine Spielernamen).
// Ein Spieler, der zufaellig genauso heisst, ist ein extrem seltener Grenzfall - dafuer gibt
// es keine 100%ig sichere Unterscheidung, daher wird das bewusst in Kauf genommen.
const MOB_NAMES = new Set([
  'zombie', 'skeleton', 'creeper', 'spider', 'cave spider', 'enderman', 'witch', 'slime',
  'magma cube', 'blaze', 'ghast', 'wither skeleton', 'wither', 'ender dragon', 'piglin',
  'piglin brute', 'zombified piglin', 'hoglin', 'zoglin', 'drowned', 'husk', 'stray',
  'phantom', 'vex', 'vindicator', 'evoker', 'pillager', 'ravager', 'guardian',
  'elder guardian', 'shulker', 'silverfish', 'endermite', 'iron golem', 'snow golem',
  'polar bear', 'wolf', 'warden', 'breeze', 'bogged', 'camel', 'sniffer',
  'arrow', 'fireball', 'lightning bolt', 'lightning', 'falling block', 'anvil', 'tnt',
  'skeleton horse', 'zombie horse', 'trader llama',
]);

// Boxt bei Todesnachrichten auch den "Verursacher" nach "by"/"to hurt" (z.B. den Killer),
// laesst aber eingeklammerte Todesursachen wie "[Intentional Game Design]" UND bekannte
// Mob-Namen (z.B. "Skeleton", "Cave Spider") unangetastet - das sind keine Spielernamen.
// Satzzeichen werden nur am ENDE abgeschnitten, nicht am Anfang - Bedrock/Crossplay-Spieler
// haben einen fuehrenden Punkt im Namen (z.B. ".Wolfi3871").
function boxSecondaryName(rest) {
  return rest.replace(/\b(by|to hurt)\s+(?!\[)(.+)$/i, (m, kw, tail) => {
    const words = tail.trim().split(/\s+/);
    const twoWord = words.slice(0, 2).join(' ').toLowerCase().replace(/[.,!?]+$/, '');
    const oneWord = (words[0] || '').toLowerCase().replace(/[.,!?]+$/, '');
    if (MOB_NAMES.has(twoWord) || MOB_NAMES.has(oneWord)) {
      return m; // Mob-Name -> unveraendert lassen
    }
    const rawName = words[0] || '';
    const remainder = tail.slice(rawName.length);
    const cleaned = rawName.replace(/[.,!?]+$/, '');
    const trailing = rawName.slice(cleaned.length);
    return `${kw} \`${cleaned}\`${trailing}${remainder}`;
  });
}

function formatDiscordChatLine(text, time) {
  const boxedTime = `\`[${time}]\``;

  // Zeilenumbrueche werden als echte Umbrueche in Discord dargestellt (kein Glaetten mehr).
  const flat = text.trim();

  // Chatnachricht mit optionalem Rang-Tag, z.B. "[Spieler] xMrMax67: ja bi" oder "xMrMax67: ja bi".
  // Alles zwischen Name und Doppelpunkt (z.B. das Boost-Blitz-Symbol ⚡) bleibt normaler Text.
  const chatMatch = flat.match(/^(\[[^\]]+\]\s*)?(\S+)([^:]*):\s*(.*)$/);
  if (chatMatch) {
    const tag = chatMatch[1] ? chatMatch[1].trim() : '';
    const name = chatMatch[2];
    const extra = chatMatch[3];
    const rest = chatMatch[4];
    const tagPart = tag ? `${tag} ` : '';
    return `${boxedTime} ${tagPart}\`${name}\`${extra}: ${rest}`;
  }

  // Shop-Kauf-Ankuendigung, z.B. "ClashSMP | Name hat sich gerade den Rang [X] gekauft!..."
  const shopMatch = flat.match(/^ClashSMP\s*\|\s*(\S+)\s+hat sich\s+(.*)$/i);
  if (shopMatch) {
    return `${boxedTime} ClashSMP | \`${shopMatch[1]}\` hat sich ${shopMatch[2]}`;
  }

  // Tipp-Nachricht, z.B. "Hey Name, mit dem /auctionhouse kannst du..."
  const heyMatch = flat.match(/^Hey\s+(\S+),\s*(.*)$/);
  if (heyMatch) {
    return `${boxedTime} Hey \`${heyMatch[1]}\`, ${heyMatch[2]}`;
  }

  // Event-/Todesnachricht: Spielername am Anfang, dann beliebiger Text (kein Doppelpunkt
  // direkt nach dem ersten Wort, da das eine Chatnachricht waere).
  // Erfasst alle Minecraft-Todesmeldungen inkl. ungewoehnlicher wie
  // "didn't want to live in the same world as", "was doomed to fall", etc.
  // Ausgeschlossen: Zeilen mit [ am Anfang (Rang-Tags), ClashSMP-Nachrichten, Hey-Tipps.
  const deathMatch = flat.match(/^([.\w]\S*)\s+((?!\S*:).+)$/);
  if (deathMatch) {
    return `${boxedTime} \`${deathMatch[1]}\` ${boxSecondaryName(deathMatch[2])}`;
  }

  // Fallback fuer alles andere (z.B. /hide-Bestaetigung, generelle Server-Hinweise):
  // nur die Uhrzeit geboxt, kein zusaetzliches Boxen von Woertern
  return `${boxedTime} ${flat}`;
}

let discordChatChain = Promise.resolve(); // haelt die Reihenfolge der Chat-Bloecke ein
setInterval(() => {
  for (const [kind, lines] of [...discordChatBuffers]) {
    discordChatBuffers.delete(kind);
    if (lines.length) sendDiscordChatLines(kind, lines);
  }
}, 2000);

function sendDiscordChatLines(kind, lines) {
  // In Bloecke unter 1900 Zeichen aufteilen (Discord-Limit pro Nachricht ist 2000)
  const chunks = [];
  let chunk = '';
  for (const line of lines) {
    const candidate = chunk ? `${chunk}\n${line}` : line;
    if (candidate.length > 1900) {
      if (chunk) chunks.push(chunk);
      chunk = line;
    } else {
      chunk = candidate;
    }
  }
  if (chunk) chunks.push(chunk);

  chunks.forEach((c) => {
    discordChatChain = discordChatChain.then(() => discordSend(kind, { content: c })).catch(() => {});
  });
}

// ---------- Primaerer Account (dessen Chat angezeigt wird) ----------
// Die Chat-Quelle wird ueber eine EIGENE Variable verfolgt, NICHT ueber die Position in der
// Liste - so bleibt die Reihenfolge der anderen Accounts stabil, wenn die Chat-Quelle
// automatisch wechselt (z.B. weil ein Account woanders eingeloggt wurde und spaeter wieder
// zurueckkommt). Initial ist das der Account mit preferredChatSource=true aus der Datei.
let currentChatSourceUsername = (accounts.find((a) => a.preferredChatSource) || accounts[0] || {}).username || null;

function getPrimaryUsername() {
  // Falls der aktuell gemerkte Account nicht mehr existiert (z.B. geloescht), auf den ersten
  // verfuegbaren zurueckfallen
  if (currentChatSourceUsername && accounts.some((a) => a.username === currentChatSourceUsername)) {
    return currentChatSourceUsername;
  }
  return accounts.length > 0 ? accounts[0].username : null;
}

function isPrimaryRunning() {
  const primary = getPrimaryUsername();
  return !!(primary && bots[primary] && bots[primary].bot);
}

// Chat-Quelle eines weiteren Servers - wird jedes Mal neu bestimmt: die per Stern gewuenschte
// Verbindung, wenn sie online ist, sonst die oberste Java-Verbindung, die gerade online ist.
// (Bedrock-Accounts lesen den Chat nicht mit und koennen deshalb keine Chat-Quelle sein.)
function chatSourceOf(serverId) {
  if (!serverId || serverId === DEFAULT_SERVER_ID) return getPrimaryUsername();
  const keys = allConnKeys().filter((k) => connServerId(k) === serverId && !isBedrockAccount(connUser(k)));
  if (keys.length === 0) return null;
  const online = (k) => bots[k] && bots[k].status === 'online';
  const preferred = keys.find((k) => (connSettings(k) || {}).preferredChatSource);
  if (preferred && online(preferred)) return preferred;
  return keys.find(online) || preferred || keys[0];
}
function chatSourceRunning(serverId) {
  const k = chatSourceOf(serverId);
  return !!(k && bots[k] && bots[k].bot);
}
// Chat-Status aller Server fuers Dashboard: { standard: { primary, active }, lobby: {...} }
function chatStatusAll() {
  const out = {};
  for (const sv of servers) out[sv.id] = { primary: chatSourceOf(sv.id), active: chatSourceRunning(sv.id) };
  return out;
}

function pruneChatHistory() {
  const cutoff = Date.now() - CHAT_HISTORY_MS;
  chatHistory = chatHistory.filter((m) => m.ts >= cutoff);
}

function accountListForClient(viewerUser) {
  const truePrimary = getPrimaryUsername();
  let visibleAccounts = accounts;
  let effectivePrimary = truePrimary;

  if (viewerUser && viewerUser.role === 'user') {
    visibleAccounts = accounts.filter((acc) => viewerUser.allowedAccounts.includes(acc.username));
    if (!viewerUser.allowedAccounts.includes(truePrimary)) {
      // Die echte Chat-Quelle ist fuer diesen Nutzer nicht sichtbar -> stattdessen der
      // hoechste FUER IHN sichtbare Account wird als "seine" Chat-Quelle markiert
      // (nur fuer die Stern-Markierung/Vorauswahl - die echte Quelle bleibt unveraendert
      // und wird separat ueber 'chat-status' fuer alle sichtbar gemacht).
      effectivePrimary = visibleAccounts.length > 0 ? visibleAccounts[0].username : null;
    }
  }

  return visibleAccounts.map((acc) => ({
    username: acc.username,
    status: bots[acc.username] ? bots[acc.username].status : 'gestoppt',
    uptimeMs: getUptimeMs(acc.username),
    timeline: getTimeline(acc.username),
    nowSec: wallSec(Date.now()),
    isPrimary: acc.username === effectivePrimary,
    autoChat: acc.autoChat || [],
    notifyElsewhere: acc.notifyElsewhere !== false,
    // Weitere Server dieses Accounts (der Standardserver ist der Eintrag selbst)
    connections: extraConnections.filter((c) => c.username === acc.username).map((c) => {
      const key = connKey(c.username, c.server);
      const sv = getServer(c.server);
      return {
        key,
        server: c.server,
        serverName: sv ? sv.name : c.server,
        status: bots[key] ? bots[key].status : 'gestoppt',
        uptimeMs: getUptimeMs(key),
        timeline: getTimeline(key),
        isPrimary: key === chatSourceOf(c.server),
        autoChat: c.autoChat || [],
        notifyElsewhere: c.notifyElsewhere !== false,
      };
    }),
  }));
}

// ---------- Start-Meldung mit Fortschritt ----------
// Nach einem Neustart des Managers kommt nicht fuer jeden Server einzeln "Alle Accounts wieder
// online". Stattdessen wird die Meldung "AFK-Manager gestartet" laufend bearbeitet: pro Server,
// wie viele Accounts schon online sind - und am Ende "alle Accounts online". Sind nach
// STARTUP_REPORT_MAX_MS noch nicht alle da, steht drin, wer fehlt; fuer diese Server kommt dann
// spaeter wie gewohnt "Alle Accounts wieder online (Server)". Gestoppte Verbindungen zaehlen nicht.
const STARTUP_REPORT_MAX_MS = 20 * 60 * 1000;
const STARTUP_EDIT_GAP_MS = 15 * 1000;   // Discord nicht mit Bearbeitungen ueberhaeufen
const startupReport = {
  active: false,      // Accounts verbinden noch
  result: null,       // null = laeuft, 'ok' = alle online, 'timeout' = nicht alle in der Zeit
  startedAt: 0,
  startedIso: null,
  finishedAt: 0,
  intro: '',
  msg: null,          // Discord-Nachricht des Bots (zum Bearbeiten); null = Webhook/kein Discord
  msgSettled: false,  // Start-Meldung ist raus (oder ging nicht)
  done: {},           // serverId -> { total, at }: alle aktiven Accounts dieses Servers waren online
  timeoutTimer: null,
  editTimer: null,
  editing: false,
  editAgain: false,
  editFails: 0,
  lastEditAt: 0,
  lastEmbedJson: '',
  fallbackSent: false,
};

const discordMd = (text) => String(text).replace(/([\\*_~`|>])/g, '\\$1');
const minutesText = (ms) => (ms < 60 * 1000 ? 'unter 1 Min.' : `${Math.round(ms / 60000)} Min.`);

// Stand pro Server (nur Server mit Verbindungen; vom Benutzer gestoppte zaehlen nicht mit)
function startupServerStates() {
  const out = [];
  for (const sv of servers) {
    const keys = allConnKeys().filter((k) => connServerId(k) === sv.id);
    if (!keys.length) continue;
    const active = keys.filter((k) => !(connSettings(k) || {}).stopped);
    const isOnline = (k) => bots[k] && bots[k].status === 'online';
    const elsewhere = keys.filter(isStoppedElsewhere).length;
    out.push({ sv, total: active.length, online: active.filter(isOnline).length, stopped: keys.length - active.length - elsewhere, elsewhere, missing: active.filter((k) => !isOnline(k)) });
  }
  return out;
}

function startupEmbed() {
  const r = startupReport;
  const base = { timestamp: r.startedIso || new Date().toISOString() };
  if (!r.active && !r.result) return { ...base, title: '🟢 AFK-Manager gestartet', description: r.intro, color: DISCORD_COLOR_OK };
  const states = startupServerStates();
  const lines = states.map(({ sv, total, online, stopped, elsewhere, missing }) => {
    const name = `**${discordMd(sv.name)}**`;
    const extra = [stopped ? `+${stopped} gestoppt` : '', elsewhere ? `+${elsewhere} anderswo eingeloggt` : ''].filter(Boolean).join(', ');
    if (total === 0) return `⏹️ ${name}: ${elsewhere && !stopped ? 'anderswo eingeloggt' : 'alle gestoppt'}`;
    return startupLine(r, sv, name, total, online, extra ? ` (${extra})` : '', missing);
  });
  const list = lines.join('\n');
  return startupEmbedFrom(r, base, states, list);
}

// Eine Zeile pro Server in der Start-Meldung
function startupLine(r, sv, name, total, online, extra, missing) {
  const d = r.done[sv.id];
  if (d) return `✅ ${name}: ${d.total}/${d.total} online${extra}`;
  if (r.result === 'timeout') {
    const names = missing.map((k) => discordMd(connUser(k)));
    const fehlt = names.length > 8 ? `${names.slice(0, 8).join(', ')} und ${names.length - 8} weitere` : names.join(', ');
    return `⚠️ ${name}: ${online}/${total} online${extra} – fehlt: ${fehlt}`;
  }
  return `⏳ ${name}: ${online}/${total} online${extra}`;
}

function startupEmbedFrom(r, base, states, list) {
  const sumTotal = states.reduce((n, x) => n + x.total, 0);
  const sumStopped = states.reduce((n, x) => n + x.stopped, 0);
  const sumElsewhere = states.reduce((n, x) => n + x.elsewhere, 0);
  const stoppedText = (sumStopped ? `, ${sumStopped} bleiben gestoppt` : '') + (sumElsewhere ? `, ${sumElsewhere} anderswo eingeloggt` : '');
  const sumOnline = states.reduce((n, x) => n + (r.done[x.sv.id] ? x.total : x.online), 0);
  if (r.result === 'ok') {
    const aktiv = states.filter((x) => x.total > 0);
    const wo = aktiv.length > 1 ? `auf allen ${aktiv.length} Servern` : `auf ${aktiv[0] ? aktiv[0].sv.name : 'dem Server'}`;
    return {
      ...base,
      title: '🟢 AFK-Manager gestartet – alle Accounts online',
      description: `Alle ${sumTotal} Account(s) ${wo} sind online (nach ${minutesText(r.finishedAt - r.startedAt)})${stoppedText}.\n\n${list}`,
      color: DISCORD_COLOR_OK,
    };
  }
  if (r.result === 'timeout') {
    return {
      ...base,
      title: '🟡 AFK-Manager gestartet – nicht alle online',
      description: `Nach ${minutesText(r.finishedAt - r.startedAt)} sind ${sumOnline}/${sumTotal} Accounts online${stoppedText}. ` +
        'Sobald die übrigen da sind, kommt für den Server „Alle Accounts wieder online“.\n\n' + list,
      color: DISCORD_COLOR_WARN,
    };
  }
  return { ...base, title: '🟢 AFK-Manager gestartet', description: `${r.intro}\n\n${list}`, color: DISCORD_COLOR_OK };
}

function startStartupReport(intro, willStart) {
  const r = startupReport;
  r.intro = intro;
  r.startedAt = Date.now();
  r.startedIso = new Date(r.startedAt).toISOString();
  r.active = !!willStart;
  if (r.active) r.timeoutTimer = setTimeout(() => finishStartupReport('timeout'), STARTUP_REPORT_MAX_MS);
  Promise.resolve(discordSend('notify', { embeds: [startupEmbed()] }))
    .then((msg) => { r.msg = msg || null; })
    .catch(() => { r.msg = null; })
    .then(() => {
      r.msgSettled = true;
      if (r.active || r.result) scheduleStartupEdit(!r.active);
    });
}

// Aufgerufen bei jeder Aenderung (ueber checkAllOnlineMessages)
function updateStartupReport() {
  const r = startupReport;
  if (!r.active) return;
  const states = startupServerStates();
  for (const x of states) {
    if (r.done[x.sv.id] || x.total === 0 || x.online < x.total) continue;
    r.done[x.sv.id] = { total: x.total, at: Date.now() };
    // erledigt: kein "Alle Accounts wieder online" mehr fuer diesen Start
    const st = onlineState[x.sv.id] || (onlineState[x.sv.id] = { last: null, downSince: null, notable: true });
    st.notable = false;
  }
  if (states.every((x) => x.total === 0 || r.done[x.sv.id])) finishStartupReport('ok');
  else scheduleStartupEdit(false);
}

function finishStartupReport(result) {
  const r = startupReport;
  if (!r.active) return;
  r.active = false;
  r.result = result;
  r.finishedAt = Date.now();
  clearTimeout(r.timeoutTimer);
  if (result === 'ok') {
    console.log(`Start: alle Accounts online (nach ${minutesText(r.finishedAt - r.startedAt)})`);
  } else {
    const fehlt = startupServerStates().filter((x) => !r.done[x.sv.id] && x.total > 0).map((x) => `${x.sv.name}: ${x.missing.map(connUser).join(', ')}`);
    console.log(`Start: nach ${minutesText(r.finishedAt - r.startedAt)} noch nicht alle online (${fehlt.join('; ')})`);
  }
  scheduleStartupEdit(true);
}

function scheduleStartupEdit(final) {
  const r = startupReport;
  if (!r.msgSettled) return; // Start-Meldung noch unterwegs - danach wird nachgezogen
  if (!r.msg) {
    // per Webhook gesendet (nicht bearbeitbar): am Ende EINE Meldung fuer alle Server
    if (final && !r.fallbackSent && r.result) {
      r.fallbackSent = true;
      sendDiscordEmbed(startupEmbed());
    }
    return;
  }
  if (r.editTimer) {
    if (!final) return;
    clearTimeout(r.editTimer);
    r.editTimer = null;
  }
  const wait = final ? 0 : Math.max(0, r.lastEditAt + STARTUP_EDIT_GAP_MS - Date.now());
  r.editTimer = setTimeout(() => {
    r.editTimer = null;
    doStartupEdit();
  }, wait);
}

async function doStartupEdit() {
  const r = startupReport;
  if (!r.msg) return;
  if (r.editing) { r.editAgain = true; return; }
  const embed = startupEmbed();
  const json = JSON.stringify(embed);
  if (json === r.lastEmbedJson) return;
  r.editing = true;
  r.lastEditAt = Date.now();
  try {
    await r.msg.edit({ embeds: [embed] });
    r.lastEmbedJson = json;
    r.editFails = 0;
  } catch (e) {
    r.editFails++;
    console.warn(`Discord: Start-Meldung konnte nicht aktualisiert werden (${e.message})`);
    // Endstand nicht verlieren: spaeter nochmal (z.B. wenn Discord kurz weg war)
    if (!r.active && r.editFails <= 10) setTimeout(() => scheduleStartupEdit(true), 60 * 1000);
  } finally {
    r.editing = false;
  }
  if (r.editAgain) {
    r.editAgain = false;
    scheduleStartupEdit(!r.active);
  }
}

// "Alle offline" / "Alle wieder online" pro Server. Ruhiger als frueher: "wieder online" kommt
// nur nach einem richtigen Ausfall - nach "Alle offline", nach einem Massen-Kick (Server-Neustart),
// nach dem Start des Managers oder wenn mindestens ein Account laenger als
// DISCORD_ALL_ONLINE_AFTER_MIN Minuten (Standard 10) weg war. Ein einzelner Account, der kurz
// die Verbindung verliert und gleich wieder da ist, loest keine Meldung mehr aus.
const ALL_ONLINE_AFTER_MS = Math.max(0, parseFloat(process.env.DISCORD_ALL_ONLINE_AFTER_MIN || '10') || 0) * 60 * 1000;
const onlineState = {}; // serverId -> { last, downSince, notable }
function markNotableOutage(serverId) {
  const st = onlineState[serverId];
  if (st) st.notable = true;
}
function checkAllOnlineMessages() {
  // Server, die noch im Start-Bericht stecken, bekommen kein eigenes "Alle Accounts wieder online"
  const coveredByStartup = {};
  if (startupReport.active) for (const sv of servers) coveredByStartup[sv.id] = !startupReport.done[sv.id];
  updateStartupReport();
  for (const sv of servers) {
    const keys = allConnKeys().filter((k) => connServerId(k) === sv.id);
    const total = keys.length;
    const isOnline = (k) => bots[k] && bots[k].status === 'online';
    const online = keys.filter(isOnline).length;
    // "Alle" = alle, die laufen sollen: mit dem Stop-Knopf gestoppte Verbindungen zaehlen nicht mit
    // (sonst kaeme fuer einen Server mit einem gestoppten Account nie "Alle wieder online").
    // "Anderswo eingeloggt" zaehlt mit - das ist ein Ausfall, kein absichtliches Stoppen.
    const active = keys.filter((k) => !isUserStopped(k));
    const activeTotal = active.length;
    const activeOnline = active.filter(isOnline).length;
    const stoppedCount = total - activeTotal;
    // Neu: der Start des Managers zaehlt als Ausfall (-> "Alle wieder online", sobald alle da sind)
    const st = onlineState[sv.id] || (onlineState[sv.id] = { last: null, downSince: null, notable: true });
    const where = ` (${sv.name})`; // auch beim Standardserver, damit klar ist, welcher gemeint ist
    if (activeOnline < activeTotal && st.downSince === null) st.downSince = Date.now();
    if (st.last !== null && total > 0) {
      if (online === 0 && st.last > 0) {
        const causedByRecentKicks = Date.now() - (lastMassKickAt[sv.id] || 0) < KICK_BATCH_WINDOW_MS + 2000;
        if (!causedByRecentKicks) {
          sendDiscordEmbed({
            title: `🔴 Alle Accounts offline${where}`,
            description: `Kein Account ist gerade mit ${sv.name} verbunden.`,
            color: DISCORD_COLOR_DANGER,
          });
        }
        st.notable = true;
      } else if (activeTotal > 0 && activeOnline === activeTotal && st.last < activeTotal) {
        const longOutage = st.downSince !== null && Date.now() - st.downSince >= ALL_ONLINE_AFTER_MS;
        if ((st.notable || longOutage) && !coveredByStartup[sv.id]) {
          sendDiscordEmbed({
            title: `🟢 Alle Accounts wieder online${where}`,
            description: `${activeOnline}/${activeTotal} Accounts sind verbunden.${stoppedCount ? ` (${stoppedCount} gestoppt)` : ''}`,
            color: DISCORD_COLOR_OK,
          });
        }
        st.notable = false;
      }
    }
    if (activeOnline >= activeTotal) {
      st.downSince = null;
      // komplett, ohne dass etwas fehlte (z.B. der Fehlende wurde gestoppt): nichts mehr offen
      if (activeTotal > 0) st.notable = false;
    }
    st.last = online;
  }
}

function broadcastAccountList() {
  // Jeder verbundene Client bekommt seine EIGENE, nach seiner Rolle gefilterte Liste
  for (const socket of io.sockets.sockets.values()) {
    socket.emit('accounts', accountListForClient(socket.user));
  }
  // Die echte, globale Chat-Quelle wird bewusst UNGEFILTERT an alle gesendet (Transparenz),
  // auch wenn sie fuer eingeschraenkte Nutzer nicht in ihrer eigenen Liste auftaucht.
  io.emit('chat-status', { primary: getPrimaryUsername(), active: isPrimaryRunning(), servers: chatStatusAll() });

  checkAllOnlineMessages();
  if (discordStatus) discordStatus.changed();
}

// ---------- Chat-Farben ----------
// Minecraft-Chat als farbige Stuecke fuer das Dashboard: [{ t: Text, c: '#RRGGBB', b, i, u, s }].
// Die Nachricht wird als Baum durchlaufen wie im Spiel: ein Teil erbt Farbe und Format von
// seinem Eltern-Teil (nicht vom Nachbarn), Uebersetzungen ("<%s> %s") werden mit der Sprache
// des Bots aufgeloest. §-Codes, die Plugins direkt in den Text schreiben (auch Hex als §#RRGGBB
// oder §x§R§R§G§G§B§B), gelten bis zum Ende dieses Textteils. Es kommen nur geprueft harmlose
// Werte heraus (Farbe nur als #RRGGBB, der Text wird im Browser escaped).
const MC_COLOR_CODES = {
  0: '#000000', 1: '#0000AA', 2: '#00AA00', 3: '#00AAAA', 4: '#AA0000', 5: '#AA00AA', 6: '#FFAA00', 7: '#AAAAAA',
  8: '#555555', 9: '#5555FF', a: '#55FF55', b: '#55FFFF', c: '#FF5555', d: '#FF55FF', e: '#FFFF55', f: '#FFFFFF',
};
const MC_COLOR_NAMES = {
  black: '#000000', dark_blue: '#0000AA', dark_green: '#00AA00', dark_aqua: '#00AAAA', dark_red: '#AA0000',
  dark_purple: '#AA00AA', gold: '#FFAA00', gray: '#AAAAAA', dark_gray: '#555555', blue: '#5555FF',
  green: '#55FF55', aqua: '#55FFFF', red: '#FF5555', light_purple: '#FF55FF', yellow: '#FFFF55', white: '#FFFFFF',
};
const CHAT_SEGMENTS_MAX = 200;
const CHAT_TEXT_MAX = 4000;

function pushChatSeg(out, text, style) {
  if (!text || out.total >= CHAT_TEXT_MAX) return;
  const t = text.slice(0, CHAT_TEXT_MAX - out.total);
  out.total += t.length;
  const last = out.segs[out.segs.length - 1];
  const same = last && last.c === style.c && !!last.b === !!style.b && !!last.i === !!style.i && !!last.u === !!style.u && !!last.s === !!style.s && last.h === style.h && last.q === style.q;
  if (same) { last.t += t; return; }
  if (out.segs.length >= CHAT_SEGMENTS_MAX) return;
  const seg = { t };
  if (style.c) seg.c = style.c;
  if (style.b) seg.b = 1;
  if (style.i) seg.i = 1;
  if (style.u) seg.u = 1;
  if (style.s) seg.s = 1;
  if (style.h !== undefined) seg.h = style.h; // Nummer des Popups (out.hovers)
  if (style.q !== undefined) seg.q = style.q; // Klick: Text fuer die Eingabe
  out.segs.push(seg);
}

// ---------- Popups im Chat (Hover-Text wie im Spiel beim Draufzeigen) ----------
// Bis 1.21.4 "hoverEvent" ({ action, contents } bzw. alt { action, value }), ab 1.21.5 "hover_event"
// ({ action: 'show_text', value } / { action: 'show_item', id, count, components } /
// { action: 'show_entity', id, uuid, name }). prismarine-chat behaelt die Rohdaten in .json.
const CHAT_HOVERS_MAX = 24;
const CHAT_HOVER_TEXT_MAX = 700;
const CHAT_HOVER_LORE_MAX = 10;
function rawHover(node) {
  const j = node && node.json && typeof node.json === 'object' ? node.json : node;
  const h = (j && (j.hover_event || j.hoverEvent)) || null;
  return h && typeof h === 'object' && typeof h.action === 'string' ? h : null;
}
function hoverSegs(component, lang) {
  if (component === undefined || component === null) return null;
  const out = { segs: [], total: CHAT_TEXT_MAX - CHAT_HOVER_TEXT_MAX, noHover: true };
  walkChatNode(component, {}, out, lang, 0);
  return out.segs.length ? out.segs : null;
}
function hoverItemName(id) {
  const n = typeof id === 'string' ? id.replace(/^minecraft:/, '') : '';
  return /^[a-z0-9_.\-/]{1,64}$/.test(n) ? n : null;
}
function hoverLabel(lang, kind, name) {
  if (!name) return null;
  const keys = kind === 'entity' ? [`entity.minecraft.${name}`] : [`item.minecraft.${name}`, `block.minecraft.${name}`];
  for (const k of keys) if (lang && typeof lang[k] === 'string') return lang[k];
  return name.replace(/_/g, ' ');
}
function parseHover(h, lang) {
  const action = h.action;
  if (action === 'show_text') {
    const segs = hoverSegs(h.contents !== undefined ? h.contents : h.value, lang);
    return segs ? { k: 'text', segs } : null;
  }
  if (action === 'show_item') {
    const d = h.contents && typeof h.contents === 'object' ? h.contents : h;
    const name = hoverItemName(d.id);
    if (!name) return null;
    const out = { k: 'item', id: name, label: hoverLabel(lang, 'item', name) };
    const count = Number(d.count !== undefined ? d.count : d.Count);
    if (Number.isInteger(count) && count > 1 && count <= 99) out.count = count;
    const comps = d.components && typeof d.components === 'object' ? d.components : null;
    if (comps) {
      const nm = comps['minecraft:custom_name'] !== undefined ? comps['minecraft:custom_name'] : comps.custom_name;
      const nameSegs = hoverSegs(nm, lang);
      if (nameSegs) out.name = nameSegs;
      const lore = comps['minecraft:lore'] || comps.lore;
      if (Array.isArray(lore)) {
        const lines = lore.slice(0, CHAT_HOVER_LORE_MAX).map((l) => hoverSegs(l, lang) || [{ t: '' }]);
        if (lines.length) out.lore = lines;
      }
    }
    return out;
  }
  if (action === 'show_entity') {
    const d = h.contents && typeof h.contents === 'object' ? h.contents : h;
    // ab 1.21.5: id = Art, uuid = UUID; vorher: type = Art, id = UUID
    const type = hoverItemName(d.uuid !== undefined ? d.id : d.type);
    const rawId = d.uuid !== undefined ? d.uuid : d.id;
    const out = { k: 'entity' };
    if (type) { out.type = type; out.label = hoverLabel(lang, 'entity', type); }
    const nameSegs = hoverSegs(d.name, lang);
    if (nameSegs) out.name = nameSegs;
    if (typeof rawId === 'string' && /^[0-9a-fA-F-]{32,36}$/.test(rawId)) out.uuid = rawId.toLowerCase();
    return out.type || out.name ? out : null;
  }
  return null;
}
function registerHover(out, node, lang) {
  if (out.noHover || !out.hovers || out.hovers.length >= CHAT_HOVERS_MAX) return undefined;
  const h = rawHover(node);
  if (!h) return undefined;
  let parsed = null;
  try { parsed = parseHover(h, lang); } catch (e) { parsed = null; }
  if (!parsed) return undefined;
  out.hovers.push(parsed);
  return out.hovers.length - 1;
}

// ---------- Klick im Chat: Befehl in die Eingabe ----------
// "suggest_command" legt im Spiel beim Anklicken einen Text in die Chat-Eingabe, abschicken muss
// man ihn selbst. Bis 1.21.4 "clickEvent" ({ action, value }), ab 1.21.5 "click_event"
// ({ action, command }). Andere Klick-Aktionen (Befehl sofort ausfuehren, Links) bleiben ohne Funktion.
const CHAT_SUGGEST_MAX = 256; // so viel passt im Spiel in die Eingabe
// undefined = der Teil hat keine eigene Klick-Aktion (dann gilt die vom Eltern-Teil),
// null = eine andere Aktion (die vom Eltern-Teil gilt dann nicht)
function clickSuggestion(node) {
  const j = node && node.json && typeof node.json === 'object' ? node.json : node;
  const c = j && (j.click_event || j.clickEvent);
  if (!c || typeof c !== 'object' || typeof c.action !== 'string') return undefined;
  if (c.action.replace(/^minecraft:/, '') !== 'suggest_command') return null;
  const text = typeof c.command === 'string' ? c.command : c.value;
  if (typeof text !== 'string') return null;
  return text.replace(/[\u0000-\u001f\u007f§]/g, '').slice(0, CHAT_SUGGEST_MAX) || null;
}

// Text mit §-Codes (gelten bis zum Ende dieses Textteils, §r = zurueck zum Stil des Teils)
function pushLegacyText(out, text, base) {
  let style = { ...base };
  let buf = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '§' && i + 1 < text.length) {
      const code = text[i + 1].toLowerCase();
      const hex = text.slice(i + 2, i + 8);
      const bungee = text.slice(i + 2, i + 14);
      let next = null;
      let skip = 1;
      if (code === '#' && /^[0-9a-fA-F]{6}$/.test(hex)) { next = { c: `#${hex.toUpperCase()}`, h: base.h, q: base.q }; skip = 7; }
      else if (code === 'x' && /^(§[0-9a-fA-F]){6}$/.test(bungee)) { next = { c: `#${bungee.replace(/§/g, '').toUpperCase()}`, h: base.h, q: base.q }; skip = 13; }
      else if (MC_COLOR_CODES[code]) next = { c: MC_COLOR_CODES[code], h: base.h, q: base.q }; // Farbe setzt Formate zurueck (Popup und Klick bleiben)
      else if (code === 'r') next = { ...base };
      else if (code === 'l') next = { ...style, b: true };
      else if (code === 'o') next = { ...style, i: true };
      else if (code === 'n') next = { ...style, u: true };
      else if (code === 'm') next = { ...style, s: true };
      else if (code === 'k') next = style; // "verschleiert" - einfach normal anzeigen
      if (next) {
        pushChatSeg(out, buf, style);
        buf = '';
        style = next;
        i += skip;
        continue;
      }
    }
    buf += ch;
  }
  pushChatSeg(out, buf, style);
}

function chatFlag(v, inherited) {
  if (v === undefined || v === null) return inherited;
  return v === true || v === 'true' || v === 1;
}

function walkChatNode(node, parent, out, lang, depth) {
  if (node === undefined || node === null || depth > 24 || out.total >= CHAT_TEXT_MAX) return;
  if (typeof node === 'string' || typeof node === 'number') { pushLegacyText(out, String(node), parent); return; }
  if (typeof node !== 'object') return;
  // Liste von Teilen (z.B. als Popup-Text): der Reihe nach, im Stil des Eltern-Teils
  if (Array.isArray(node)) {
    for (const part of node.slice(0, 200)) walkChatNode(part, parent, out, lang, depth + 1);
    return;
  }
  let c = parent.c;
  if (typeof node.color === 'string') {
    if (/^#[0-9a-fA-F]{6}$/.test(node.color)) c = node.color.toUpperCase();
    else if (MC_COLOR_NAMES[node.color]) c = MC_COLOR_NAMES[node.color];
    else if (node.color === 'reset') c = undefined;
  }
  const ownHover = registerHover(out, node, lang);
  const ownClick = out.noHover ? undefined : clickSuggestion(node);
  const style = {
    c,
    b: chatFlag(node.bold, parent.b),
    i: chatFlag(node.italic, parent.i),
    u: chatFlag(node.underlined, parent.u),
    s: chatFlag(node.strikethrough, parent.s),
    h: ownHover !== undefined ? ownHover : parent.h, // Popup gilt auch fuer die Teile darin
    q: ownClick !== undefined ? ownClick || undefined : parent.q, // Klick genauso
  };
  if (typeof node.text === 'string' || typeof node.text === 'number') {
    pushLegacyText(out, String(node.text), style);
  } else if (typeof node[''] === 'string' || typeof node[''] === 'number') {
    // ab 1.21.5 (NBT): Text ohne eigenen Stil in einer gemischten Liste steht als { "": "..." }
    pushLegacyText(out, String(node['']), style);
  } else if (typeof node.translate === 'string') {
    // Uebersetzung: Platzhalter %s / %1$s mit den with-Teilen fuellen, der Rest im Stil des Teils
    const args = Array.isArray(node.with) ? node.with : [];
    let format = lang && typeof lang[node.translate] === 'string' ? lang[node.translate] : null;
    if (format === null) format = typeof node.fallback === 'string' ? node.fallback : node.translate;
    let pos = 0;
    let next = 0;
    const re = /%(?:(\d+)\$)?([sd%])/g;
    let m;
    while ((m = re.exec(format)) !== null) {
      pushLegacyText(out, format.slice(pos, m.index), style);
      if (m[2] === '%') pushChatSeg(out, '%', style);
      else {
        const idx = m[1] ? parseInt(m[1], 10) - 1 : next++;
        walkChatNode(args[idx], style, out, lang, depth + 1);
      }
      pos = re.lastIndex;
    }
    pushLegacyText(out, format.slice(pos), style);
  } else if (typeof node.selector === 'string') {
    pushChatSeg(out, node.selector, style);
  } else if (typeof node.keybind === 'string') {
    pushChatSeg(out, node.keybind, style);
  }
  if (Array.isArray(node.extra)) {
    for (const child of node.extra) walkChatNode(child, style, out, lang, depth + 1);
  }
}

// Farbige Stuecke einer Chatnachricht - oder null, wenn nichts farbig/formatiert ist
function chatSegments(jsonMsg, lang) {
  try {
    const out = { segs: [], total: 0, hovers: [] };
    walkChatNode(jsonMsg, {}, out, lang, 0);
    // Popups: beim ersten Stueck steht der Inhalt, weitere Stuecke desselben Popups verweisen mit
    // ihrer Nummer darauf (h: Zahl = Stelle des ersten Stuecks)
    const firstAt = new Map();
    out.segs.forEach((seg, idx) => {
      if (seg.h === undefined) return;
      const hv = out.hovers[seg.h];
      if (!hv) { delete seg.h; return; }
      if (firstAt.has(seg.h)) seg.h = firstAt.get(seg.h);
      else { firstAt.set(seg.h, idx); seg.h = hv; }
    });
    // Klick-Texte genauso: beim ersten Stueck der Text, danach nur noch dessen Nummer
    const firstClick = new Map();
    out.segs.forEach((seg, idx) => {
      if (seg.q === undefined) return;
      if (firstClick.has(seg.q)) seg.q = firstClick.get(seg.q);
      else if (firstClick.size >= CHAT_HOVERS_MAX) delete seg.q;
      else firstClick.set(seg.q, idx);
    });
    return out.segs.some((x) => x.c || x.b || x.i || x.u || x.s || x.h !== undefined || x.q !== undefined) ? out.segs : null;
  } catch (e) {
    return null;
  }
}

function logChat(username, text, segs) {
  console.log(`[${username}] ${text}`);
  const serverId = connServerId(username);
  if (serverId !== DEFAULT_SERVER_ID) {
    // Weiterer Server: ins Dashboard und - falls in der Verwaltung ein Kanal eingetragen ist -
    // nach Discord (Erweiterungen bekommen ihn nur mit onChat(fn, { alleServer: true }))
    if (username === chatSourceOf(serverId)) {
      const entry = { username, text, ts: Date.now(), server: serverId };
      if (segs) entry.segs = segs;
      chatHistory.push(entry);
      pruneChatHistory();
      io.emit('chat', entry);
      queueDiscordChatLine(text, entry.ts, serverId);
      notifyChatListeners(connUser(username), text, entry.ts, serverId);
    }
    return;
  }
  // Nur Nachrichten des primaeren Accounts werden an die Clients gesendet/gespeichert
  if (username === getPrimaryUsername()) {
    const entry = { username, text, ts: Date.now(), server: DEFAULT_SERVER_ID };
    if (segs) entry.segs = segs;
    chatHistory.push(entry);
    pruneChatHistory();
    io.emit('chat', entry);
    queueDiscordChatLine(text, entry.ts, DEFAULT_SERVER_ID);
    notifyChatListeners(username, text, entry.ts, DEFAULT_SERVER_ID);
  }
}

// ---------- Bot-Steuerung ----------
function startBot(username) {
  // Haengt noch eine "anderswo eingeloggt"-Meldung mit Start-Knopf? Dann jetzt aktualisieren.
  if (!(bots[username] && bots[username].bot)) resolveElsewhereNotice(username);
  if (isBedrockAccount(username)) {
    startBedrockBot(username);
    return;
  }
  const acc = accountOf(username);
  const target = serverOf(username);
  if (!acc || !target || !connSettings(username)) return;
  if (bots[username] && bots[username].bot) return; // laeuft schon

  // Gehoert zu genau diesem Verbindungsversuch - damit Codes aus alten Versuchen erkannt werden
  const attempt = { ref: null };
  const options = {
    host: target.host,
    port: target.javaPort,
    // Wichtig: hier den FESTEN Cache-Schluessel verwenden, nicht den (aenderbaren)
    // Anzeigenamen - sonst denkt die Login-Bibliothek nach einem Umbenennen, es sei ein
    // komplett neuer Account, und verlangt einen neuen Microsoft-Login.
    username: acc.authCacheId,
    auth: 'microsoft',
    // Fest eingetragen statt ueber "prismarine-auth" importiert, damit unser eigener Code
    // KEINE eigene Versionsanforderung an diese Bibliothek stellt - die soll komplett von
    // mineflayer/minecraft-protocol vorgegeben werden. Sonst installiert npm zwei
    // widerspruechliche Versionen nebeneinander, und die alte (fehlerhafte) landet dort,
    // wo der eigentliche Login stattfindet (siehe: "device_code has already been used"-Bug).
    authTitle: '00000000441cc96b', // = Titles.MinecraftNintendoSwitch
    deviceType: 'Nintendo',
    flow: 'live',
    // Kleine Sichtweite (siehe MC_VIEW_DISTANCE oben): der Server schickt dem Bot dann nur
    // noch die Chunks und Entities direkt um ihn herum statt der halben Welt.
    viewDistance: MC_VIEW_DISTANCE,
    // Verhindert, dass die Bibliothek bei jedem nicht ganz lesbaren Paket den KOMPLETTEN
    // Paketinhalt (JSON + Hex-Dump, ~600 Zeichen) in die Konsole schreibt. Bei vielen Bots
    // sind das hunderte Zeilen pro Sekunde, die den Prozess ausbremsen (Konsolenausgabe
    // blockiert unter Linux) und die SD-Karte fuellen. Die Pakete selbst werden
    // weiterhin ganz normal verarbeitet.
    hideErrors: true,
    // Die Bibliothek liefert snake_case Felder (user_code, verification_uri, expires_in)
    onMsaCode: (data) => handleMsaCode(username, attempt, data, connLabel(username)),
  };

  if (reconnectTimers[username]) {
    clearTimeout(reconnectTimers[username]);
    delete reconnectTimers[username];
  }

  const bot = mineflayer.createBot(options);
  attempt.ref = bot;
  // Fuer die Log-Zeile beim Verbindungsende: wie lange war er drin, und was kam zuletzt?
  let loggedInAt = 0;
  let lastKick = null; // { reason, at }
  let lastError = null; // { message, at }
  bots[username] = {
    bot,
    status: 'verbinde...',
    hideTimer: null, autoChatTimers: [],
    manualStop: false,
    // Merkt sich, ob es innerhalb DIESER Verbindung schon einen Spawn gab. Wichtig, weil
    // 'spawn' bei mineflayer nicht nur beim (Re-)Connect feuert, sondern auch bei jedem
    // Dimensionswechsel (Nether/End/Overworld) - /hide soll aber nur einmal pro echtem
    // Reconnect kommen, nicht bei jedem Dimensionswechsel.
    hasSpawnedThisConnection: false,
    // Boot fahren (Steuerung): rechnet die Bootsfahrt wie das Spiel und meldet die Position
    boat: ingame.createBoatDriver(bot, (m) => console.log(`[${username}] ${m}`)),
  };
  ingame.trackVehicle(bot); // Aussteigen richtig mitbekommen (sonst "im Boot" obwohl ausgestiegen)
  ingame.trackWorldName(bot); // fuer die Anzeige "Welt: ..." in der Bewegung

  // Sicherheitsnetz pro Account: kommt nach JAVA_CONNECT_GUARD_MS kein Login (und ist kein Login-Code
  // offen), wird der Versuch abgebrochen und neu gestartet. Faengt alles ab, wobei weder 'login' noch
  // 'end' kommt - auch nach einer Code-Eingabe, wo das Netz der Warteschlange nicht mehr gilt.
  let connectSince = Date.now();
  const connectGuard = setInterval(() => {
    const st = bots[username];
    if (!st || st.bot !== bot || loggedInAt) { clearInterval(connectGuard); return; }
    if (st.msaTimer) { connectSince = Date.now(); return; } // wartet auf die Code-Eingabe
    if (Date.now() - connectSince < JAVA_CONNECT_GUARD_MS) return;
    clearInterval(connectGuard);
    const min = Math.round(JAVA_CONNECT_GUARD_MS / 60000);
    logChat(username, `--- nach ${min} Minuten immer noch kein Login - Verbindungsversuch wird abgebrochen und neu gestartet ---`);
    forceKillBot(username);
    connectionEnded(`kein Login nach ${min} Minuten`);
  }, Math.min(15000, JAVA_CONNECT_GUARD_MS / 4));
  // Dialoge vom Server (eigene Fenster mit Text, Eingaben und Knoepfen, ab 1.21.6) fuers Dashboard
  dialoge.trackDialogs(bot, { onLog: (m) => console.log(`[${username}] [Dialog] ${m}`) });
  mapStore.track(bot, () => connServerId(username));
  // Wer kommt neu in die Spielerliste? (fuer die Pruefung vor dem Reconnect anderer Accounts)
  if (ELSEWHERE_TABLIST) {
    bot.on('playerJoined', (player) => {
      const st = bots[username];
      if (!st || st.bot !== bot || !st.tabListSince || Date.now() - st.tabListSince < TABLIST_SETTLE_MS) return;
      noteTabListJoin(connServerId(username), player);
    });
  }
  broadcastAccountList();
  // Microsoft-Login fertig (z.B. Code eingegeben) - der Login beim Server kommt erst danach
  if (bot._client && typeof bot._client.on === 'function') {
    bot._client.on('session', (session) => {
      // Echter Minecraft-Name (frisch von Mojang) - siehe scheduleAutoRename
      noteReportedName(username, bot, (session && session.selectedProfile && session.selectedProfile.name) || bot._client.username);
      msaAuthDone(username, bot);
    });
  }

  bot.on('login', () => {
    if (bots[username]?.bot !== bot) return; // Event von einem bereits verworfenen alten Bot-Objekt
    bots[username].status = 'online';
    if (!loggedInAt) loggedInAt = Date.now();
    // Nach jedem Login baut mineflayer die Spielerliste neu auf (alle gelten kurz als "neu")
    bots[username].tabListSince = Date.now();
    markOnline(username);
    scheduleAutoRename(username, bot); // Name bei Minecraft geaendert? -> gleich umbenennen
    // Erst wenn er KICK_REARM_MS am Stueck online bleibt, ist der naechste Kick wieder eine Meldung wert
    if (bots[username].kickRearmTimer) clearTimeout(bots[username].kickRearmTimer);
    bots[username].kickRearmTimer = setTimeout(() => {
      if (bots[username]) bots[username].kickRearmTimer = null;
      if (bots[username]?.bot === bot && bots[username].status === 'online') delete kickNotifyThrottle[username];
    }, KICK_REARM_MS);
    // Haupt-Thread entlasten (siehe java-entlastung.js): Block-Aenderungen schlank verarbeiten,
    // Physik pausieren, solange er nur still steht
    if (MC_LEAN_BLOCK_UPDATES) javaEntlastung.attachLeanBlockUpdates(bot, { counter: javaBlockCounter });
    if (MC_PHYSICS_PAUSE) javaEntlastung.attachIdlePhysics(bot);

    // Falls dieser Account eigentlich die gewuenschte Chat-Quelle ist, aber gerade temporaer
    // verdraengt wurde (z.B. weil er woanders eingeloggt war) -> jetzt automatisch zurueckwechseln
    const acc = connSettings(username);
    if (!isDefaultConn(username)) {
      // Chat-Quelle gibt es bisher nur fuer den Standardserver
    } else if (acc && acc.preferredChatSource && getPrimaryUsername() !== username) {
      makeAccountPrimary(username);
      logChat(username, `--- ist wieder online, Chat-Quelle automatisch zurueck auf ${username} gewechselt ---`);
    } else {
      reevaluateChatSource();
    }

    broadcastAccountList();
    logChat(username, '--- eingeloggt ---');
    io.emit('msa-code-clear', { username });
    msaLoginSucceeded(username);

    if (currentlyProcessing === username) {
      if (sequentialWatchdogTimer) {
        clearTimeout(sequentialWatchdogTimer);
        sequentialWatchdogTimer = null;
      }
      // Eingeloggt -> den Platz erst abgeben, wenn er nach SEQUENTIAL_STEP_DELAY_MS noch online ist.
      // Fliegt er vorher raus, ist es ein Fehlschlag (connectionEnded: derselbe nochmal).
      holdUntilSettled(username, bot);
    }
  });

  bot.on('spawn', () => {
    if (bots[username]?.bot !== bot) return;
    const state = bots[username];

    // Nur beim ERSTEN Spawn dieser Verbindung reagieren - weitere 'spawn'-Events (z.B. durch
    // einen Dimensionswechsel Nether/End/Overworld) sollen KEINE erneuten Auto-Chats ausloesen.
    if (state.hasSpawnedThisConnection) return;
    state.hasSpawnedThisConnection = true;
    logChat(username, '--- gespawnt (steht jetzt tatsaechlich in der Welt) ---');

    const acc = connSettings(username);

    if (acc && acc.everJoined && Array.isArray(acc.autoChat) && acc.autoChat.length > 0) {
      // Auto-Chat-Aktionen ausfuehren: fuer jede Aktion einen eigenen Timer setzen
      if (state.autoChatTimers) state.autoChatTimers.forEach(clearTimeout);
      state.autoChatTimers = acc.autoChat.map(({ text, delaySeconds }) =>
        setTimeout(() => {
          const s = bots[username];
          if (s && s.bot && s.bot === bot) {
            s.bot.chat(text);
            logChat(username, `${text} (Auto-Chat nach ${delaySeconds}s)`);
          }
        }, (delaySeconds || 0) * 1000)
      );
    }

    if (acc && !acc.everJoined) {
      acc.everJoined = true;
      saveConnSettings(username);
    }
  });

  bot.on('message', (jsonMsg) => {
    if (bots[username]?.bot !== bot) return;
    // Alle Accounts sind auf demselben Server und sehen denselben Chat. logChat wertet
    // aber nur den Chat der Chat-Quelle aus (Webseite, Verlauf, Discord-Spiegel) - bei allen
    // anderen blieb nur eine doppelte Zeile in der Konsole uebrig. Bei vielen Accounts war
    // das jede Chatnachricht 15-20x im Log. Statusmeldungen ("--- eingeloggt ---" usw.)
    // laufen weiterhin fuer jeden Account ueber logChat.
    if (username !== chatSourceOf(connServerId(username))) return;
    logChat(username, jsonMsg.toString(), chatSegments(jsonMsg, bot.registry && bot.registry.language));
  });

  // Server verlangt ein Ressourcenpaket (eigene Texturen o.ae.): annehmen, ohne es herunterzuladen -
  // ein AFK-Bot braucht keine Texturen. Ohne Antwort werfen manche Server den Account raus.
  // (Waehrend der Anmeldung/Konfiguration antwortet mineflayer ab 4.39 selbst.)
  bot.on('resourcePack', () => {
    if (bots[username]?.bot !== bot) return;
    if (!bot._client || bot._client.state !== 'play' || typeof bot.acceptResourcePack !== 'function') return;
    try {
      bot.acceptResourcePack();
      console.log(`[${username}] Server schickt ein Ressourcenpaket - angenommen (wird nicht heruntergeladen)`);
    } catch (e) {
      console.warn(`[${username}] Ressourcenpaket konnte nicht beantwortet werden:`, e.message);
    }
  });

  bot.on('kicked', (reason) => {
    if (bots[username]?.bot !== bot) return;
    const reasonText = typeof reason === 'string' ? reason : JSON.stringify(reason);
    const readableReason = extractReadableKickReason(reasonText);
    logChat(username, `--- gekickt: ${readableReason} ---`);
    lastKick = { reason: readableReason, at: Date.now() };

    // Wenn der Account woanders eingeloggt wurde (z.B. am PC), NICHT automatisch reconnecten -
    // sonst kaempft der Bot mit dem echten Spieler um die Verbindung.
    // Wichtig: Diese Pruefung laeuft weiterhin gegen den ROHEN Text, da manche Server das
    // z.B. als "translate":"multiplayer.disconnect.duplicate_login" schicken, was in der
    // lesbaren Kurzfassung ggf. gar nicht mehr vorkommt.
    const isDuplicateLogin = /duplicate_login|already_connected|logged in from another location/i.test(reasonText);
    if (isDuplicateLogin) {
      markLoggedInElsewhere(username, '--- Account scheint anderswo eingeloggt zu sein, kein Auto-Reconnect (bitte manuell auf Start druecken, wenn du fertig bist) ---');
    } else {
      queueKickNotification(username, readableReason);
    }
  });

  bot.on('error', (err) => {
    if (bots[username]?.bot !== bot) return;
    if (err && err.code === microsoftLogin.REJECTED) { msaLoginRejected(username, bot, err); return; }
    const message = String((err && err.message) || err);
    logChat(username, `--- Fehler: ${message} ---`);
    lastError = { message, at: Date.now() };

    // Fehler, BEVOR eine Verbindung zum Server besteht - meist ist die Anmeldung bei Microsoft/Mojang
    // gescheitert (z.B. "429 Too Many Requests", wenn sich nach einem Server-Neustart viele Accounts
    // kurz hintereinander anmelden). Die Bibliothek baut dann gar keine Verbindung auf, und es kommt nie
    // ein 'end' - der Account stand sonst fuer immer auf "verbinde...". Also selbst beenden, damit der
    // normale Ablauf (neuer Versuch) greift. Ist ein Login-Code offen, kuemmert sich dessen Ablauf darum.
    if (!(bot._client && bot._client.socket) && !(bots[username] && bots[username].msaTimer)) {
      setTimeout(() => {
        if (bots[username]?.bot !== bot) return; // inzwischen beendet oder gestoppt
        if (bot._client && bot._client.socket) return; // doch noch verbunden - normale Behandlung
        const first = message.split('\n')[0].replace(/\s*\{\s*$/, '').trim();
        const short = first.length > 80 ? first.slice(0, 80) + '...' : first;
        logChat(username, '--- Anmeldung gescheitert, bevor eine Verbindung zum Server bestand - Versuch wird beendet ---');
        forceKillBot(username);
        connectionEnded(`Anmeldung gescheitert: ${short}`);
      }, 2000);
      return;
    }

    // Netzwerkfehler (ECONNRESET, EPIPE, ETIMEDOUT): Die Bibliothek beendet die Verbindung dann
    // selbst, gleich danach kommt 'end' und damit der normale Reconnect - hier passiert nichts.
    // Manche Lesefehler (z.B. "array size is abnormally large" von minecraft-protocol) schliessen
    // die Verbindung aber NICHT - der Bot haengt dann als Zombie: technisch tot, aber es kommt kein
    // 'end'. Deshalb: Ist der Bot nach 2 s noch nicht beendet, wird er hart getrennt und neu
    // verbunden. (forceKillBot koppelt ihn vorher ab, sein eigenes 'end' zaehlt dann nicht mehr -
    // den Reconnect meldet deshalb connectionEnded hier selbst an. Frueher fehlte das: der Account
    // blieb weg und stand im Dashboard weiter auf "online".)
    const mayHang = (
      message.includes('abnormally large') ||
      message.includes('Parse error') ||
      message.includes('Read error') ||
      message.includes('Invalid') ||
      err.code === 'ECONNRESET' ||
      err.code === 'ETIMEDOUT' ||
      err.code === 'EPIPE'
    );
    if (mayHang) {
      setTimeout(() => {
        if (bots[username]?.bot !== bot) return; // schon beendet (normaler Reconnect) oder gestoppt
        logChat(username, '--- Verbindung reagiert nach dem Fehler nicht mehr - wird getrennt und neu aufgebaut ---');
        forceKillBot(username);
        connectionEnded(`haengt nach Fehler: ${message.length > 80 ? message.slice(0, 80) + '...' : message}`);
      }, 2000);
    }
  });

  bot.on('end', (reason) => {
    if (bots[username] && bots[username].bot === bot && bots[username].boat) bots[username].boat.stop();
    if (bots[username]?.bot !== bot) return; // schon durch Stop/Watchdog abgeloest - ignorieren
    connectionEnded(describeJavaEnd(reason, lastKick, lastError));
  });

  // Ende dieser Verbindung: aufraeumen und (ausser nach Stop) den Reconnect anmelden.
  // why = Grund fuer die Log-Zeile, z.B. "gekickt: ..." oder "vom Server oder unterwegs abgebrochen (...)"
  function connectionEnded(why) {
    const state = bots[username];
    const endInfo = `${why}, ${sessionLengthText(loggedInAt)}`;
    const wasManualStop = state ? state.manualStop : false;
    const accountStillExists = connectionExists(username);
    const wasBeingSequentiallyProcessed = currentlyProcessing === username;

    markOffline(username);

    if (wasBeingSequentiallyProcessed && sequentialWatchdogTimer) {
      clearTimeout(sequentialWatchdogTimer);
      sequentialWatchdogTimer = null;
    }
    if (wasBeingSequentiallyProcessed && sequentialSettleTimer) {
      clearTimeout(sequentialSettleTimer);
      sequentialSettleTimer = null;
    }
    if (state && state.kickRearmTimer) { clearTimeout(state.kickRearmTimer); state.kickRearmTimer = null; }

    if (state) {
      if (state.hideTimer) clearTimeout(state.hideTimer);
      if (state.autoChatTimers) state.autoChatTimers.forEach(clearTimeout);
      state.autoChatTimers = [];
      if (state.msaTimer) { clearTimeout(state.msaTimer); state.msaTimer = null; }
      state.bot = null;
    }

    if (wasManualStop || !accountStillExists) {
      if (state) state.status = 'gestoppt';
      broadcastAccountList();
      logChat(username, '--- Verbindung beendet ---');
      if (wasBeingSequentiallyProcessed) {
        currentlyProcessing = null;
        advanceSequentialQueue();
      }
      return;
    }

    if (wasBeingSequentiallyProcessed) {
      // War Teil der laufenden Sequenz und hat NICHT geklappt (auch: kurz nach dem Login wieder
      // rausgeflogen) -> nach laengerer Pause DENSELBEN Account nochmal versuchen. Er behaelt so
      // lange seinen Platz: kein anderer Account klopft in der Zwischenzeit an.
      sequentialFailed(username, `Verbindung beendet (${endInfo})`);
      return;
    }

    // Einzelner oder gleichzeitiger Ausfall (z.B. Server-Neustart) -> Reconnect anmelden.
    // Wichtig: Der Account wird SOFORT in die Warteliste eingetragen, aber der eigentliche
    // Start laeuft ueber EINEN gemeinsamen Timer. So werden bei einem Massen-Kick erst alle
    // betroffenen Accounts gesammelt und danach strikt von OBEN NACH UNTEN abgearbeitet -
    // statt dass derjenige zuerst startet, dessen eigener Timer zufaellig zuerst ablief.
    if (state) state.status = `Reconnect-Versuch in ${RECONNECT_DELAY_MS / 1000}s...`;
    // Ohne Kick-Meldung beendet (z.B. "read ECONNRESET"): Bevor er wieder dran ist, schaut er in
    // die Spielerliste der anderen Bots - vielleicht hat sich jemand mit dem Account eingeloggt
    // und die Meldung "anderswo eingeloggt" kam nur nicht an (siehe ELSEWHERE_TABLIST)
    if (state && ELSEWHERE_TABLIST && loggedInAt && !lastKick) {
      const endedAt = Date.now();
      state.tabCheck = {
        name: (bot._client && bot._client.username) || bot.username,
        uuid: (bot._client && bot._client.uuid) || null,
        endedAt,
        // Das eigene Einloggen dieses Bots zaehlt nicht als "neu dazugekommen"
        joinSince: Math.max(endedAt - TABLIST_LOOKBACK_MS, loggedInAt + TABLIST_SETTLE_MS),
      };
    }
    broadcastAccountList();
    logChat(username, `--- Verbindung beendet (${endInfo}), Reconnect-Versuch in ${RECONNECT_DELAY_MS / 1000}s ---`);
    scheduleGroupedReconnect(username);
  }
}

// ---------- Chat/Befehle ueber Bedrock senden ----------
// Bedrock kennt zwei getrennte Pakete: normaler Chat laeuft ueber 'text', Befehle (/...)
// ueber 'command_request' (ein 'text'-Paket mit "/" kaeme nur als normale Chatnachricht an).
// Die Paketform haengt von der Protokollversion ab (siehe docs/API.md von bedrock-protocol):
//  - 'text': ab Bedrock 1.26 gibt es das Pflichtfeld 'category' ('authored' fuer
//    Spielerchat) und 'has_filtered_message'; aeltere Versionen kennen stattdessen
//    'filtered_message'. Unbekannte Felder werden beim Serialisieren ignoriert, deshalb
//    schicken wir ein Feld-Set, das fuer alle bekannten Versionen passt (geprueft fuer
//    1.18 bis 1.21.124 und 1.26.x). Ausnahme: Genau in 1.21.130 hat das Schema zusaetzliche
//    Textfelder - dort scheitert das Serialisieren, und wir melden einen Fehler, statt
//    etwas Unsicheres zu senden.
//    Achtung: Fehlt 'category', wird NICHT etwa ein Fehler geworfen - es wird still die
//    falsche Kategorie 'message_only' geschrieben (so lief der alte Auto-Chat).
//  - 'command_request': ab 1.21.130 ist 'version' ein Text und origin.player_entity_id
//    Pflicht. Dokumentiert und geprueft ist das fuer Bedrock 1.26.x ('latest'); falsche
//    Werte fuehren dort zum Rauswurf. Fuer aeltere Versionen kennen wir keinen sicheren
//    Wert fuer 'version' - dort werden Befehle deshalb NICHT gesendet (normaler Chat geht).
const BEDROCK_COMMAND_MIN_PROTOCOL = 924; // Bedrock 1.26.0

function sendBedrockMessage(client, text, fallbackName) {
  const message = String(text);
  if (!message.trim()) throw new Error('Leere Nachricht');
  const protocol = client.options && client.options.protocolVersion;
  const senderName = (client.profile && client.profile.name) || client.username || fallbackName;

  // queue() serialisiert sofort und wirft bei einer unpassenden Paketform, BEVOR etwas
  // gesendet wird - so wird ein Formfehler als Meldung statt als Rauswurf sichtbar.
  const queue = (name, params) => {
    try {
      client.queue(name, params);
    } catch (e) {
      const reason = String(e.message).split('\n')[0].slice(0, 80);
      throw new Error(`Paket konnte fuer diese Bedrock-Version nicht erstellt werden (${reason})`);
    }
  };

  if (message.startsWith('/')) {
    if (typeof protocol !== 'number' || protocol < BEDROCK_COMMAND_MIN_PROTOCOL) {
      throw new Error('Befehle (/...) werden ueber Bedrock erst ab Server-Version 1.26 unterstuetzt');
    }
    queue('command_request', {
      command: message,
      origin: { type: 'player', uuid: crypto.randomUUID(), request_id: '', player_entity_id: 0n },
      internal: false,
      version: 'latest',
    });
    return 'command';
  }

  queue('text', {
    needs_translation: false,
    category: 'authored',
    type: 'chat',
    source_name: senderName,
    message,
    xuid: '',
    platform_chat_id: '',
    has_filtered_message: false,
    filtered_message: '',
  });
  return 'text';
}

// Sendet Chat oder einen /Befehl ueber einen Account - Java ueber bot.chat(), Bedrock ueber
// Pakete. Gibt { ok: true } oder { ok: false, error: '...' } zurueck, wirft nie.
function sendChatMessage(username, text) {
  const state = bots[username];
  if (!state || !state.bot) return { ok: false, error: 'Bot laeuft nicht' };
  // Vor dem Login (Java) bzw. Spawn (Bedrock) geht nichts raus: Java wuerde die Nachricht
  // still verschlucken, Bedrock wuerde es als Protokollfehler werten.
  if (state.status !== 'online') return { ok: false, error: `Account ist gerade nicht verbunden (Status: ${state.status})` };
  try {
    if (state.isBedrock) {
      sendBedrockMessage(state.bot, text, username);
    } else {
      state.bot.chat(text);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------- Bedrock: NetherNet oder RakNet? ----------
// Seit Bedrock 26.60 (Okt. 2026) treten Spieler ueber NetherNet bei (Anmeldung per HTTP auf dem
// Bedrock-Port, danach WebRTC ueber UDP); Geyser nimmt standardmaessig nur noch das an. Ob der
// Server NetherNet anbietet, wird per HTTP gefragt (nethernet-http.js) und 10 Minuten gemerkt.
let nnhttp = null;
try {
  nnhttp = require('./nethernet-http');
} catch (e) {
  console.warn('nethernet-http.js fehlt - Bedrock-Accounts verbinden nur ueber RakNet:', e.message);
}
const BEDROCK_ROUTE_TTL_MS = 10 * 60 * 1000;
const bedrockRoutes = {}; // serverId -> { value, at, pending, lastLogged }
function routeOf(serverId) {
  const sid = serverId || DEFAULT_SERVER_ID;
  return bedrockRoutes[sid] || (bedrockRoutes[sid] = { value: null, at: 0, pending: null, lastLogged: '' });
}
let weriftTuned = null; // Verbindungspruefung von werift wird nur einmal pro Prozess angepasst

function invalidateBedrockRoute(serverId) {
  routeOf(serverId).at = 0;
}

function resolveBedrockTransport(serverId) {
  const sv = getServer(serverId || DEFAULT_SERVER_ID) || defaultServer;
  const host = sv.host;
  const port = sv.bedrockPort;
  const bedrockRoute = routeOf(sv.id);
  if (MC_BEDROCK_TRANSPORT === 'raknet' || !nnhttp) return Promise.resolve({ transport: 'raknet' });
  if (bedrockRoute.value && Date.now() - bedrockRoute.at < BEDROCK_ROUTE_TTL_MS) return Promise.resolve(bedrockRoute.value);
  if (bedrockRoute.pending) return bedrockRoute.pending;
  // Im Modus 'auto' zuerst kurz per RakNet anklopfen: bietet der Server RakNet noch an
  // (Geyser "transport: both"), ist das der bewaehrte, schnelle Weg (nativer Code).
  const raknetFirst = MC_BEDROCK_TRANSPORT === 'auto' && bedrockProtocol && typeof bedrockProtocol.ping === 'function'
    ? bedrockProtocol.ping({ host, port, transport: 'raknet', timeout: 1500 })
      .then(() => ({ transport: 'raknet', viaPing: true }), () => null)
    : Promise.resolve(null);
  bedrockRoute.pending = raknetFirst
    .then((rak) => rak || nnhttp.probe({ host, port })
      .then((p) => ({ transport: 'nethernet', scheme: p.scheme, address: p.address })))
    .catch((err) => (MC_BEDROCK_TRANSPORT === 'nethernet'
      ? { transport: 'nethernet', scheme: null, probeError: err.message }
      : { transport: 'raknet', probeError: err.message }))
    .then((route) => {
      bedrockRoute.value = route;
      bedrockRoute.at = Date.now();
      bedrockRoute.pending = null;
      const key = `${route.transport}|${route.scheme || ''}`;
      if (key !== bedrockRoute.lastLogged) {
        bedrockRoute.lastLogged = key;
        if (route.transport === 'nethernet' && !route.probeError) {
          console.log(`[Bedrock] ${host}:${port} bietet NetherNet an - Bedrock-Accounts verbinden ueber NetherNet (Anmeldung per ${String(route.scheme).toUpperCase()} an ${route.address})`);
          const firstTune = !weriftTuned;
          const t = weriftTuned || (weriftTuned = nnhttp.tuneWerift());
          if (firstTune) {
          console.log(`[Bedrock] NetherNet ueber ${MC_BEDROCK_NETHERNET_IPV6 === 'only' ? 'nur IPv6' : MC_BEDROCK_NETHERNET_IPV6 ? 'IPv4 und IPv6' : 'nur IPv4 (MC_BEDROCK_NETHERNET_IPV6=only fuer nur IPv6)'}`);
          const nativ = MC_BEDROCK_NETHERNET_WEBRTC !== 'werift' && nativeWebrtcAvailable();
          console.log(bedrockUsesThreads()
            ? '[Bedrock] NetherNet-WebRTC: werift, jeder Bedrock-Account in einem eigenen Thread'
            : nativ
              ? '[Bedrock] NetherNet-WebRTC: nativ (@roamhq/wrtc), alles im Haupt-Thread'
              : '[Bedrock] NetherNet-WebRTC: werift, alles im Haupt-Thread');
          console.log(t.ok
            ? `[Bedrock] NetherNet-Verbindungspruefung tolerant: ${t.responseMs} ms Antwortzeit, Aufgabe nach ${t.consentTimeoutS} s ohne Antwort${t.delayedAck ? ', Empfangsbestaetigung fuer jedes 2. Paket statt jedes einzelne' : ''}`
            : `[Bedrock] NetherNet-Verbindungspruefung konnte nicht angepasst werden: ${t.error}`);
          }
        } else if (route.transport === 'nethernet') {
          console.log(`[Bedrock] NetherNet ist fest eingestellt, die Server-Abfrage ging aber nicht (${route.probeError})`);
        } else if (route.viaPing) {
          console.log(`[Bedrock] ${host}:${port} antwortet ueber RakNet - Bedrock-Accounts verbinden ueber RakNet`);
        } else {
          console.log(`[Bedrock] ${host}:${port}: kein NetherNet (${route.probeError}) - Bedrock-Accounts verbinden ueber RakNet`);
        }
      }
      return route;
    });
  return bedrockRoute.pending;
}

// ---------- Bedrock: Server antwortet gar nicht ----------
// Kommt keine Verbindung zustande, haengt der Account nicht in "verbinde..." und blockiert
// auch nicht die Warteschlange: er wird mit wachsender Pause neu eingereiht, die naechsten
// Accounts sind sofort dran.
const BEDROCK_UNREACHABLE_NOTICE_MS = 6 * 60 * 60 * 1000; // hoechstens alle 6 Stunden nach Discord (pro Server)

// Ist auf diesem Server gerade irgendein Bedrock-Account im Spiel?
function anyBedrockOnline(serverId) {
  const sid = serverId || DEFAULT_SERVER_ID;
  return Object.entries(bots).some(([k, st]) => st && st.isBedrock && st.bot && st.status === 'online' && connServerId(k) === sid);
}

// Bedrock-Pause: Scheitern mehrere Verbindungsversuche hintereinander und ist KEIN Bedrock-Account
// online, nimmt der Server (bzw. sein DDoS-Schutz) gerade keine Verbindungen von uns an. Dauernde
// neue Versuche machen das nur schlimmer (die IP wird laenger gesperrt). Dann warten alle Bedrock-
// Accounts BEDROCK_PAUSE_MIN Minuten; danach probiert es EIN Account. Klappt es, kommen die anderen
// nach, sonst wieder Pause. Ein Klick auf Start probiert es trotzdem sofort.
// (Einstellungen und Zustand stehen oben bei reconnectFailCount)
function bedrockPauseActive(serverId) {
  return bpOf(serverId).until > Date.now();
}

function clockTime(ts) {
  return new Date(ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
}

function parkBedrockAccount(username) {
  const state = bots[username];
  const sid = connServerId(username);
  const bedrockPause = bpOf(sid);
  bedrockPause.waiting.add(username);
  pendingReconnectSet.delete(username);
  if (reconnectTimers[username]) { clearTimeout(reconnectTimers[username]); delete reconnectTimers[username]; }
  if (state) {
    state.status = `Bedrock-Pause bis ${clockTime(bedrockPause.until)} (Server nimmt gerade keine Verbindung an)`;
    broadcastAccountList();
  }
  if (!bedrockPause.timer) {
    bedrockPause.timer = setTimeout(() => endBedrockPause(sid), Math.max(1000, bedrockPause.until - Date.now()));
  }
}

function endBedrockPause(serverId) {
  const bedrockPause = bpOf(serverId);
  bedrockPause.timer = null;
  // Nur EIN Account (der oberste in der Liste) probiert es - die anderen warten auf sein Ergebnis
  const next = allConnKeys().find((k) => bedrockPause.waiting.has(k) && bots[k] && !bots[k].manualStop);
  if (!next) { bedrockPause.waiting.clear(); return; }
  bedrockPause.waiting.delete(next);
  bedrockPause.probe = next;
  console.log(`[Bedrock] Pause vorbei - ${next} probiert es (${bedrockPause.waiting.size} weitere warten auf das Ergebnis)`);
  requestBotStart(next, { probe: true });
}

// Ein Bedrock-Account ist ins Spiel gekommen: Pause beenden, alle Wartenden nachholen
// Der Probe-Account wurde gestoppt oder geloescht, bevor es ein Ergebnis gab: der naechste probiert es
function bedrockProbeEnded(username) {
  const sid = connServerId(username);
  const bedrockPause = bpOf(sid);
  if (bedrockPause.probe !== username) return;
  bedrockPause.probe = null;
  if (bedrockPause.waiting.size && !bedrockPause.timer) bedrockPause.timer = setTimeout(() => endBedrockPause(sid), 5000);
}

function bedrockSpawnSucceeded(serverId) {
  const bedrockPause = bpOf(serverId);
  bedrockPause.fails = 0;
  bedrockPause.probe = null;
  const wasPaused = bedrockPause.until > 0 || bedrockPause.waiting.size > 0;
  bedrockPause.until = 0;
  if (bedrockPause.timer) { clearTimeout(bedrockPause.timer); bedrockPause.timer = null; }
  if (!wasPaused) return;
  const waiting = allConnKeys().filter((k) => bedrockPause.waiting.has(k));
  bedrockPause.waiting.clear();
  if (waiting.length) console.log(`[Bedrock] Verbindung klappt wieder - ${waiting.length} wartende Bedrock-Account(s) verbinden der Reihe nach`);
  for (const u of waiting) {
    if (bots[u] && !bots[u].manualStop) requestBotStart(u);
  }
}

// Gemeinsamer Weg fuer jeden Bedrock-Verbindungsversuch, der VOR dem Spawn scheitert (Server
// antwortet nicht, UDP kommt nicht durch, Abbruch waehrend der Anmeldung ...). Der Bot ist hier
// schon getrennt (state.bot === null). Die Warteschlange wird NICHT blockiert: die naechsten
// Accounts sind sofort dran, dieser wird mit wachsender Pause neu eingereiht.
function bedrockRetryAfterFailure(username, detail, transport = 'raknet') {
  const state = bots[username];
  if (!state) return;
  const sid = connServerId(username);
  const bedrockPause = bpOf(sid);
  invalidateBedrockRoute(sid); // beim naechsten Versuch neu fragen, ob/wie der Server Bedrock annimmt
  if (state.msaTimer) { clearTimeout(state.msaTimer); state.msaTimer = null; }

  if (currentlyProcessing === username) {
    if (sequentialWatchdogTimer) { clearTimeout(sequentialWatchdogTimer); sequentialWatchdogTimer = null; }
    currentlyProcessing = null;
    setTimeout(() => advanceSequentialQueue(), 1000); // nicht auf diesen Account warten
  }
  if (state.manualStop || !connectionExists(username)) {
    state.status = 'gestoppt';
    broadcastAccountList();
    return;
  }

  reconnectFailCount[username] = (reconnectFailCount[username] || 0) + 1;
  bedrockPause.fails++;
  if (bedrockPause.probe === username) bedrockPause.probe = null;
  const fails = reconnectFailCount[username];
  state.lastFailure = detail;

  // Kommt gerade gar kein Bedrock-Account durch -> alle pausieren statt weiter anzuklopfen
  if (bedrockPause.fails >= BEDROCK_PAUSE_AFTER_FAILS && !anyBedrockOnline(sid)) {
    const starting = !bedrockPauseActive(sid);
    if (starting) {
      bedrockPause.until = Date.now() + BEDROCK_PAUSE_MS;
      const sv = getServer(sid);
      const where = sid === DEFAULT_SERVER_ID || !sv ? '' : ` auf ${sv.name}`;
      console.warn(`[Bedrock] ${bedrockPause.fails} Verbindungsversuche hintereinander gescheitert, kein Bedrock-Account online${where} (zuletzt ${username}: ${detail}) - alle Bedrock-Accounts${where} pausieren bis ${clockTime(bedrockPause.until)}`);
      // Bedrock-Accounts dieses Servers, die schon in der Warteschlange stehen, warten ebenfalls
      for (const u of [...pendingReconnectSet]) {
        if (u !== username && isBedrockAccount(connUser(u)) && connServerId(u) === sid) parkBedrockAccount(u);
      }
    }
    logChat(username, `--- Bedrock: keine Verbindung (${detail}) - Pause bis ${clockTime(bedrockPause.until)} ---`);
    parkBedrockAccount(username);
    maybeNotifyBedrockUnreachable(sid, detail, transport);
    return;
  }

  const delay = getBackoffDelay(username);
  const delaySec = Math.round(delay / 1000);
  if (fails <= 3 || fails % 10 === 0) {
    logChat(username, `--- Bedrock: keine Verbindung (${detail}), Fehlschlag ${fails}x, neuer Versuch in ${delaySec}s ---`);
  }
  state.status = `Keine Verbindung – neuer Versuch in ${delaySec}s`;
  broadcastAccountList();
  if (reconnectTimers[username]) clearTimeout(reconnectTimers[username]);
  reconnectTimers[username] = setTimeout(() => {
    delete reconnectTimers[username];
    requestBotStart(username);
  }, delay);
  if (fails >= 3) maybeNotifyBedrockUnreachable(sid, detail, transport);
}

function bedrockServerUnreachable(username, client, detail, transport = 'raknet') {
  const state = bots[username];
  if (!state || state.bot !== client) return;
  state.bot = null; // ab hier ignoriert der close-Handler dieses Objekt
  try { client.close(); } catch (_) { /* egal */ }
  neutralizeLoginAttempt(username, client);
  markOffline(username);
  bedrockRetryAfterFailure(username, detail, transport);
}

function maybeNotifyBedrockUnreachable(serverId, detail, transport) {
  // Kommt KEIN Bedrock-Account durch, liegt es am Server - einmal erklaeren, was zu tun ist.
  // (Sind andere Bedrock-Accounts online, ist es nur dieser eine - dann keine Meldung.)
  const sv = getServer(serverId) || defaultServer;
  const bp = bpOf(sv.id);
  if (!anyBedrockOnline(sv.id) && Date.now() - bp.unreachableNoticeAt > BEDROCK_UNREACHABLE_NOTICE_MS) {
    bp.unreachableNoticeAt = Date.now();
    const via = transport === 'nethernet' ? 'NetherNet' : 'RakNet';
    console.warn(`[Diagnose] Bedrock: keine Verbindung zu ${sv.host}:${sv.bedrockPort} ueber ${via} (${detail}).`);
    sendDiscordEmbed({
      title: `⚠️ Bedrock-Accounts kommen nicht auf den Server${sv.isDefault ? '' : ` (${sv.name})`}`,
      description:
        `Keine Verbindung zu ${sv.host}:${sv.bedrockPort} über **${via}**: ${detail}\n\n` +
        (transport === 'nethernet'
          ? 'Der Server nimmt die Anmeldung per NetherNet an, aber die Verbindung danach (UDP) kommt nicht zustande. ' +
            'Kommen normale Bedrock-Spieler gerade drauf? Wenn ja, bitte melden.'
          : 'Der Server antwortet weder über NetherNet noch über RakNet. Ist er gerade erreichbar ' +
            '(Neustart, Wartung)? Kommen normale Bedrock-Spieler drauf?') +
        `\n\nDie Accounts versuchen es automatisch weiter. Kommt gar keiner durch, pausieren sie und probieren es alle ${Math.round(BEDROCK_PAUSE_MS / 60000)} Minuten einmal (damit der Server uns nicht wegen zu vieler Versuche aussperrt). Start-Klick = sofort probieren.`,
      color: DISCORD_COLOR_WARN,
    });
  }
}

// ---------- Bedrock-Bot ----------
// Wo eine NetherNet-Verbindung zuletzt stand (fuer die Fehlermeldung, wenn sie scheitert)
// Kandidaten kurz fuer das Log: "udp 2001:db8::1 19132 (host), udp 51.195.37.70 19132 (srflx)"
function formatNnCandidates(list) {
  if (!Array.isArray(list)) return 'unbekannt (keine Antwort)';
  if (!list.length) return 'keine';
  const seen = new Set();
  const out = [];
  for (const c of list) {
    const key = `${c.protocol} ${c.ip} ${c.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`${key} (${c.type})`);
  }
  return out.length > 8 ? `${out.slice(0, 8).join(', ')} und ${out.length - 8} weitere` : out.join(', ');
}

const NN_STEP_LABELS = {
  angebot: 'Verbindungsangebot an den Server geschickt',
  antwort: 'Antwort vom Server, UDP-Verbindung wird aufgebaut',
  'webrtc-verbunden': 'UDP-Verbindung steht, Minecraft-Login laeuft',
};
const NN_ERROR_TEXT = {
  2: 'Zeitueberschreitung bei der Verhandlung',
  5: 'ICE-Fehler',
  9: 'keine Antwort ueber UDP',
  14: 'keine Antwort auf das Angebot',
};

function startBedrockBot(username) {
  if (!bedrockProtocol) {
    logChat(username, '--- Bedrock nicht verfuegbar: npm install bedrock-protocol ---');
    return;
  }
  const acc = accountOf(username);
  if (!acc || !serverOf(username) || !connSettings(username)) return;
  if (bots[username] && (bots[username].bot || bots[username].pendingStart)) return;
  bpFor(username).waiting.delete(username);

  const startToken = {};
  bots[username] = {
    bot: null,
    status: 'verbinde...',
    hideTimer: null,
    autoChatTimers: [],
    manualStop: false,
    hasSpawnedThisConnection: false,
    isBedrock: true,
    pendingStart: startToken, // wartet auf die Transport-Wahl (NetherNet oder RakNet)
  };
  broadcastAccountList();

  resolveBedrockTransport(connServerId(username)).then((route) => {
    const state = bots[username];
    if (!state || state.pendingStart !== startToken) return; // inzwischen gestoppt oder neu gestartet
    state.pendingStart = null;
    if (state.manualStop) return;
    connectBedrockClient(username, acc, route);
  }).catch((e) => {
    console.error(`[${username}] Bedrock-Start fehlgeschlagen:`, e);
    const state = bots[username];
    if (state && state.pendingStart === startToken) state.pendingStart = null;
  });
}

function connectBedrockClient(username, acc, route) {
  const useNethernet = route && route.transport === 'nethernet';
  // NetherNet mit werift laeuft in einem eigenen Thread (siehe bedrock-worker.js)
  const useThread = useNethernet && bedrockUsesThreads();
  bots[username].transport = useNethernet ? 'nethernet' : 'raknet';
  bots[username].threaded = useThread;
  // Echter Xbox-Gamertag = Accountname ohne fuehrenden Punkt (nicht der Verbindungs-Schluessel)
  const xboxGamertag = acc.username.startsWith('.') ? acc.username.slice(1) : acc.username;
  // Einstellungen dieser Verbindung (everJoined, Auto-Chat) und Zielserver
  const cs = connSettings(username);
  const target = serverOf(username);
  // WICHTIG: Separaten Cache-Ordner fuer Bedrock verwenden!
  // Ohne das wuerde der Cache ueber den Gamertag-Namen zugeordnet - wenn ein Bedrock-Account
  // denselben Namen wie ein Java-Account hat (z.B. ".NilsMovie" -> "NilsMovie"), wuerden
  // sie sich denselben Auth-Cache teilen und gegenseitig den jeweils anderen einloggen.
  const minecraftFolderPath = require('minecraft-folder-path');
  const bedrockCacheFolder = path.join(minecraftFolderPath, 'nmp-cache', 'bedrock');

  const attempt = { ref: null }; // gehoert zu genau diesem Verbindungsversuch
  let bedrockHasSpawned = false; // merkt sich ob dieser Client schon erfolgreich gespawnt hat
  let spawnedAt = 0;
  let lastDisconnectMessage = ''; // Grund, den der Server beim Trennen genannt hat
  const packetCounters = { read: 0, dropped: 0 }; // Paketfilter (siehe installBedrockPacketFilter)
  let client;
  const clientOptions = {
    host: target.host,
    port: target.bedrockPort,
    // Nur der Schluessel fuer den gespeicherten Login - den echten Namen liefert Xbox ('session')
    username: bedrockCacheIdOf(acc),
    profilesFolder: bedrockCacheFolder,
    offline: BEDROCK_TEST_OFFLINE, // nur fuer die eigenen Tests (sonst immer false)
    ...(MC_BEDROCK_VERSION ? { version: MC_BEDROCK_VERSION } : {}),
    ...(useNethernet
      ? {
        // NetherNet: Anmeldung per HTTP (nethernet-http.js), danach WebRTC ueber UDP
        transport: 'nethernet',
        nethernet: { networkId: BigInt(nnhttp.randomNetworkId()), signalling: 'http', webrtcBackend: useThread ? 'werift' : MC_BEDROCK_NETHERNET_WEBRTC },
        skipPing: true,
      }
      : { transport: 'raknet' }),
    // Standard ist nur 9s - bei manchen Verbindungsversuchen (z.B. kurze Netzwerk-
    // Aussetzer, Server-Last) reicht das nicht, dann kommt "Connect timed out"
    // bevor der eigentliche Login ueberhaupt beginnt.
    connectTimeout: 30000,
  };
  // Xbox-Auth per Device-Code (gleicher Ablauf wie Java - Link + Code)
  const onMsaCode = (data) => handleMsaCode(username, attempt, data, `${connLabel(username)} (Bedrock)`);
  const attachOptions = {
    host: target.host,
    port: target.bedrockPort,
    scheme: (route && route.scheme) || undefined,
    ipv6: MC_BEDROCK_NETHERNET_IPV6,
  };
  const onStep = (name, info = {}) => {
    const st = bots[username];
    if (st && st.bot === client && NN_STEP_LABELS[name]) st.nnStep = NN_STEP_LABELS[name];
    // Adressen fuer die Diagnose-Zeile merken (welche bieten wir an, welche der Server)
    if (st && st.bot === client && name === 'angebot') { st.nnOwn = info.candidates; st.nnServer = null; }
    if (st && st.bot === client && name === 'antwort') st.nnServer = info.offered || info.candidates;
    if (name === 'signalisierung-fehler') {
      // z.B. Server lehnt ab (401/403/503) oder ist ueber TCP nicht erreichbar
      bedrockServerUnreachable(username, client, `NetherNet-Anmeldung: ${info.error.message}`, 'nethernet');
    } else if (name === 'webrtc-getrennt' && !bedrockHasSpawned) {
      // kommt (dank prependListener in nethernet-http.js) VOR dem close des Clients an
      const m = String(info.reason || '').match(/connecterror:(\d+)/);
      const codeText = m && NN_ERROR_TEXT[m[1]] ? `${NN_ERROR_TEXT[m[1]]}, ` : '';
      const nextFail = (reconnectFailCount[username] || 0) + 1;
      if (st && st.bot === client && (nextFail <= 2 || nextFail % 10 === 0)) {
        console.warn(`[Diagnose] [${username}] NetherNet-Aufbau gescheitert (${info.reason || 'ohne Grund'}) - Verlauf: ${(info.events || []).join(', ') || 'keine Zustandswechsel'} - zuletzt ICE ${info.iceState || '-'}, WebRTC ${info.pcState || '-'}`);
        console.warn(`[Diagnose] [${username}] Adressen - Server bietet: ${formatNnCandidates(st.nnServer)} | wir bieten: ${formatNnCandidates(st.nnOwn)}`);
      }
      bedrockServerUnreachable(username, client, m
        ? `NetherNet-Verbindung (UDP) kam nicht zustande (${codeText}Code ${m[1]})`
        : `NetherNet-Verbindung vor dem Spawn abgebrochen (${info.reason || 'ohne Grund'}${st && st.nnStep ? `, zuletzt: ${st.nnStep}` : ''})`, 'nethernet');
    } else if (name === 'webrtc-getrennt') {
      // Abbruch einer laufenden Verbindung: festhalten, wer zuerst aufgegeben hat
      const mins = info.connectedForMs != null ? (info.connectedForMs / 60000).toFixed(1) : '?';
      const lastData = info.lastDataAgoS != null ? `letzte Daten vor ${info.lastDataAgoS}s` : 'nie Daten';
      const pk = packetCounters.dropped ? `, Pakete gelesen/verworfen ${packetCounters.read}/${packetCounters.dropped}` : '';
      // Wie ausgelastet war der eigene Thread waehrend dieser Verbindung? Nahe 100% = er kam mit den
      // Nachrichten nicht hinterher (dann bricht der Server mit SCTP-ABORT ab)
      const load = client && typeof client.threadLoadTotal === 'function' ? client.threadLoadTotal() : null;
      const tl = load != null ? `, Thread ${Math.round(load * 100)}%` : '';
      console.warn(`[Diagnose] [${username}] NetherNet (${bots[username] && bots[username].webrtcBackend || '?'}) getrennt nach ${mins} min (${info.reason}), ${lastData}, ${info.msgs || 0} Nachrichten${pk}${tl}, Weg ${info.pair || '?'} - Verlauf: ${(info.events || []).join(', ') || 'keine Zustandswechsel'} - zuletzt ICE ${info.iceState}, WebRTC ${info.pcState}`);
    } else if (name === 'webrtc-verbunden') {
      if (bots[username]) {
        bots[username].webrtcBackend = info.backend;
        // Ueber welche Adressfamilie die Verbindung laeuft (IPv6-Adressen haben mehrere ':')
        if (info.pair) bots[username].nnFamily = /->\s*\S*:\S*:/.test(info.pair) ? 'IPv6' : 'IPv4';
      }
    } else if (name === 'zusatz-kandidat') {
      console.log(`[${username}] NetherNet: Server nennt seine oeffentliche Adresse nicht - nehme ${info.ip}:${info.port} dazu`);
    }
  };
  try {
    if (useThread) {
      // Eigener Thread fuer diesen Account (bedrock-worker.js) - der Stellvertreter verhaelt sich
      // wie ein bedrock-protocol-Client
      const cfg = {
        label: username,
        client: clientOptions,
        attach: attachOptions,
        viewDistance: MC_BEDROCK_VIEW_DISTANCE,
        keepPackets: MC_BEDROCK_PACKET_FILTER ? BEDROCK_KEEP_PACKETS : null,
        fastInflate: MC_BEDROCK_FAST_INFLATE,
        forward: MC_BEDROCK_INVENTORY ? bedrockInventar.PACKETS : [],
        movement: MC_BEDROCK_PHYSICS,
      };
      if (typeof global.__afkBedrockCreated === 'function') global.__afkBedrockCreated(clientOptions); // Testhaken
      client = new BedrockThreadClient(cfg, {
        // Im Haupt-Thread einmal melden, ob der Filter fuer diese Version greift
        onInfo: (opts) => {
          if (MC_BEDROCK_PACKET_FILTER && opts.version) bedrockTuning.keepIds(opts.version, BEDROCK_KEEP_PACKETS);
          // Welche Blocknummer ist welcher Block? Einmal gelesen, von allen Threads geteilt
          if (MC_BEDROCK_PHYSICS && opts.version && client) client.setzeBloecke(bedrockBloecke.tabelle(opts.version));
        },
        onMsaCode,
        onStep,
        onStats: (d) => {
          packetCounters.read += d.read;
          packetCounters.dropped += d.dropped;
          bedrockPacketTotals.read += d.read;
          bedrockPacketTotals.dropped += d.dropped;
        },
        onSendError: (name, err) => {
          if (bots[username]?.bot === client) logChat(username, `--- Bedrock: ${name === 'command_request' ? 'Befehl' : 'Nachricht'} konnte nicht gesendet werden (${String(err.message).split('\n')[0].slice(0, 100)}) ---`);
        },
      });
    } else {
      client = bedrockProtocol.createClient({ ...clientOptions, onMsaCode });
      if (useNethernet) nnhttp.attach(client, { ...attachOptions, onStep });
    }
  } catch (e) {
    logChat(username, `--- Bedrock-Verbindungsfehler: ${e.message} ---`);
    if (bots[username]) bots[username].status = 'Fehler';
    broadcastAccountList();
    scheduleGroupedReconnect(username);
    return;
  }

  bots[username].bot = client;
  bots[username].packetCounters = packetCounters;
  attempt.ref = client;
  // Inventar und Formulare fuers Dashboard (gehoert zu genau diesem Client)
  client.__afkView = MC_BEDROCK_INVENTORY
    ? bedrockInventar.track(client, {
      onLog: (m) => console.log(`[${username}] [Bedrock] ${m}`),
      // Kartenbilder in denselben Speicher wie bei Java (Geyser nutzt die Nummern der Java-Karten)
      onMap: (m) => { try { mapStore.applyRgba(connServerId(username), m); } catch (e) { /* kaputtes Bild */ } },
    })
    : null;
  broadcastAccountList();
  // Xbox-/Microsoft-Login fertig (z.B. Code eingegeben) - die Verbindung zum Server kommt danach
  client.on('session', (profile) => {
    noteReportedName(username, client, (profile && profile.name) || client.username); // Xbox-Gamertag
    msaAuthDone(username, client);
  });

  // Kleine Sichtweite auch fuer Bedrock: bedrock-protocol liest diesen Wert erst ~500 ms
  // nach dem Verbindungsaufbau (Paket "request_chunk_radius"), das Setzen hier kommt also
  // rechtzeitig. Weniger Chunks = weniger zu entpackende Daten pro Account.
  client.viewDistance = MC_BEDROCK_VIEW_DISTANCE;

  // Nur die Pakete lesen, die der Bot wirklich braucht (spart den Grossteil der Rechenzeit).
  // Lesefehler einzelner Pakete faengt bedrock-protocol selbst ab und meldet sie als 'error'
  // (siehe isSkippablePacketError unten) - mit dem Filter kommen die meisten gar nicht mehr vor.
  installBedrockPacketFilter(client, packetCounters);
  // Fallen, Rueckstoss, Schleichen - mit eigenem Thread laeuft das dort (bedrock-worker.js)
  if (MC_BEDROCK_PHYSICS && !useThread) {
    const bewegung = bedrockBewegung.anbinden(client, {
      log: (m) => console.log(`[${username}] [Bedrock] ${m}`),
      melden: (was, daten) => client.emit(`afk_${was}`, daten),
    });
    if (bewegung) {
      client.befehl = async (was, args) => bewegung.befehl(was, args);
      // die Version steht hier manchmal erst nach dem Verbinden fest
      client.once('start_game', () => bewegung.setzeTabelle(bedrockBloecke.tabelle(client.options && client.options.version)));
    }
  }

  let violationWarnings = 0;
  client.on('packet_violation_warning', (p) => {
    if (bots[username]?.bot !== client || ++violationWarnings > 3) return;
    let text;
    try { text = JSON.stringify(p); } catch (_) { text = String(p && p.reason); }
    console.warn(`[Diagnose] [${username}] Server meldet ein fehlerhaftes Paket von uns: ${text}`);
  });

  client.on('spawn', () => {
    if (bots[username]?.bot !== client) return;
    const state = bots[username];
    if (state.hasSpawnedThisConnection) return;
    state.hasSpawnedThisConnection = true;
    state.status = 'online';
    state.nnStep = null;
    state.lastFailure = null;
    spawnedAt = Date.now();
    markOnline(username);
    scheduleAutoRename(username, client); // Gamertag geaendert? -> gleich umbenennen
    broadcastAccountList();
    logChat(username, `--- eingeloggt (Bedrock, ${useNethernet ? `NetherNet${state.nnFamily ? ` ueber ${state.nnFamily}` : ''}` : 'RakNet'}) ---`);
    reconnectFailCount[username] = 0; // Erfolg -> Backoff-Zaehler zuruecksetzen
    bedrockSpawnSucceeded(connServerId(username)); // eine evtl. laufende Bedrock-Pause (dieses Servers) ist damit vorbei
    io.emit('msa-code-clear', { username });
    msaLoginSucceeded(username);

    if (currentlyProcessing === username) {
      if (sequentialWatchdogTimer) { clearTimeout(sequentialWatchdogTimer); sequentialWatchdogTimer = null; }
      holdUntilSettled(username, client); // erst wenn er nach 10 s noch online ist, ist der naechste dran
    }

    // Auto-Chat-Aktionen ausfuehren
    if (cs.everJoined && Array.isArray(cs.autoChat) && cs.autoChat.length > 0) {
      if (state.autoChatTimers) state.autoChatTimers.forEach(clearTimeout);
      state.autoChatTimers = cs.autoChat.map(({ text, delaySeconds }) =>
        setTimeout(() => {
          const s = bots[username];
          if (s && s.bot === client) {
            // Bedrock: Chat als 'text'-Paket, Befehle (/...) als 'command_request'
            try {
              sendBedrockMessage(client, text, xboxGamertag);
              logChat(username, `${text} (Auto-Chat Bedrock nach ${delaySeconds}s)`);
            } catch (e) {
              logChat(username, `--- Auto-Chat Fehler: ${e.message} ---`);
            }
          }
        }, (delaySeconds || 0) * 1000)
      );
    }

    if (!cs.everJoined) {
      cs.everJoined = true;
      saveConnSettings(username);
    }
    if (isDefaultConn(username)) reevaluateChatSource();
  });

  client.on('kick_disconnect', (packet) => {
    if (bots[username]?.bot !== client) return;
    const reason = packet.message || 'Unbekannt';
    logChat(username, `--- Bedrock gekickt: ${reason} ---`);
  });

  client.on('disconnect', (packet) => {
    if (bots[username]?.bot !== client) return;
    lastDisconnectMessage = String(packet.message || '').replace(/§./g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
    logChat(username, `--- Bedrock getrennt: ${packet.message || ''} ---`);
  });

  let bedrockErrorTimes = []; // Zeitstempel echter Fehler (Gleitfenster)
  let bedrockErrorKillScheduled = false;
  let bedrockSkippedPackets = 0; // einzelne nicht lesbare Pakete (harmlos, werden nur uebersprungen)
  const BEDROCK_ERROR_WINDOW_MS = 60 * 1000;

  // Fehler beim Entschluesseln EINZELNER Pakete (neue Felder in neueren Bedrock-Versionen,
  // die die Bibliothek noch nicht kennt). Jedes Bedrock-Paket ist einzeln verpackt, ein
  // kaputtes Paket beschaedigt den restlichen Datenstrom nicht - es wird einfach verworfen.
  // Das darf weder gezaehlt noch zum Verbindungsabbruch fuehren.
  const isSkippablePacketError = (err) => {
    if (!err) return false;
    const msg = String(err.message || '');
    return (
      err.name === 'PartialReadError' ||
      msg.includes('Missing characters in string') ||
      /^(Read|Parse) error for /.test(msg)
    );
  };

  client.on('error', (err) => {
    if (bots[username]?.bot !== client) return;
    if (err && err.code === microsoftLogin.REJECTED) { msaLoginRejected(username, client, err); return; }

    // Server antwortet gar nicht -> sofort sauber neu einreihen (siehe bedrockServerUnreachable)
    if (!bedrockHasSpawned && /(Ping|Connect) timed out/i.test(String(err.message || ''))) {
      bedrockServerUnreachable(username, client, err.message, useNethernet ? 'nethernet' : 'raknet');
      return;
    }
    // Fehler der NetherNet-Anmeldung kommen schon ueber onStep (siehe oben)
    if (err && /^NN_/.test(String(err.code || ''))) return;

    if (isSkippablePacketError(err)) {
      bedrockSkippedPackets++;
      // Nur einmal pro Verbindung in die Server-Konsole (nicht in den Chat/Discord)
      if (bedrockSkippedPackets === 1) {
        console.log(`[${username}] Bedrock: nicht lesbares Paket uebersprungen (${err.message}) - weitere werden still ignoriert`);
      }
      return;
    }

    // Echte Fehler: Gleitfenster der letzten 60 Sekunden zaehlen
    const now = Date.now();
    bedrockErrorTimes.push(now);
    bedrockErrorTimes = bedrockErrorTimes.filter((t) => now - t <= BEDROCK_ERROR_WINDOW_MS);
    const recentErrors = bedrockErrorTimes.length;

    // Ersten Fehler loggen, dann nur noch jeden 50. damit die Logs nicht vollgespamt werden
    if (recentErrors === 1 || recentErrors % 50 === 0) {
      logChat(username, `--- Bedrock Fehler: ${err.message} (${recentErrors}x in 60s) ---`);
    }

    // Schwellwert: Vor dem Spawn grosszuegiger (20), da beim Verbindungsaufbau manchmal
    // mehrere Fehler kommen. Nach dem Spawn erst bei 50 echten Fehlern innerhalb von
    // 60 Sekunden trennen (echter Absturz, kein einzelner Aussetzer).
    const threshold = bedrockHasSpawned ? 50 : 20;

    if (recentErrors >= threshold && !bedrockErrorKillScheduled) {
      bedrockErrorKillScheduled = true;
      setTimeout(() => {
        if (bots[username]?.bot === client) {
          logChat(username, `--- Bedrock: zu viele Fehler (${recentErrors}x in 60s), Verbindung wird getrennt ---`);
          forceKillBot(username);
        }
      }, 500);
    }
  });

  // Fehler-Zaehler nach erfolgreichem Spawn zuruecksetzen - der Account hat sich stabilisiert
  const origSpawnHandler = () => {
    bedrockHasSpawned = true;
    bedrockErrorTimes = [];
    bedrockErrorKillScheduled = false;
  };
  client.once('spawn', origSpawnHandler);

  client.on('close', () => {
    if (bots[username]?.bot !== client) return;
    const state = bots[username];
    const wasManualStop = state ? state.manualStop : false;
    markOffline(username);
    if (currentlyProcessing === username && sequentialWatchdogTimer) {
      clearTimeout(sequentialWatchdogTimer); sequentialWatchdogTimer = null;
    }
    if (state) {
      if (state.autoChatTimers) state.autoChatTimers.forEach(clearTimeout);
      state.autoChatTimers = [];
      if (state.msaTimer) { clearTimeout(state.msaTimer); state.msaTimer = null; }
      state.bot = null;
    }
    const accountStillExists = connectionExists(username);
    if (wasManualStop || !accountStillExists) {
      if (state) state.status = 'gestoppt';
      broadcastAccountList();
      if (currentlyProcessing === username) {
        currentlyProcessing = null;
        advanceSequentialQueue();
      }
      return;
    }
    // Vor dem Spawn abgebrochen (Anmeldung, UDP-Aufbau, Login): gemeinsamer Bedrock-Weg. Frueher
    // wartete hier die ganze Warteschlange 60 s auf genau diesen Account - Minute fuer Minute,
    // waehrend alle anderen Bedrock-Accounts offline blieben.
    if (!bedrockHasSpawned) {
      neutralizeLoginAttempt(username, client);
      const why = lastDisconnectMessage
        ? `vom Server getrennt: ${lastDisconnectMessage}`
        : `Verbindung vor dem Spawn beendet${state && state.nnStep ? `, zuletzt: ${state.nnStep}` : ''}`;
      bedrockRetryAfterFailure(username, why, useNethernet ? 'nethernet' : 'raknet');
      return;
    }
    if (currentlyProcessing === username) {
      currentlyProcessing = null;
      setTimeout(() => advanceSequentialQueue(), 1000);
    }

    // Nach dem Spawn: Bricht die Verbindung immer wieder nach kurzer Zeit ab, NICHT im
    // 30-Sekunden-Takt neu verbinden (das waren ueber Nacht Hunderte Logins pro Account und kann
    // dazu fuehren, dass der Server bzw. sein DDoS-Schutz unsere IP sperrt). Ab der 3. kurzen
    // Verbindung in Folge 5 Minuten Pause, ab der 5. 15 Minuten.
    const sessionMs = spawnedAt ? Date.now() - spawnedAt : 0;
    shortSessionCount[username] = sessionMs < SHORT_SESSION_MS ? (shortSessionCount[username] || 0) + 1 : 0;
    const shorts = shortSessionCount[username];
    const mins = (sessionMs / 60000).toFixed(1);
    const why = lastDisconnectMessage ? ` (${lastDisconnectMessage})` : '';
    reconnectFailCount[username] = (reconnectFailCount[username] || 0) + 1;
    let delay = getBackoffDelay(username);
    if (shorts >= 3) {
      const pauseMin = shorts >= 5 ? 15 : 5;
      delay = Math.max(delay, pauseMin * 60 * 1000);
      logChat(username, `--- Verbindung nach ${mins} min beendet${why} - zum ${shorts}. Mal in Folge nach weniger als ${SHORT_SESSION_MS / 60000} min, Pause ${pauseMin} min ---`);
      if (shorts === 3 || shorts === 5) {
        console.warn(`[Bedrock] ${username}: Verbindung haelt immer nur kurz (${shorts}x in Folge unter ${SHORT_SESSION_MS / 60000} min) - ${pauseMin} min Pause zwischen den Versuchen`);
      }
      if (state) state.status = `Bricht immer wieder ab – Pause bis ${clockTime(Date.now() + delay)}`;
    } else {
      const delaySec = Math.round(delay / 1000);
      logChat(username, `--- Verbindung nach ${mins} min beendet${why}, Reconnect in ${delaySec}s ---`);
      if (state) state.status = `Reconnect in ${delaySec}s...`;
    }
    broadcastAccountList();
    reconnectTimers[username] = setTimeout(() => {
      delete reconnectTimers[username];
      requestBotStart(username);
    }, delay);
  });
}

function stopBot(username) {
  if (reconnectTimers[username]) {
    clearTimeout(reconnectTimers[username]);
    delete reconnectTimers[username];
  }
  if (bots[username]) bots[username].tabCheck = null; // wartet nicht mehr auf die Spielerliste
  // Falls der Account gerade nur in der Warteschlange wartet oder aktiv dran ist
  pendingReconnectSet.delete(username);
  manualWaiting.delete(username);
  bpFor(username).waiting.delete(username);
  bedrockProbeEnded(username);
  shortSessionCount[username] = 0;
  // Ein offener Login-Code wird nicht mehr gebraucht. Zaehler/Pause gehoeren dem Account -
  // zurueckgesetzt wird nur, wenn keine andere Verbindung desselben Accounts noch dabei ist.
  const msaAccount = connUser(username);
  const hadCode = !!(bots[username] && bots[username].msaTimer);
  const siblingsBusy = connKeysOfAccount(msaAccount).some((k) => k !== username &&
    (pendingReconnectSet.has(k) || currentlyProcessing === k || (bots[k] && bots[k].bot && bots[k].status !== 'online')));
  if (!siblingsBusy) {
    msaCodeCount[msaAccount] = 0;
    msaPaused.delete(msaAccount);
  }
  if (bots[username]) bots[username].msaSkipped = false;
  updateMsaCodeMessage(username, 'stopped');
  io.emit('msa-code-clear', { username });
  if (currentlyProcessing === username) {
    if (sequentialWatchdogTimer) {
      clearTimeout(sequentialWatchdogTimer);
      sequentialWatchdogTimer = null;
    }
    if (sequentialSettleTimer) { clearTimeout(sequentialSettleTimer); sequentialSettleTimer = null; }
    currentlyProcessing = null;
    advanceSequentialQueue();
  }

  const state = bots[username];
  if (!state) return;
  state.manualStop = true;
  if (state.hideTimer) clearTimeout(state.hideTimer);
  if (state.autoChatTimers) state.autoChatTimers.forEach(clearTimeout);
  state.autoChatTimers = [];

  // forceKillBot versucht sauber zu trennen UND setzt state.bot in JEDEM Fall auf null,
  // damit der Account nie als "laeuft noch" haengen bleibt (auch wenn der Bot selbst
  // z.B. mitten in einem haengenden Microsoft-Login steckt und quit()/end() nichts bewirkt).
  if (state.msaTimer) { clearTimeout(state.msaTimer); state.msaTimer = null; }
  forceKillBot(username);
  state.status = 'gestoppt';
  broadcastAccountList();
  if (hadCode) wakeLoginSiblings(username);
}

// ---------- REST-API ----------
app.get('/api/accounts', (req, res) => {
  res.json(accountListForClient(req.user));
});

app.get('/api/chat-state', (req, res) => {
  pruneChatHistory();
  res.json({
    primary: getPrimaryUsername(),
    active: isPrimaryRunning(),
    servers: chatStatusAll(),
    history: chatHistory,
  });
});

// Erlaubte Zeichen in Account-Namen: Buchstaben, Ziffern, _ (Java) sowie fuer Bedrock ein
// fuehrender Punkt, Leerzeichen, # und -. Alles andere (z.B. < > " ') wird abgelehnt - solche
// Zeichen koennten im Dashboard als Code ausgefuehrt werden.
const ACCOUNT_NAME_RE = /^\.?[A-Za-z0-9_][A-Za-z0-9_ #-]{0,31}$/;
function accountNameProblem(name) {
  if (!name || typeof name !== 'string' || !name.trim()) return 'Name fehlt';
  if (!ACCOUNT_NAME_RE.test(name.trim())) return 'Ungueltiger Name - erlaubt sind Buchstaben, Ziffern, _ (bei Bedrock ein Punkt davor, Leerzeichen, # und -), hoechstens 32 Zeichen';
  return null;
}

// ---------- Serverliste: API ----------
// Ansehen duerfen alle Angemeldeten (fuer die Anzeige), anlegen/aendern/loeschen nur Owner und Admin.
function serverDetail(sv) {
  return `${sv.host || '(keine Adresse)'} · Java ${sv.javaPort || '–'} · Bedrock ${sv.bedrockPort || '–'} · Kürzel ${sv.id}`;
}
function serverForClient(sv, viewer) {
  const out = {
    id: sv.id,
    name: sv.name,
    host: sv.host,
    javaPort: sv.javaPort,
    bedrockPort: sv.bedrockPort,
    isDefault: !!sv.isDefault,
    tag: sv.tag || sv.id, // Kuerzel fuer Discord ("Name@tag")
  };
  if (viewer && viewer.role !== 'user') {
    out.chatChannelId = sv.chatChannelId || '';
    if (sv.isDefault) out.envChatChannel = discordTargets.chat || DISCORD_CHAT_CHANNEL_ID || (DISCORD_CHAT_WEBHOOK_URL ? 'webhook' : '');
    out.autoChatTemplate = sv.autoChatTemplate || [];
    out.connections = sv.isDefault ? accounts.length : extraConnections.filter((c) => c.server === sv.id).length;
  }
  return out;
}
function auditServer(req, action, sv, detail) {
  auditWeb(req, action, `${sv.name} (${sv.id})`, detail);
}

// Kann der Bot in den eingetragenen Chat-Kanal schreiben? -> Hinweistext oder null
async function chatChannelWarning(channelId) {
  if (!channelId) return null;
  if (!discordClient) return 'Für den Chat-Kanal braucht es den Discord-Bot (DISCORD_BOT_TOKEN in der .env) - ohne Bot kommt dort nichts an.';
  if (!discordReady) return null; // Bot verbindet sich noch - nicht pruefbar
  try {
    const channel = await Promise.race([
      discordClient.channels.fetch(channelId),
      new Promise((_, rej) => setTimeout(() => rej(new Error('Zeitüberschreitung')), 8000)),
    ]);
    if (!channel || typeof channel.send !== 'function') return 'Das ist kein Text-Kanal - dort kann der Bot nichts schreiben.';
    if (typeof channel.permissionsFor === 'function' && discordClient.user) {
      const perms = channel.permissionsFor(discordClient.user);
      if (perms && !perms.has(['ViewChannel', 'SendMessages'])) return 'Dem Bot fehlen in diesem Kanal Rechte ("Kanal ansehen" und "Nachrichten senden").';
    }
    return null;
  } catch (e) {
    if (discordTemporaryError(e)) return null;
    return `Der Bot findet diesen Kanal nicht (${String(e.message).slice(0, 80)}). Stimmt die ID, und ist der Bot auf diesem Discord-Server und darf den Kanal sehen?`;
  }
}

app.get('/api/servers', (req, res) => {
  res.json({
    servers: servers.map((sv) => serverForClient(sv, req.user)),
    canManage: !!(req.user && req.user.role !== 'user'),
    limits: { maxServers: MAX_EXTRA_SERVERS, maxTemplate: AUTOCHAT_TEMPLATE_MAX, maxText: AUTOCHAT_TEXT_MAX },
    multiServer: { java: MULTI_SERVER_JAVA, bedrock: MULTI_SERVER_BEDROCK, bedrockMax: MULTI_SERVER_BEDROCK_MAX },
  });
});

app.post('/api/servers', requireManageRights, (req, res) => {
  if (servers.filter((sv) => !sv.isDefault).length >= MAX_EXTRA_SERVERS) {
    return res.status(400).json({ error: `Höchstens ${MAX_EXTRA_SERVERS} weitere Server` });
  }
  const r = validateServerInput(req.body, { others: servers });
  if (r.error) return res.status(400).json({ error: r.error });
  servers.push(r.value);
  saveServers();
  auditServer(req, 'Server angelegt', r.value, serverDetail(r.value));
  io.emit('servers-changed');
  securityNotice(`🌐 Server **${r.value.name}** (${r.value.host}) wurde im Dashboard von **${req.user.username}** angelegt`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
  res.json({ ok: true, server: serverForClient(r.value, req.user) });
});

// Kuerzel eines weiteren Servers aendern. Die Verbindungen dorthin heissen danach "Name@neu" -
// alles, was am alten Schluessel haengt (Online-Zeit, Auto-Chat, Einstellungen, Chat-Verlauf ...),
// zieht mit um. Laufende Verbindungen werden dafuer kurz getrennt und danach neu gestartet, weil
// ihre Ereignisse noch unter dem alten Namen ankommen wuerden.
function renameServerId(sv, newId) {
  const oldId = sv.id;
  const keys = extraConnections.filter((c) => c.server === oldId).map((c) => [connKey(c.username, oldId), connKey(c.username, newId)]);
  const restart = [];
  for (const [oldKey] of keys) {
    const st = bots[oldKey];
    const cs = connSettings(oldKey);
    const active = st && (st.bot || st.pendingStart || reconnectTimers[oldKey] || pendingReconnectSet.has(oldKey) ||
      currentlyProcessing === oldKey || bpOf(oldId).waiting.has(oldKey) || (st.status && st.status !== 'gestoppt'));
    if (active && !(cs && cs.stopped)) restart.push(oldKey);
    if (st) stopBot(oldKey);
  }
  // Server-weite Zustaende: laufende Timer gehoeren dem alten Kuerzel -> beenden; Rest umziehen
  if (bedrockPauses[oldId]) {
    if (bedrockPauses[oldId].timer) clearTimeout(bedrockPauses[oldId].timer);
    delete bedrockPauses[oldId];
  }
  if (kickBatches[oldId]) {
    if (kickBatches[oldId].timer) clearTimeout(kickBatches[oldId].timer);
    delete kickBatches[oldId];
  }
  for (const map of [onlineState, lastMassKickAt, bedrockRoutes]) {
    if (Object.prototype.hasOwnProperty.call(map, oldId)) {
      map[newId] = map[oldId];
      delete map[oldId];
    }
  }
  sv.id = newId;
  extraConnections.forEach((c) => { if (c.server === oldId) c.server = newId; });
  if (pausedAccounts.some((p) => p.connections.some((c) => c.server === oldId))) {
    pausedAccounts.forEach((p) => p.connections.forEach((c) => { if (c.server === oldId) c.server = newId; }));
    savePausedAccounts();
  }
  for (const [oldKey, newKey] of keys) {
    // Eine offene Code-Nachricht wird gerade (von stopBot) unter dem alten Namen abgeschlossen
    const msg = msaCodeMessages[oldKey];
    const queue = msaDiscordQueue[oldKey];
    moveConnKey(oldKey, newKey);
    if (msg) { msaCodeMessages[oldKey] = msg; delete msaCodeMessages[newKey]; }
    if (queue) { msaDiscordQueue[oldKey] = queue; delete msaDiscordQueue[newKey]; }
    logChat(newKey, `--- Server-Kürzel geändert: @${oldId} → @${newId} ---`);
  }
  saveServers();
  saveExtraConnections();
  saveStats();
  for (const oldKey of restart) {
    const newKey = connKey(connUser(oldKey), newId);
    requestBotStart(newKey, { source: `nach der Änderung des Server-Kürzels (@${oldId} → @${newId})` });
  }
  return { connections: keys.length, restarted: restart.length };
}

// Standardserver: Name und Kuerzel aenderbar. Intern bleibt er "standard" - die Verbindungen
// heissen weiter nur "Name", deshalb muss (anders als bei weiteren Servern) nichts neu starten.
// Adresse und Ports kommen aus der .env.
function updateDefaultServer(req, res, sv, newChannel, warning) {
  const b = req.body || {};
  for (const [field, current] of [['host', sv.host], ['javaPort', sv.javaPort], ['bedrockPort', sv.bedrockPort]]) {
    if (b[field] === undefined || b[field] === null || b[field] === '') continue;
    const same = field === 'host' ? normalizeHost(b[field]) === String(current || '').toLowerCase() : parsePort(b[field]).value === current;
    if (!same) return res.status(400).json({ error: 'Adresse und Ports des Standardservers stehen in der .env (MC_SERVER_HOST, MC_SERVER_PORT, MC_BEDROCK_PORT).' });
  }
  if (b.name !== undefined && typeof b.name !== 'string') return res.status(400).json({ error: 'Ungültiger Name' });
  if (b.id !== undefined && b.id !== null && typeof b.id !== 'string') return res.status(400).json({ error: 'Ungültiges Kürzel' });
  const name = b.name === undefined ? sv.name : cleanText(b.name);
  if (!name) return res.status(400).json({ error: 'Name fehlt' });
  if (!SERVER_NAME_RE.test(name)) return res.status(400).json({ error: 'Name: 1-32 Zeichen, Buchstaben, Ziffern, Leerzeichen und . _ # ( ) + -' });
  if (servers.some((o) => o !== sv && o.name.toLowerCase() === name.toLowerCase())) return res.status(400).json({ error: 'Einen Server mit diesem Namen gibt es schon' });
  // Kuerzel: leer oder "standard" = kein eigenes
  let tag = b.id === undefined || b.id === null ? sv.tag : cleanText(b.id).toLowerCase();
  if (!tag || tag === DEFAULT_SERVER_ID) tag = null;
  if (tag) {
    if (!SERVER_ID_RE.test(tag)) return res.status(400).json({ error: 'Kürzel: 1-24 Zeichen, nur a-z, 0-9 und - (nicht am Anfang/Ende)' });
    if (RESERVED_SERVER_IDS.has(tag)) return res.status(400).json({ error: `Das Kürzel "${tag}" ist reserviert` });
    if (servers.some((o) => o !== sv && o.id === tag)) return res.status(400).json({ error: 'Dieses Kürzel ist schon vergeben' });
  }
  const before = { name: sv.name, tag: sv.tag || DEFAULT_SERVER_ID, channel: sv.chatChannelId || null };
  // Name wie in der .env -> nichts Eigenes speichern (dann gilt wieder die .env)
  sv.customName = name === DASHBOARD_TITLE ? null : name;
  sv.name = name;
  sv.tag = tag;
  sv.chatChannelId = newChannel || null;
  const after = { name: sv.name, tag: sv.tag || DEFAULT_SERVER_ID, channel: sv.chatChannelId };
  if (before.name === after.name && before.tag === after.tag && before.channel === after.channel) return res.json({ ok: true, server: serverForClient(sv, req.user) });
  saveServers();
  broadcastAccountList();
  io.emit('servers-changed');
  const parts = [];
  if (before.tag !== after.tag) parts.push(`Kürzel @${before.tag} → @${after.tag}`);
  if (before.name !== after.name) parts.push(`Name "${before.name}" → "${after.name}"`);
  if (before.channel !== after.channel) parts.push(`Chat-Kanal ${before.channel || '–'} → ${after.channel || '–'}`);
  auditServer(req, 'Server geändert', sv, parts.join('; '));
  res.json({ ok: true, server: serverForClient(sv, req.user), ...(warning ? { warning } : {}) });
}

app.put('/api/servers/:id', requireManageRights, async (req, res) => {
  const sv = getServer(String(req.params.id));
  if (!sv) return res.status(404).json({ error: 'Server nicht gefunden' });
  const ch = parseChannelId(req.body ? req.body.chatChannelId : undefined);
  if (ch.error) return res.status(400).json({ error: ch.error });
  const newChannel = req.body && req.body.chatChannelId !== undefined ? ch.value : (sv.chatChannelId || null);
  const warning = newChannel && newChannel !== sv.chatChannelId ? await chatChannelWarning(newChannel) : null;
  if (sv.isDefault) return updateDefaultServer(req, res, sv, newChannel, warning);
  const r = validateServerInput(req.body, { others: servers.filter((o) => o !== sv), existing: sv });
  if (r.error) return res.status(400).json({ error: r.error });
  // Neues Kuerzel (optional)
  const rawId = req.body && req.body.id;
  if (rawId !== undefined && rawId !== null && typeof rawId !== 'string') return res.status(400).json({ error: 'Ungültiges Kürzel' });
  const wantId = typeof rawId === 'string' && cleanText(rawId) ? cleanText(rawId).toLowerCase() : sv.id;
  if (wantId !== sv.id) {
    if (!SERVER_ID_RE.test(wantId)) return res.status(400).json({ error: 'Kürzel: 1-24 Zeichen, nur a-z, 0-9 und - (nicht am Anfang/Ende)' });
    if (RESERVED_SERVER_IDS.has(wantId)) return res.status(400).json({ error: `Das Kürzel "${wantId}" ist reserviert` });
    if (servers.some((o) => o !== sv && (o.id === wantId || o.tag === wantId))) return res.status(400).json({ error: 'Dieses Kürzel ist schon vergeben' });
  }
  // Ports, die bestehende Verbindungen brauchen, duerfen nicht verschwinden
  const here = extraConnections.filter((c) => c.server === sv.id);
  if (!r.value.javaPort && here.some((c) => !isBedrockAccount(c.username))) {
    return res.status(400).json({ error: 'Auf diesem Server gibt es Java-Verbindungen - der Java-Port wird gebraucht' });
  }
  if (!r.value.bedrockPort && here.some((c) => isBedrockAccount(c.username))) {
    return res.status(400).json({ error: 'Auf diesem Server gibt es Bedrock-Verbindungen - der Bedrock-Port wird gebraucht' });
  }
  const before = { name: sv.name, detail: serverDetail(sv), channel: sv.chatChannelId || null };
  sv.name = r.value.name;
  sv.host = r.value.host;
  sv.javaPort = r.value.javaPort;
  sv.bedrockPort = r.value.bedrockPort;
  sv.chatChannelId = newChannel;
  const after = serverDetail(sv);
  const oldId = sv.id;
  const idChanged = wantId !== oldId;
  const channelChanged = before.channel !== sv.chatChannelId;
  if (before.name === sv.name && before.detail === after && !idChanged && !channelChanged) return res.json({ ok: true, server: serverForClient(sv, req.user) });
  let moved = null;
  if (idChanged) moved = renameServerId(sv, wantId);
  else saveServers();
  broadcastAccountList();
  io.emit('servers-changed');
  const parts = [];
  if (idChanged) parts.push(`Kürzel @${oldId} → @${wantId}${moved.connections ? ` (${moved.connections} Verbindung(en), ${moved.restarted} neu gestartet)` : ''}`);
  if (before.name !== sv.name) parts.push(`Name "${before.name}" → "${sv.name}"`);
  if (before.detail !== after) parts.push(`${before.detail} → ${after}`);
  if (channelChanged) parts.push(`Chat-Kanal ${before.channel || '–'} → ${sv.chatChannelId || '–'}`);
  auditServer(req, 'Server geändert', sv, parts.join('; '));
  res.json({ ok: true, server: serverForClient(sv, req.user), ...(moved ? { moved } : {}), ...(warning ? { warning } : {}) });
});

app.delete('/api/servers/:id', requireManageRights, (req, res) => {
  const sv = getServer(String(req.params.id));
  if (!sv) return res.status(404).json({ error: 'Server nicht gefunden' });
  if (sv.isDefault) return res.status(400).json({ error: 'Der Standardserver lässt sich nicht löschen.' });
  const n = extraConnections.filter((c) => c.server === sv.id).length;
  if (n > 0) {
    return res.status(400).json({ error: `Auf diesem Server gibt es noch ${n} Verbindung(en). Bitte zuerst die Verbindungen entfernen.` });
  }
  servers = servers.filter((o) => o !== sv);
  saveServers();
  auditServer(req, 'Server gelöscht', sv, serverDetail(sv));
  io.emit('servers-changed');
  securityNotice(`🗑️ Server **${sv.name}** (${sv.host}) wurde im Dashboard von **${req.user.username}** gelöscht`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
  res.json({ ok: true });
});

// Auto-Chat-Vorlage: Startwert fuer neue Accounts (Standardserver) bzw. neue Verbindungen
app.post('/api/servers/:id/autochat', requireManageRights, (req, res) => {
  const sv = getServer(String(req.params.id));
  if (!sv) return res.status(404).json({ error: 'Server nicht gefunden' });
  const r = cleanAutoChatEntry(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  if (!Array.isArray(sv.autoChatTemplate)) sv.autoChatTemplate = [];
  if (sv.autoChatTemplate.length >= AUTOCHAT_TEMPLATE_MAX) {
    return res.status(400).json({ error: `Höchstens ${AUTOCHAT_TEMPLATE_MAX} Einträge pro Vorlage` });
  }
  sv.autoChatTemplate.push(r.value);
  saveServers();
  auditServer(req, 'Auto-Chat-Vorlage ergänzt', sv, `"${r.value.text}" nach ${r.value.delaySeconds}s`);
  res.json({ ok: true, autoChatTemplate: sv.autoChatTemplate });
});

app.delete('/api/servers/:id/autochat/:index', requireManageRights, (req, res) => {
  const sv = getServer(String(req.params.id));
  if (!sv) return res.status(404).json({ error: 'Server nicht gefunden' });
  const list = Array.isArray(sv.autoChatTemplate) ? sv.autoChatTemplate : [];
  const idx = /^\d+$/.test(String(req.params.index)) ? parseInt(req.params.index, 10) : -1;
  if (idx < 0 || idx >= list.length) return res.status(400).json({ error: 'Ungültiger Eintrag' });
  const removed = list.splice(idx, 1)[0];
  saveServers();
  auditServer(req, 'Auto-Chat-Vorlage: Eintrag entfernt', sv, `"${removed.text}"`);
  res.json({ ok: true, autoChatTemplate: list });
});

app.post('/api/accounts', requireManageRights, (req, res) => {
  const { username: rawUsername } = req.body || {};
  const nameProblem = accountNameProblem(rawUsername);
  if (nameProblem) {
    return res.status(400).json({ error: nameProblem });
  }
  const username = rawUsername.trim();
  if (accounts.find((a) => a.username.toLowerCase() === username.toLowerCase())) {
    return res.status(400).json({ error: 'Account existiert bereits' });
  }
  const paused = pausedByName(username);
  if (paused) {
    return res.status(409).json({ error: `„${paused.account.username}“ ist pausiert. Hol ihn in der Verwaltung unter „Pausierte Accounts“ zurück – dann ist kein neuer Login nötig.` });
  }
  const isFirstAccount = accounts.length === 0;
  accounts.push({
    username,
    authType: 'premium',
    everJoined: false,
    preferredChatSource: isFirstAccount,
    ...newCacheIds(username),
    notifyElsewhere: false, // Glocke bei neuen Accounts aus - im Dashboard einschaltbar
    autoChat: templateFor(DEFAULT_SERVER_ID),
    stopped: true, // im Dashboard angelegt, noch nicht gestartet -> bleibt aus, bis jemand startet
  });
  if (isFirstAccount) currentChatSourceUsername = username;
  saveAccounts();
  broadcastAccountList();
  auditWeb(req, 'Account angelegt', username);
  securityNotice(`➕ Account **${username}** wurde im Dashboard von **${req.user.username}** angelegt`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
  res.json({ ok: true });
});

function renameAccount(oldUsername, newUsername, why = '') {
  const acc = accounts.find((a) => a.username === oldUsername);
  if (!acc) return false;

  // Alle Verbindungen dieses Accounts (Standardserver + weitere) ziehen auf den neuen Namen um
  const moves = connKeysOfAccount(oldUsername).map((k) => [k, connKey(newUsername, connServerId(k))]);
  acc.username = newUsername;
  extraConnections.forEach((c) => { if (c.username === oldUsername) c.username = newUsername; });
  for (const [oldKey, newKey] of moves) moveConnKey(oldKey, newKey);
  if (moves.length > 1) saveExtraConnections();

  // Nutzer-Berechtigungen (allowedAccounts) mit dem neuen Namen aktualisieren
  let usersChanged = false;
  users.forEach((u) => {
    const idx = u.allowedAccounts.indexOf(oldUsername);
    if (idx !== -1) {
      u.allowedAccounts[idx] = newUsername;
      usersChanged = true;
    }
  });
  if (usersChanged) saveUsers();
  // Pausierte Accounts merken sich ihre Nachbarn in der Liste
  if (pausedAccounts.some((p) => p.before.includes(oldUsername) || p.after.includes(oldUsername))) {
    const swap = (list) => list.map((n) => (n === oldUsername ? newUsername : n));
    pausedAccounts.forEach((p) => { p.before = swap(p.before); p.after = swap(p.after); });
    savePausedAccounts();
  }

  saveAccounts();
  broadcastAccountList();
  logChat(newUsername, `--- Account umbenannt von ${oldUsername} zu ${newUsername}${why ? ` (${why})` : ''} ---`);
  return true;
}

// ---------- Name automatisch uebernehmen ----------
// Bei jedem Login meldet Microsoft den echten Namen (Java: Minecraft-Profil, frisch von Mojang;
// Bedrock: Xbox-Gamertag). Weicht er vom Namen in der Liste ab, wurde er bei Minecraft geaendert:
// Sobald der Login steht, wird der Account kurz getrennt, umbenannt und verbindet sich ueber die
// Warteschlange neu. Der gespeicherte Microsoft-Login bleibt (fester Schluessel, siehe authCacheId
// und bedrockCacheId). Einen Umbenennen-Knopf gibt es deshalb nicht mehr.
const AUTO_RENAME_AFTER_MS = SEQUENTIAL_STEP_DELAY_MS + 2000; // erst wenn die Warteschlange weiter ist
const autoRenameWarned = new Map(); // Account -> Name, fuer den schon gewarnt wurde (einmal pro Name)

// Bedrock: so wie Geyser/Floodgate den Namen im Spiel zeigt (Punkt davor, Leerzeichen -> _)
function listNameFor(accName, reported) {
  if (typeof reported !== 'string' || !reported.trim()) return null;
  const name = reported.trim();
  return isBedrockAccount(accName) ? `.${name.replace(/ /g, '_')}` : name;
}
function sameListName(a, b, bedrock) {
  if (!bedrock) return a === b; // Java-Namen gibt es nur einmal - auch Gross-/Kleinschreibung uebernehmen
  // Bedrock: Leerzeichen/_ und Gross-/Kleinschreibung nicht auf die Goldwaage legen (frueher von Hand eingetragen)
  const norm = (x) => String(x).toLowerCase().replace(/ /g, '_');
  return norm(a) === norm(b);
}
function noteReportedName(username, conn, reported) {
  const st = bots[username];
  if (!st || st.bot !== conn) return;
  st.reportedName = listNameFor(connUser(username), reported);
}
function scheduleAutoRename(username, conn) {
  const st = bots[username];
  if (!st || st.bot !== conn || !st.reportedName) return;
  const accName = connUser(username);
  const want = st.reportedName;
  if (sameListName(accName, want, isBedrockAccount(accName))) return;
  if (st.autoRenameTimer) clearTimeout(st.autoRenameTimer);
  st.autoRenameTimer = setTimeout(() => {
    st.autoRenameTimer = null;
    // inzwischen getrennt (oder schon anders) -> beim naechsten Login wieder
    if (bots[username] !== st || st.bot !== conn || st.status !== 'online') return;
    autoRenameAccount(accName, want);
  }, AUTO_RENAME_AFTER_MS);
}
function autoRenameAccount(oldName, newName) {
  const acc = accounts.find((a) => a.username === oldName);
  if (!acc) return false;
  const taken = accounts.find((a) => a !== acc && a.username.toLowerCase() === newName.toLowerCase());
  const problem = taken
    ? `es gibt schon einen Account „${taken.username}“ in der Liste`
    : pausedByName(newName) ? `es gibt schon einen pausierten Account „${pausedByName(newName).account.username}“`
    : accountNameProblem(newName) ? 'der Name enthält Zeichen, die hier nicht erlaubt sind' : null;
  if (problem) {
    if (autoRenameWarned.get(oldName) === newName) return false; // nur einmal melden
    autoRenameWarned.set(oldName, newName);
    const shown = newName.replace(/[^\w .#-]/g, '?').slice(0, 40); // kommt von aussen - nur harmlose Zeichen anzeigen
    logChat(oldName, `--- heißt bei Minecraft jetzt ${shown}, wird aber nicht umbenannt: ${problem} ---`);
    audit.write({ src: 'system', who: 'AFK Manager', action: 'Automatisches Umbenennen übersprungen', target: oldName, detail: `Name bei Minecraft: ${shown} – ${problem}` });
    sendDiscordEmbed({
      title: `⚠️ ${oldName} heißt bei Minecraft jetzt ${shown}`,
      description: `Nicht umbenannt: ${problem}. Wurde der Login-Code vielleicht mit dem falschen Microsoft-Konto bestätigt?`,
      color: DISCORD_COLOR_WARN,
    });
    return false;
  }
  // Alle Verbindungen dieses Accounts kurz trennen (nicht als "gestoppt" merken), umbenennen,
  // danach wieder starten - ausser denen, die jemand selbst gestoppt hatte
  const keys = connKeysOfAccount(oldName);
  const restart = keys.filter((k) => { const cs = connSettings(k); return cs && !cs.stopped; });
  keys.forEach((k) => {
    const st = bots[k];
    if ((st && (st.bot || st.pendingStart)) || pendingReconnectSet.has(k) || reconnectTimers[k] || currentlyProcessing === k) stopBot(k);
  });
  autoRenameWarned.delete(oldName);
  renameAccount(oldName, newName, 'Name bei Minecraft geändert');
  audit.write({ src: 'system', who: 'AFK Manager', action: 'Account automatisch umbenannt', target: oldName, detail: `neuer Name: ${newName} (bei Minecraft geändert)` });
  sendDiscordEmbed({
    title: `✏️ ${oldName} heißt jetzt ${newName}`,
    description: 'Der Name wurde bei Minecraft geändert – der Account wurde automatisch umbenannt und verbindet sich gleich neu. Befehle wie `!start` gehen ab jetzt mit dem neuen Namen.',
    color: DISCORD_COLOR_INFO,
  });
  restart.forEach((k) => requestBotStart(connKey(newName, connServerId(k))));
  return true;
}

// Alle Stellen, die einen Verbindungs-Schluessel benutzen, auf einen neuen Schluessel umziehen
function moveConnKey(oldKey, newKey) {
  for (const map of [bots, accountStats, reconnectTimers, reconnectFailCount, shortSessionCount, kickNotifyThrottle,
    startSources, msaCodeCount, msaCodeMessages, msaDiscordQueue, queueFails]) {
    if (Object.prototype.hasOwnProperty.call(map, oldKey)) {
      map[newKey] = map[oldKey];
      delete map[oldKey];
    }
  }
  if (queueDeferred.delete(oldKey)) queueDeferred.add(newKey);
  if (manualWaiting.delete(oldKey)) manualWaiting.add(newKey);
  const bp = bpFor(oldKey);
  for (const set of [pendingReconnectSet, msaPaused, bp.waiting]) {
    if (set.has(oldKey)) { set.delete(oldKey); set.add(newKey); }
  }
  if (currentlyProcessing === oldKey) currentlyProcessing = newKey;
  if (bp.probe === oldKey) bp.probe = newKey;
  if (currentChatSourceUsername === oldKey) currentChatSourceUsername = newKey;
  chatHistory.forEach((m) => {
    if (m.username === oldKey) m.username = newKey;
  });
}

function makeAccountPrimary(username) {
  const acc = accounts.find((a) => a.username.toLowerCase() === username.toLowerCase());
  if (!acc) return false;
  // Das ist jetzt der Account, den der Nutzer dauerhaft als Chat-Quelle haben will.
  // Wichtig: die Liste selbst wird NICHT umsortiert, nur diese eine Markierung + die
  // aktuelle Chat-Quelle geaendert - so bleibt die Reihenfolge aller anderen Accounts stabil.
  accounts.forEach((a) => (a.preferredChatSource = a.username === acc.username));
  currentChatSourceUsername = acc.username;
  saveAccounts();
  broadcastAccountList();
  return true;
}

// Sucht unter allen Accounts (ausser dem angegebenen) den am besten geeigneten als
// voruebergehende Chat-Quelle: am liebsten einen, der gerade wirklich online ist, sonst
// wenigstens einen, der aktiv versucht sich zu verbinden.
function pickBestAvailableUsername(excludeUsername) {
  const candidates = accounts.filter((a) => a.username !== excludeUsername);
  let found = candidates.find((a) => bots[a.username] && bots[a.username].status === 'online');
  if (found) return found.username;
  found = candidates.find((a) => bots[a.username] && bots[a.username].status !== 'gestoppt');
  return found ? found.username : null;
}

// Der Account ist anderswo eingeloggt (Kick "duplicate_login" oder laut Spielerliste der anderen
// Bots): NICHT automatisch neu verbinden - sonst kaempft der Bot mit dem echten Spieler um die
// Verbindung. Auch ein Neustart des Managers startet ihn nicht. Gilt aber als Ausfall: kommt er
// wieder, kommt auch "Alle Accounts wieder online".
function markLoggedInElsewhere(username, logLine) {
  const state = bots[username];
  if (state) state.manualStop = true;
  setUserStopped(username, true, { elsewhere: true });
  logChat(username, logLine);
  if (isDefaultConn(username)) temporarilyDemotePrimary(username);

  // Pro Account abschaltbar (Dashboard, nur Owner/Admin). Standard: an.
  const accForNotify = connSettings(username);
  if (accForNotify && accForNotify.notifyElsewhere === false) {
    logChat(username, '--- Discord-Benachrichtigung "anderswo eingeloggt" ist fuer diesen Account deaktiviert ---');
  } else {
    // Es gab eine Meldung -> sobald er wieder da ist, auch "Alle Accounts wieder online"
    markNotableOutage(connServerId(username));
    // Ueber den Bot mit Start-Knopf (ohne Bot automatisch per Webhook, dann ohne Knopf)
    notifyDiscordChannelWithStartButton(
      username,
      `🔐 **${connLabel(username)}** ist anderswo eingeloggt. Kein Auto-Reconnect – klick unten, wenn du fertig gespielt hast:`
    ).then((sent) => rememberElsewhereNotice(username, sent)).catch(() => {});
  }
}

// Wird aufgerufen, wenn die aktuelle Chat-Quelle woanders eingeloggt wurde (Duplicate-Login).
// Wechselt NUR die Chat-Quelle auf einen anderen verfuegbaren Account - die
// preferredChatSource-Markierung UND die Listenreihenfolge bleiben unangetastet, damit
// spaeter automatisch sauber zurueckgewechselt werden kann, ohne andere Accounts zu vertauschen.
function temporarilyDemotePrimary(username) {
  if (getPrimaryUsername() !== username) return; // nur relevant, wenn es GERADE die aktive Chat-Quelle ist
  const nextUsername = pickBestAvailableUsername(username);
  if (!nextUsername) return; // niemand verfuegbar, zu dem gewechselt werden koennte

  currentChatSourceUsername = nextUsername;
  broadcastAccountList();
  logChat(nextUsername, `--- Chat-Quelle automatisch auf ${nextUsername} gewechselt (${username} ist woanders eingeloggt) ---`);
}

// Wird nach jedem Login geprueft: Ist der eigentlich bevorzugte Account nicht online, soll
// als Chat-Quelle immer der am weitesten OBEN in der Liste stehende, gerade online verfuegbare
// Account gelten - nicht einfach nur derjenige, der zufaellig zuerst online kam. So wird die
// Chat-Quelle laufend "nach oben korrigiert", sobald ein hoeher stehender Account zurueckkommt.
function reevaluateChatSource() {
  const preferredAcc = accounts.find((a) => a.preferredChatSource);
  if (preferredAcc && bots[preferredAcc.username] && bots[preferredAcc.username].status === 'online') {
    return; // der bevorzugte Account ist online - das wird schon separat gehandhabt
  }

  const bestOnline = accounts.find((a) => bots[a.username] && bots[a.username].status === 'online');
  if (bestOnline && bestOnline.username !== getPrimaryUsername()) {
    currentChatSourceUsername = bestOnline.username;
    broadcastAccountList();
    logChat(bestOnline.username, `--- Chat-Quelle automatisch auf ${bestOnline.username} aktualisiert (weiter oben in der Liste, jetzt verfuegbar) ---`);
  }
}

app.post('/api/accounts/:username/make-primary', requireManageRights, (req, res) => {
  const key = req.params.username;
  if (!isDefaultConn(key)) {
    // Weiterer Server: Stern nur unter den Verbindungen dieses Servers
    if (!connectionExists(key)) return res.status(404).json({ error: 'Verbindung nicht gefunden' });
    if (isBedrockAccount(connUser(key))) return res.status(400).json({ error: 'Bedrock-Accounts können keine Chat-Quelle sein' });
    const sid = connServerId(key);
    extraConnections.forEach((c) => {
      if (c.server === sid) c.preferredChatSource = c.username === connUser(key);
    });
    saveExtraConnections();
    broadcastAccountList();
    auditWeb(req, 'Chat-Quelle festgelegt', key);
    return res.json({ ok: true });
  }
  const ok = makeAccountPrimary(req.params.username);
  if (!ok) return res.status(404).json({ error: 'Account nicht gefunden' });
  auditWeb(req, 'Chat-Quelle festgelegt', req.params.username);
  res.json({ ok: true });
});

app.post('/api/accounts/:username/notify-elsewhere', requireManageRights, (req, res) => {
  const acc = connectionExists(req.params.username) ? connSettings(req.params.username) : null;
  if (!acc) return res.status(404).json({ error: 'Account nicht gefunden' });
  const { enabled } = req.body || {};
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled muss true oder false sein' });
  }
  acc.notifyElsewhere = enabled;
  saveConnSettings(req.params.username);
  broadcastAccountList();
  auditWeb(req, 'Glocke "anderswo eingeloggt"', req.params.username, enabled ? 'an' : 'aus');
  res.json({ ok: true, notifyElsewhere: acc.notifyElsewhere });
});

app.get('/api/accounts/:username/autochat', requireManageRights, (req, res) => {
  const acc = connectionExists(req.params.username) ? connSettings(req.params.username) : null;
  if (!acc) return res.status(404).json({ error: 'Account nicht gefunden' });
  res.json({ autoChat: acc.autoChat || [] });
});

app.post('/api/accounts/:username/autochat', requireManageRights, (req, res) => {
  const acc = connectionExists(req.params.username) ? connSettings(req.params.username) : null;
  if (!acc) return res.status(404).json({ error: 'Account nicht gefunden' });
  const { text, delaySeconds } = req.body || {};
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'text fehlt' });
  }
  const delay = parseInt(delaySeconds, 10);
  if (isNaN(delay) || delay < 0) {
    return res.status(400).json({ error: 'delaySeconds muss eine positive Zahl sein' });
  }
  if (!Array.isArray(acc.autoChat)) acc.autoChat = [];
  if (!isDefaultConn(req.params.username) && text.trim().length > AUTOCHAT_TEXT_MAX) {
    return res.status(400).json({ error: `Text zu lang (max. ${AUTOCHAT_TEXT_MAX} Zeichen)` });
  }
  acc.autoChat.push({ text: text.trim(), delaySeconds: delay });
  saveConnSettings(req.params.username);
  auditWeb(req, 'Auto-Chat hinzugefügt', req.params.username, `"${text.trim()}" nach ${delay}s`);
  res.json({ ok: true, autoChat: acc.autoChat });
});

app.delete('/api/accounts/:username/autochat/:index', requireManageRights, (req, res) => {
  const acc = connectionExists(req.params.username) ? connSettings(req.params.username) : null;
  if (!acc) return res.status(404).json({ error: 'Account nicht gefunden' });
  const idx = parseInt(req.params.index, 10);
  if (isNaN(idx) || !acc.autoChat || idx < 0 || idx >= acc.autoChat.length) {
    return res.status(400).json({ error: 'Ungueltiger Index' });
  }
  const removed = acc.autoChat.splice(idx, 1)[0];
  saveConnSettings(req.params.username);
  auditWeb(req, 'Auto-Chat entfernt', req.params.username, removed ? `"${removed.text}"` : '');
  res.json({ ok: true, autoChat: acc.autoChat });
});

// ---------- Verbindungen zu weiteren Servern (nur Owner/Admin) ----------
// Warum kann dieser Account (noch) nicht auf diesen Server? (null = geht)
function addConnectionProblem(username, serverId) {
  const acc = accounts.find((a) => a.username === username);
  if (!acc) return { status: 404, error: 'Account nicht gefunden' };
  const sv = typeof serverId === 'string' ? getServer(serverId) : null;
  if (!sv) return { status: 404, error: 'Server nicht gefunden' };
  if (sv.isDefault) return { status: 400, error: 'Auf dem Standardserver ist jeder Account sowieso' };
  if (extraConnections.some((c) => c.username === username && c.server === sv.id)) {
    return { status: 400, error: 'Der Account ist schon auf diesem Server' };
  }
  const bedrock = isBedrockAccount(username);
  if (bedrock && !sv.bedrockPort) return { status: 400, error: 'Dieser Server hat keinen Bedrock-Port' };
  if (!bedrock && !sv.javaPort) return { status: 400, error: 'Dieser Server hat keinen Java-Port' };
  if (!bedrock && !MULTI_SERVER_JAVA) {
    return { status: 400, error: 'Java auf weiteren Servern ist ausgeschaltet (MULTI_SERVER_JAVA in der .env)' };
  }
  if (bedrock && !MULTI_SERVER_BEDROCK) {
    return { status: 400, error: 'Bedrock auf weiteren Servern ist ausgeschaltet (MULTI_SERVER_BEDROCK=1 in der .env, siehe Anleitung)' };
  }
  if (bedrock && extraConnections.filter((c) => isBedrockAccount(c.username)).length >= MULTI_SERVER_BEDROCK_MAX) {
    return { status: 400, error: `Höchstens ${MULTI_SERVER_BEDROCK_MAX} Bedrock-Verbindungen zu weiteren Servern (MULTI_SERVER_BEDROCK_MAX)` };
  }
  return null;
}

// Neue Verbindung anlegen (Startwerte: Vorlage des Servers, Glocke wie beim Account)
function addConnection(username, serverId) {
  const acc = accounts.find((a) => a.username === username);
  const entry = {
    username,
    server: serverId,
    everJoined: false, // erster Join auf DIESEM Server: noch kein Auto-Chat
    preferredChatSource: false,
    autoChat: templateFor(serverId),
    notifyElsewhere: acc ? acc.notifyElsewhere !== false : false,
  };
  extraConnections.push(entry);
  saveExtraConnections();
  const key = connKey(username, serverId);
  if (!bots[key]) {
    bots[key] = { bot: null, status: 'gestoppt', hideTimer: null, autoChatTimers: [], manualStop: true, hasSpawnedThisConnection: false };
  }
  return key;
}

// Verbindung entfernen: stoppen, Zustaende und Eintrag loeschen
function removeConnection(username, serverId) {
  const key = connKey(username, serverId);
  stopBot(key);
  extraConnections = extraConnections.filter((c) => !(c.username === username && c.server === serverId));
  saveExtraConnections();
  forgetConnState(key);
  return key;
}
// Alles vergessen, was zu einer (schon gestoppten) Verbindung im Speicher steht
function forgetConnState(key) {
  delete accountStats[key];
  delete bots[key];
  delete reconnectFailCount[key];
  delete shortSessionCount[key];
  delete kickNotifyThrottle[key];
  delete startSources[key];
  delete queueFails[key];
  queueDeferred.delete(key);
  manualWaiting.delete(key);
}

app.post('/api/accounts/:username/connections', requireManageRights, (req, res) => {
  const { username } = req.params;
  const serverId = req.body && typeof req.body.server === 'string' ? req.body.server.trim() : '';
  const problem = addConnectionProblem(username, serverId);
  if (problem) return res.status(problem.status).json({ error: problem.error });
  const key = addConnection(username, serverId);
  const sv = getServer(serverId);
  auditWeb(req, 'Verbindung angelegt', key, `${sv.name} (${sv.host})`);
  const start = !(req.body && req.body.start === false);
  if (start) {
    requestBotStart(key, { manual: true, source: `über das Dashboard (${req.user ? req.user.username : '?'})` });
  } else {
    setUserStopped(key, true);
  }
  broadcastAccountList();
  res.json({ ok: true, key, started: start });
});

app.delete('/api/accounts/:username/connections/:server', requireManageRights, (req, res) => {
  const { username, server } = req.params;
  if (!extraConnections.some((c) => c.username === username && c.server === server)) {
    return res.status(404).json({ error: 'Verbindung nicht gefunden' });
  }
  const key = removeConnection(username, server);
  const sv = getServer(server);
  auditWeb(req, 'Verbindung entfernt', key, sv ? `${sv.name} (${sv.host})` : '');
  broadcastAccountList();
  res.json({ ok: true });
});

// Reihenfolge der Accounts (Liste, Discord-Übersicht und Reconnect: oben zuerst). Das Dashboard
// schickt die ganze neue Liste - sie muss genau die vorhandenen Accounts enthalten.
app.post('/api/accounts/order', requireManageRights, (req, res) => {
  const order = (req.body || {}).order;
  if (!Array.isArray(order) || order.length > 1000 || !order.every((n) => typeof n === 'string')) {
    return res.status(400).json({ error: 'Ungültige Reihenfolge' });
  }
  const byName = new Map(accounts.map((a) => [a.username, a]));
  if (order.length !== accounts.length || new Set(order).size !== order.length || !order.every((n) => byName.has(n))) {
    return res.status(409).json({ error: 'Die Account-Liste hat sich gerade geändert – bitte die Seite neu laden und nochmal versuchen.' });
  }
  const before = accounts.map((a) => a.username).join(', ');
  const after = order.join(', ');
  if (before === after) return res.json({ ok: true, order });
  // an Ort und Stelle umsortieren (andere Teile, z.B. Erweiterungen, halten dieselbe Liste)
  accounts.splice(0, accounts.length, ...order.map((n) => byName.get(n)));
  saveAccounts();
  broadcastAccountList();
  auditWeb(req, 'Account-Reihenfolge geändert', null, after.slice(0, 500));
  res.json({ ok: true, order });
});

// Account aus der Liste nehmen (Entfernen und Pausieren): alle Verbindungen trennen, Chat-Quelle
// weitergeben, Rechte austragen. Um den gespeicherten Login kuemmert sich der Aufrufer.
function takeOutAccount(acc) {
  const username = acc.username;
  const keys = connKeysOfAccount(username);
  keys.forEach((k) => stopBot(k));
  accounts = accounts.filter((a) => a !== acc);
  keys.forEach((k) => forgetConnState(k));
  autoRenameWarned.delete(username);
  if (extraConnections.some((c) => c.username === username)) {
    extraConnections = extraConnections.filter((c) => c.username !== username);
    saveExtraConnections();
  }
  // Falls er die bevorzugte Chat-Quelle war, braucht jetzt jemand anderes die Markierung
  if (accounts.length > 0 && !accounts.some((a) => a.preferredChatSource)) {
    accounts[0].preferredChatSource = true;
  }
  // Falls er gerade die aktive Chat-Quelle war, auf einen anderen wechseln (am liebsten einen, der online ist)
  if (currentChatSourceUsername === username) {
    currentChatSourceUsername = pickBestAvailableUsername(username) || (accounts.length > 0 ? accounts[0].username : null);
  }
  // Referenz aus allen Nutzer-Berechtigungen entfernen
  let usersChanged = false;
  users.forEach((u) => {
    const idx = u.allowedAccounts.indexOf(username);
    if (idx !== -1) {
      u.allowedAccounts.splice(idx, 1);
      usersChanged = true;
    }
  });
  if (usersChanged) saveUsers();

  saveAccounts({ allowEmpty: true });
  broadcastAccountList();
}
function deleteLoginFiles(acc) {
  if (isBedrockAccount(acc.username)) deleteBedrockCacheFiles(bedrockCacheIdOf(acc));
  else deleteAuthCacheFiles(acc.authCacheId);
}

app.delete('/api/accounts/:username', requireManageRights, (req, res) => {
  const { username } = req.params;
  const acc = accounts.find((a) => a.username === username);
  if (acc) {
    auditWeb(req, 'Account gelöscht', username);
    securityNotice(`🗑️ Account **${username}** wurde im Dashboard von **${req.user.username}** gelöscht`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
    takeOutAccount(acc);
    deleteLoginFiles(acc);
  }
  res.json({ ok: true });
});

// ---------- Accounts pausieren und zurueckholen (Owner/Admin) ----------
// Wo prismarine-auth den Login dieses Accounts ablegt (wie in startBot bzw. startBedrockBot)
const MS_LOGIN_CLIENT_ID = '00000000441cc96b'; // = Titles.MinecraftNintendoSwitch, siehe authTitle
function loginStoreOf(acc) {
  const base = path.join(minecraftFolderPath, 'nmp-cache');
  return isBedrockAccount(acc.username)
    ? { folder: path.join(base, 'bedrock'), cacheId: bedrockCacheIdOf(acc) }
    : { folder: base, cacheId: acc.authCacheId };
}

app.post('/api/accounts/:username/pause', requireManageRights, (req, res) => {
  const { username } = req.params;
  const acc = accounts.find((a) => a.username === username);
  if (!acc) return res.status(404).json({ error: 'Account nicht gefunden' });
  const index = accounts.indexOf(acc);
  const entry = cleanPausedEntry({
    account: { ...acc, preferredChatSource: false, stopped: true, stoppedElsewhere: false },
    connections: extraConnections.filter((c) => c.username === username).map((c) => ({ ...c })),
    users: users.filter((u) => u.allowedAccounts.includes(username)).map((u) => u.username),
    before: accounts.slice(0, index).map((a) => a.username),
    after: accounts.slice(index + 1).map((a) => a.username),
    pausedAt: Date.now(),
    pausedBy: req.user.username,
    login: { okAt: microsoftLogin.storedLoginAt(loginStoreOf(acc)) },
  });
  // Erst sichern, dann aus der Liste nehmen - so geht er auch bei einem Absturz dazwischen nicht verloren
  pausedAccounts.push(entry);
  try {
    savePausedAccounts();
  } catch (e) {
    pausedAccounts = pausedAccounts.filter((p) => p !== entry);
    console.error('[Pausiert] Speichern fehlgeschlagen:', e.message);
    return res.status(500).json({ error: 'Pausieren hat nicht geklappt (Datei konnte nicht gespeichert werden)' });
  }
  logChat(username, '--- Account pausiert (Zurückholen: Verwaltung -> Pausierte Accounts) ---');
  takeOutAccount(acc);
  auditWeb(req, 'Account pausiert', username);
  securityNotice(`⏸️ Account **${username}** wurde im Dashboard von **${req.user.username}** pausiert`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
  res.json({ ok: true });
});

app.get('/api/paused-accounts', requireManageRights, (req, res) => {
  res.json({
    accounts: pausedAccounts.map((p) => ({
      username: p.account.username,
      pausedAt: p.pausedAt,
      pausedBy: p.pausedBy,
      servers: p.connections.map((c) => (getServer(c.server) || {}).name || c.server),
      login: p.login.expired ? 'expired' : p.login.okAt ? 'ok' : 'missing',
      loginOkAt: p.login.okAt,
      loginError: !p.login.expired && p.login.error ? p.login.error : '',
    })),
    refreshDays: PAUSED_REFRESH_MS / (24 * 60 * 60 * 1000),
  });
});

// Platz in der Liste: unter dem letzten, der frueher ueber ihm stand, sonst ueber dem ersten, der
// frueher unter ihm stand, sonst ans Ende
function pausedInsertIndex(entry) {
  for (let i = accounts.length - 1; i >= 0; i--) if (entry.before.includes(accounts[i].username)) return i + 1;
  const below = accounts.findIndex((a) => entry.after.includes(a.username));
  return below === -1 ? accounts.length : below;
}

app.post('/api/paused-accounts/:username/restore', requireManageRights, (req, res) => {
  const entry = pausedAccounts.find((p) => p.account.username === req.params.username);
  if (!entry) return res.status(404).json({ error: 'Dieser Account ist nicht (mehr) pausiert' });
  const name = entry.account.username;
  if (accounts.some((a) => a.username.toLowerCase() === name.toLowerCase())) {
    return res.status(409).json({ error: `Einen Account „${name}“ gibt es schon in der Liste` });
  }
  const first = accounts.length === 0;
  // Bleibt gestoppt, bis jemand auf Start drueckt
  accounts.splice(pausedInsertIndex(entry), 0, { ...entry.account, preferredChatSource: first, stopped: true });
  if (first) currentChatSourceUsername = name;
  pausedAccounts = pausedAccounts.filter((p) => p !== entry);
  // Andere pausierte, die frueher neben ihm standen, sollen ihn beim Zurueckholen wiederfinden
  pausedAccounts.forEach((p) => {
    if (entry.before.includes(p.account.username)) p.after.push(name);
    else if (entry.after.includes(p.account.username)) p.before.push(name);
  });
  const missingServers = [];
  let connCount = 0;
  for (const c of entry.connections) {
    const r = cleanConnEntry({ ...c, username: name, stopped: true, stoppedElsewhere: false });
    if (r.error) { missingServers.push(String(c.server)); continue; }
    if (extraConnections.some((x) => x.server === r.value.server && x.preferredChatSource)) r.value.preferredChatSource = false;
    extraConnections.push(r.value);
    connCount++;
  }
  let usersChanged = false;
  users.forEach((u) => {
    if (u.role !== 'user' || !entry.users.includes(u.username) || u.allowedAccounts.includes(name)) return;
    u.allowedAccounts.push(name);
    usersChanged = true;
  });
  saveAccounts();
  if (connCount) saveExtraConnections();
  if (usersChanged) saveUsers();
  savePausedAccounts();
  broadcastAccountList();
  logChat(name, '--- Account zurückgeholt (gestoppt, bis jemand auf Start drückt) ---');
  auditWeb(req, 'Account zurückgeholt', name, missingServers.length ? `Server gibt es nicht mehr: ${missingServers.join(', ')}` : '');
  securityNotice(`▶️ Account **${name}** wurde im Dashboard von **${req.user.username}** aus der Pause zurückgeholt`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
  res.json({ ok: true, loginExpired: entry.login.expired, missingServers });
});

app.delete('/api/paused-accounts/:username', requireManageRights, (req, res) => {
  const entry = pausedAccounts.find((p) => p.account.username === req.params.username);
  if (!entry) return res.status(404).json({ error: 'Dieser Account ist nicht (mehr) pausiert' });
  pausedAccounts = pausedAccounts.filter((p) => p !== entry);
  savePausedAccounts();
  deleteLoginFiles(entry.account);
  auditWeb(req, 'Pausierter Account gelöscht', entry.account.username);
  securityNotice(`🗑️ Pausierter Account **${entry.account.username}** wurde im Dashboard von **${req.user.username}** gelöscht`, loginClientIp(req), audit.deviceFromUA(req.headers['user-agent']));
  res.json({ ok: true });
});

// Gespeicherte Logins pausierter Accounts frisch halten: Lange nicht benutzt, verfallen sie bei
// Microsoft. Etwa einmal im Monat wird der Login erneuert - ohne Verbindung zum Minecraft-Server.
// Nimmt Microsoft ihn nicht mehr an (z.B. Passwort geaendert), steht das in der Verwaltung.
const PAUSED_REFRESH_DAYS = parseFloat(process.env.MC_PAUSED_LOGIN_REFRESH_DAYS || '30');
const PAUSED_REFRESH_MS = (Number.isFinite(PAUSED_REFRESH_DAYS) && PAUSED_REFRESH_DAYS > 0 ? PAUSED_REFRESH_DAYS : 0) * 24 * 60 * 60 * 1000;
const PAUSED_CHECK_MS = Math.min(60 * 60 * 1000, PAUSED_REFRESH_MS / 4); // so oft nachsehen, ob einer dran ist
const PAUSED_RETRY_MS = Math.min(12 * 60 * 60 * 1000, PAUSED_REFRESH_MS / 2); // nach Netzwerkfehlern
let pausedRefreshBusy = false;
async function refreshPausedLogins() {
  if (pausedRefreshBusy) return;
  pausedRefreshBusy = true;
  try {
    for (const entry of [...pausedAccounts]) {
      const { login } = entry;
      const now = Date.now();
      if (!pausedAccounts.includes(entry) || login.expired || !login.okAt || now - login.okAt < PAUSED_REFRESH_MS) continue;
      if (login.triedAt && now - login.triedAt < PAUSED_RETRY_MS) continue;
      const r = await microsoftLogin.refreshStored({ ...loginStoreOf(entry.account), clientId: MS_LOGIN_CLIENT_ID });
      if (!pausedAccounts.includes(entry)) continue; // waehrenddessen zurueckgeholt oder geloescht
      const name = entry.account.username;
      login.triedAt = Date.now();
      login.error = r.ok ? '' : r.error;
      if (r.ok) {
        login.okAt = login.triedAt;
        console.log(`[Pausiert] Login von ${name} erneuert`);
      } else if (r.expired) {
        login.expired = true;
        console.warn(`[Pausiert] Login von ${name} ist abgelaufen (${r.error}) - beim Zurueckholen ist ein neuer Code noetig`);
        audit.write({ src: 'system', who: 'AFK Manager', action: 'Login eines pausierten Accounts abgelaufen', target: name, detail: r.error });
      } else {
        console.warn(`[Pausiert] Login von ${name} konnte nicht erneuert werden (${r.error}) - neuer Versuch spaeter`);
      }
      savePausedAccounts();
    }
  } catch (e) {
    console.error('[Pausiert] Fehler beim Erneuern der Logins:', e.message);
  } finally {
    pausedRefreshBusy = false;
  }
}
if (PAUSED_REFRESH_MS > 0) {
  setTimeout(refreshPausedLogins, Math.min(2 * 60 * 1000, PAUSED_CHECK_MS)).unref();
  setInterval(refreshPausedLogins, PAUSED_CHECK_MS).unref();
}

app.get('/api/players/:username', requireAccountAccess, (req, res) => {
  const state = bots[req.params.username];
  if (!state || !state.bot) return res.json({ players: [] });
  const players = Object.keys(state.bot.players || {}).filter((p) => p !== req.params.username);
  res.json({ players });
});

// ---------- Ingame-Steuerung ----------
const VALID_MOVE_DIRECTIONS = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'];

// Bedrock-Accounts: Schleichen und Klicks (kein Laufen). Was gerade in der Naehe steht, weiss
// bedrock-bewegung.js (im Thread des Accounts), das Item in der Hand bedrock-inventar.js.
async function bedrockControl(req, res, fn, { needView = true } = {}) {
  const st = bots[req.params.username];
  if (!MC_BEDROCK_PHYSICS) return res.status(400).json({ error: 'Schleichen und Klicks sind für Bedrock-Accounts ausgeschaltet (MC_BEDROCK_PHYSICS=0)' });
  if (!st || !st.bot || st.status !== 'online' || typeof st.bot.befehl !== 'function') {
    return res.status(400).json({ error: 'Account ist nicht online' });
  }
  const view = st.bot.__afkView;
  if (needView && !view) return res.status(400).json({ error: 'Klicks gehen nur mit der Inventar-Ansicht (MC_BEDROCK_INVENTORY=0)' });
  try {
    // nacheinander: ein "losgelassen" darf den Rechtsklick davor nicht überholen
    const run = (st.bot.__afkControl || Promise.resolve()).then(() => fn(st.bot, view));
    st.bot.__afkControl = run.catch(() => {});
    res.json(await run);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}

app.post('/api/control/:username/move', requireAccountAccess, (req, res) => {
  const { username } = req.params;
  const { direction, state: pressed } = req.body || {};
  if (!VALID_MOVE_DIRECTIONS.includes(direction)) {
    return res.status(400).json({ error: 'Ungueltige Richtung' });
  }
  if (isBedrockKey(username)) {
    if (direction !== 'sneak') return res.status(400).json({ error: 'Bedrock-Accounts können hier nicht laufen – nur schleichen und klicken' });
    return bedrockControl(req, res, async (client, view) => {
      const r = await client.befehl('schleichen', { an: !!pressed });
      if (view) view.state.sneaking = !!pressed;
      auditWeb(req, pressed ? 'Schleichen an' : 'Schleichen aus', username, pressed && r && r.fahrzeug ? 'steigt aus' : '');
      return { ok: true };
    }, { needView: false });
  }
  const botState = bots[username];
  if (!botState || !botState.bot) {
    return res.status(400).json({ error: 'Account ist nicht online' });
  }
  try {
    // Sitzt der Account im Boot, faehrt das Boot (W/S) bzw. lenkt (A/D)
    if (botState.boat && botState.boat.inBoat() && ['forward', 'back', 'left', 'right'].includes(direction)) {
      botState.boat.setInput(direction, !!pressed);
      return res.json({ ok: true, boat: true });
    }
    botState.bot.setControlState(direction, !!pressed);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/control/:username/hotbar', requireAccountAccess, (req, res) => {
  const { username } = req.params;
  const botState = bots[username];
  if (!botState || !botState.bot) {
    return res.status(400).json({ error: 'Account ist nicht online' });
  }
  const slot = parseInt((req.body || {}).slot, 10);
  if (Number.isNaN(slot) || slot < 0 || slot > 8) {
    return res.status(400).json({ error: 'Ungueltiger Hotbar-Slot' });
  }
  try {
    botState.bot.setQuickBarSlot(slot);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/control/:username/drop', requireAccountAccess, (req, res) => {
  const { username } = req.params;
  const { all } = req.body || {};
  const botState = bots[username];
  if (!botState || !botState.bot) {
    return res.status(400).json({ error: 'Account ist nicht online' });
  }
  const bot = botState.bot;
  const heldItem = bot.heldItem;
  if (!heldItem) {
    return res.status(400).json({ error: 'Kein Item in der Hand' });
  }
  // mineflayer 4 arbeitet mit Promises (ein Callback wurde hier frueher nie aufgerufen)
  const done = all ? bot.tossStack(heldItem) : bot.toss(heldItem.type, heldItem.metadata, 1);
  Promise.resolve(done).then(() => {
    auditWeb(req, 'Item gedroppt', username, `${all ? heldItem.count : 1}× ${ingame.germanName(heldItem.name) || heldItem.displayName}`);
    res.json({ ok: true });
  }, (err) => res.status(500).json({ error: err.message }));
});

// ---------- Inventar (gleiche Rechte wie die Steuerung) ----------
// Liefert den Bot einer Java-Verbindung, die online ist - sonst schickt es die Fehlermeldung
function javaBotFor(req, res) {
  const key = req.params.username;
  if (isBedrockAccount(connUser(key))) {
    res.status(400).json({ error: MC_BEDROCK_INVENTORY
      ? 'Bei Bedrock-Accounts geht das im Dashboard nicht'
      : 'Bei Bedrock-Accounts gibt es keine Inventar-Ansicht (MC_BEDROCK_INVENTORY=0)' });
    return null;
  }
  const st = bots[key];
  if (!st || !st.bot || st.status !== 'online' || !st.bot.inventory) {
    res.status(400).json({ error: 'Account ist nicht online' });
    return null;
  }
  return st.bot;
}
const slotNum = (v) => (typeof v === 'number' || (typeof v === 'string' && /^\d{1,2}$/.test(v)) ? Number(v) : NaN);

// Inventar/Formulare einer Bedrock-Verbindung, die online ist (bedrock-inventar.js) - sonst null
// (dann ist die Fehlermeldung schon geschickt)
function bedrockViewFor(req, res) {
  const st = bots[req.params.username];
  if (!MC_BEDROCK_INVENTORY) {
    res.status(400).json({ error: 'Bei Bedrock-Accounts gibt es keine Inventar-Ansicht (MC_BEDROCK_INVENTORY=0)' });
    return null;
  }
  if (!st || !st.bot || st.status !== 'online' || !st.bot.__afkView) {
    res.status(400).json({ error: 'Account ist nicht online' });
    return null;
  }
  return st.bot.__afkView;
}
const isBedrockKey = (key) => isBedrockAccount(connUser(key));

// Fenstertitel (JSON, Text oder ab 1.20.3 NBT) als Text + farbige Stuecke wie im Chat
const chatMessageByRegistry = new WeakMap();
function windowTitleFor(bot) {
  return (raw) => {
    if (raw === null || raw === undefined || raw === '') return { text: '' };
    let CM = chatMessageByRegistry.get(bot.registry);
    if (!CM) {
      CM = require('prismarine-chat')(bot.registry);
      chatMessageByRegistry.set(bot.registry, CM);
    }
    const msg = CM.fromNotch(raw);
    const text = msg.toString().replace(/\u00a7./g, '').slice(0, 120);
    const segs = chatSegments(msg, bot.registry && bot.registry.language);
    return segs ? { text, segs } : { text };
  };
}

function windowTitleText(bot) {
  if (!bot.currentWindow) return '';
  try {
    return windowTitleFor(bot)(bot.currentWindow.title).text.slice(0, 60);
  } catch (e) {
    return '';
  }
}

app.get('/api/inventory/:username', requireAccountAccess, (req, res) => {
  if (isBedrockKey(req.params.username)) {
    const view = bedrockViewFor(req, res);
    if (!view) return;
    try {
      const snap = view.snapshot();
      snap.dialog = view.formSnapshot();
      addMapVersions(snap, connServerId(req.params.username));
      return res.json(snap);
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }
  const bot = javaBotFor(req, res);
  if (!bot) return;
  try {
    const fmt = windowTitleFor(bot);
    const snap = ingame.inventorySnapshot(bot, { formatTitle: fmt });
    snap.dialog = dialoge.dialogSnapshot(bot, fmt);
    addMapVersions(snap, connServerId(req.params.username));
    res.json(snap);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Karten im Inventar: Stand des Bildes dazuschreiben (0 = noch nicht bekannt). Ändert sich das Bild,
// ändert sich der Stand - das Dashboard lädt es dann neu.
function addMapVersions(snap, serverId) {
  const visit = (it) => {
    if (!it) return;
    if (it.map && Number.isInteger(it.map.id)) it.map.v = mapStore.version(serverId, it.map.id);
    if (it.contents && Array.isArray(it.contents.items)) it.contents.items.forEach(visit);
  };
  (snap.slots || []).forEach(visit);
  visit(snap.cursor);
  if (snap.window) {
    (snap.window.slots || []).forEach(visit);
    visit(snap.window.cursor);
  }
}
app.get('/api/inventory/:username/map/:id', requireAccountAccess, (req, res) => {
  const id = Number(req.params.id);
  if (!/^\d{1,10}$/.test(String(req.params.id)) || !Number.isInteger(id) || id > 0x7fffffff) return res.status(400).end();
  const png = mapStore.png(connServerId(req.params.username), id);
  if (!png) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=600');
  res.type('png');
  res.send(png);
});

// ---------- Dialoge vom Server (siehe dialoge.js) ----------
// Das Dashboard schickt nur, welcher Dialog (seq), welcher Knopf und die Eingaben - was der Knopf
// tut, steht im Dialog vom Server. Gleiche Rechte wie Klicks in einem Fenster.
function dialogValues(v) {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length > 50) return null;
  for (const [k, x] of Object.entries(v)) {
    if (!/^[A-Za-z0-9_]{1,64}$/.test(k)) return null;
    if (!(typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x)) || (typeof x === 'string' && x.length <= 2000))) return null;
  }
  return v;
}
app.post('/api/inventory/:username/dialog-action', requireAccountAccess, (req, res) => {
  const key = req.params.username;
  const b = req.body || {};
  const seq = Number(b.seq);
  const button = Number(b.button);
  const values = dialogValues(b.values);
  if (!Number.isInteger(seq) || !Number.isInteger(button) || button < 0 || button > 200 || !values) {
    return res.status(400).json({ error: 'Ungültige Eingabe' });
  }
  if (isBedrockKey(key)) {
    // Bedrock-Formular: Antwort wie im Spiel (Knopf bzw. Eingaben), Geyser macht daraus den Rest
    const view = bedrockViewFor(req, res);
    if (!view) return;
    try {
      const r = view.formAction(seq, button, values);
      auditWeb(req, 'Formular-Knopf', key, `„${r.label}“${r.title ? ` in „${r.title}“` : ''}`);
      return res.json(r);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  }
  const bot = javaBotFor(req, res);
  if (!bot) return;
  try {
    const r = dialoge.dialogAction(bot, seq, button, values, {
      fmt: windowTitleFor(bot),
      sendCommand: (cmd) => {
        const sent = sendChatMessage(key, `/${cmd}`);
        if (!sent.ok) throw new Error(sent.error);
      },
    });
    const what = { command: `→ Befehl ${r.detail}`, custom: `→ Antwort an den Server (${r.detail})`, dialog: '→ anderer Dialog',
      copy: '→ Text kopiert', suggest: '→ Befehl vorgeschlagen', url: `→ Link ${String(r.url || '').slice(0, 120)}`, none: '' }[r.did] || '';
    auditWeb(req, 'Dialog-Knopf', key, `„${r.label}“${r.title ? ` in „${r.title}“` : ''} ${what}`.trim());
    res.json(r);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post('/api/inventory/:username/dialog-close', requireAccountAccess, (req, res) => {
  const seq = (req.body || {}).seq;
  if (seq !== undefined && !Number.isInteger(seq)) return res.status(400).json({ error: 'Ungültige Eingabe' });
  if (isBedrockKey(req.params.username)) {
    // Bedrock: Schließen wie das X im Spiel - der Server bekommt das mit
    const view = bedrockViewFor(req, res);
    if (!view) return;
    try {
      const r = view.formClose(seq);
      if (r.wasOpen) auditWeb(req, 'Formular geschlossen', req.params.username, r.title ? `„${r.title}“` : '');
      return res.json(r);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  }
  const bot = javaBotFor(req, res);
  if (!bot) return;
  try {
    const r = dialoge.dialogDismiss(bot, seq, windowTitleFor(bot));
    if (r.wasOpen) auditWeb(req, 'Dialog ausgeblendet', req.params.username, r.title ? `„${r.title}“` : '');
    res.json(r);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Java- oder Bedrock-Account fürs eigene Inventar (Bedrock: der Stellvertreter aus bedrock-inventar.js
// unter .__afkView - nur für Verschieben, Droppen, Klicks, Zurücklegen, In die Hand, Essen)
function inventoryTargetFor(req, res) {
  if (!isBedrockKey(req.params.username)) return javaBotFor(req, res);
  const view = bedrockViewFor(req, res);
  return view ? { __afkView: view } : null;
}

app.post('/api/inventory/:username/move', requireAccountAccess, async (req, res) => {
  const bot = inventoryTargetFor(req, res);
  if (!bot) return;
  const from = slotNum((req.body || {}).from);
  const to = slotNum((req.body || {}).to);
  if (!ingame.validSlot(from, { allowResult: true }) || !ingame.validSlot(to) || from === to) {
    return res.status(400).json({ error: 'Ungültiger Platz' });
  }
  try {
    res.json(bot.__afkView ? await bot.__afkView.ownMove(from, to) : await ingame.moveItem(bot, from, to));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/inventory/:username/drop', requireAccountAccess, async (req, res) => {
  const bot = inventoryTargetFor(req, res);
  if (!bot) return;
  const slot = slotNum((req.body || {}).slot);
  if (!ingame.validSlot(slot)) return res.status(400).json({ error: 'Ungültiger Platz' });
  try {
    const all = !!(req.body || {}).all;
    const r = bot.__afkView ? await bot.__afkView.ownDrop(slot, all) : await ingame.dropItem(bot, slot, all);
    auditWeb(req, 'Item gedroppt', req.params.username, `${r.count}× ${r.item.label}${r.item.custom ? ` „${r.item.custom}“` : ''}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Klick im eigenen Inventar (Rechtsklick = halber Stapel an die Maus, Klick legt ihn wieder ab)
app.post('/api/inventory/:username/click', requireAccountAccess, async (req, res) => {
  const bot = inventoryTargetFor(req, res);
  if (!bot) return;
  const b = req.body || {};
  const slot = (typeof b.slot === 'number' || typeof b.slot === 'string') && /^-?\d{1,3}$/.test(String(b.slot)) ? Number(b.slot) : NaN;
  const button = Number(b.button);
  if (!(slot === -999 || ingame.validSlot(slot, { allowResult: true })) || (button !== 0 && button !== 1)) {
    return res.status(400).json({ error: 'Ungültiger Klick' });
  }
  try {
    const r = bot.__afkView ? await bot.__afkView.ownClick(slot, button) : await ingame.inventoryClick(bot, slot, button);
    const what = slot === -999 ? 'außerhalb (wegwerfen)'
      : r.item ? `${r.item.count}× ${(r.item.custom || r.item.label).slice(0, 60)}` : 'leeren Platz';
    auditWeb(req, 'Klick im Inventar', req.params.username, `${button === 1 ? 'Rechtsklick' : 'Linksklick'} auf ${what}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Item an der Maus zurück ins Inventar legen
app.post('/api/inventory/:username/cursor-back', requireAccountAccess, async (req, res) => {
  const bot = inventoryTargetFor(req, res);
  if (!bot) return;
  try {
    res.json(bot.__afkView ? await bot.__afkView.ownCursorBack() : await ingame.cursorBack(bot));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/inventory/:username/hold', requireAccountAccess, (req, res) => {
  const bot = inventoryTargetFor(req, res);
  if (!bot) return;
  const slot = slotNum((req.body || {}).slot);
  if (!Number.isInteger(slot) || slot < 36 || slot > 44) return res.status(400).json({ error: 'Nur Plätze der Schnellleiste' });
  try {
    res.json(bot.__afkView ? bot.__afkView.hold(slot) : ingame.holdHotbar(bot, slot));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Offene Fenster (Kisten, Menues von Plugins ...): klicken und schliessen
app.post('/api/inventory/:username/window-click', requireAccountAccess, async (req, res) => {
  const b = req.body || {};
  const windowId = Number(b.windowId);
  const slot = (typeof b.slot === 'number' || typeof b.slot === 'string') && /^-?\d{1,3}$/.test(String(b.slot)) ? Number(b.slot) : NaN;
  const slotOk = slot === -999 || (Number.isInteger(slot) && slot >= 0 && slot < 120);
  const button = Number(b.button);
  if (!Number.isInteger(windowId) || !slotOk || (button !== 0 && button !== 1)) {
    return res.status(400).json({ error: 'Ungültiger Klick' });
  }
  if (isBedrockKey(req.params.username)) {
    // Bedrock: Klick wie im Spiel (Geyser macht daraus den Java-Klick, siehe bedrock-inventar.js)
    const view = bedrockViewFor(req, res);
    if (!view) return;
    try {
      const title = view.windowTitle();
      const r = await view.windowClick(windowId, slot, button);
      const what = slot === -999 ? 'außerhalb des Fensters'
        : r.item ? `${r.item.count}× ${(r.item.custom || r.item.label).slice(0, 60)}` : 'leeren Platz';
      auditWeb(req, 'Klick im Fenster', req.params.username,
        `${button === 1 ? 'Rechtsklick' : 'Linksklick'} auf ${what}${title ? ` in „${title}“` : ''}`);
      return res.json({ ok: true });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  }
  const bot = javaBotFor(req, res);
  if (!bot) return;
  try {
    const title = windowTitleText(bot);
    const r = await ingame.windowClick(bot, windowId, slot, button, windowTitleFor(bot));
    const what = slot === -999 ? 'außerhalb des Fensters'
      : r.item ? `${r.item.count}× ${(r.item.custom || r.item.label).slice(0, 60)}` : 'leeren Platz';
    auditWeb(req, 'Klick im Fenster', req.params.username,
      `${button === 1 ? 'Rechtsklick' : 'Linksklick'} auf ${what}${title ? ` in „${title}“` : ''}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/inventory/:username/window-close', requireAccountAccess, (req, res) => {
  if (isBedrockKey(req.params.username)) {
    const view = bedrockViewFor(req, res);
    if (!view) return;
    const title = view.windowTitle();
    const r = view.windowClose();
    if (r.wasOpen) auditWeb(req, 'Fenster geschlossen', req.params.username, title ? `„${title}“` : '');
    return res.json(r);
  }
  const bot = javaBotFor(req, res);
  if (!bot) return;
  try {
    const title = windowTitleText(bot);
    const r = ingame.windowClose(bot);
    if (r.wasOpen) auditWeb(req, 'Fenster geschlossen', req.params.username, title ? `„${title}“` : '');
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/inventory/:username/eat', requireAccountAccess, async (req, res) => {
  const bot = inventoryTargetFor(req, res);
  if (!bot) return;
  const slot = slotNum((req.body || {}).slot);
  if (!ingame.validSlot(slot)) return res.status(400).json({ error: 'Ungültiger Platz' });
  try {
    res.json(bot.__afkView ? await bot.__afkView.eat(slot) : await ingame.eatItem(bot, slot));
  } catch (e) {
    res.status(400).json({ error: /Food is full/.test(e.message) ? 'Der Account ist satt – essen geht erst wieder mit Hunger' : e.message });
  }
});

app.get('/api/inventory/:username/recipes', requireAccountAccess, (req, res) => {
  const bot = javaBotFor(req, res);
  if (!bot) return;
  try {
    res.json(ingame.craftableList(bot));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/inventory/:username/craft', requireAccountAccess, async (req, res) => {
  const bot = javaBotFor(req, res);
  if (!bot) return;
  const itemId = Number((req.body || {}).item);
  const times = Number((req.body || {}).times);
  if (!Number.isInteger(itemId) || itemId < 0 || !bot.registry.items[itemId]) return res.status(400).json({ error: 'Unbekanntes Item' });
  if (!Number.isInteger(times) || times < 1 || times > 64) return res.status(400).json({ error: 'Anzahl 1 bis 64' });
  try {
    const r = await ingame.craftItem(bot, itemId, times);
    auditWeb(req, 'Gecraftet', req.params.username, `${r.count}× ${r.name}`);
    res.json(r);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Echte Spielerkoepfe: Skin von Mojang (zwischengespeichert in item-icons/koepfe, nicht im Repo).
// MC_HEADS=0 schaltet das Nachladen ab (dann ueberall das normale Kopf-Bild).
const heads = process.env.MC_HEADS === '0' ? null : koepfe.createHeads({
  dir: path.join(__dirname, 'item-icons', 'koepfe'),
  // nur fuer Tests oder einen eigenen Spiegel
  skinBase: process.env.MC_HEAD_SKIN_URL || undefined,
  sessionBase: process.env.MC_HEAD_SESSION_URL || undefined,
  nameBase: process.env.MC_HEAD_NAME_URL || undefined,
});
app.get('/api/head/:kind/:id', async (req, res) => {
  const kind = String(req.params.kind || '');
  const raw = String(req.params.id || '').replace(/\.png$/, '');
  let id = null;
  if (kind === 'tex') id = koepfe.HASH_RE.test(raw.toLowerCase()) ? raw.toLowerCase() : null;
  else if (kind === 'uuid') id = koepfe.normUuid(raw);
  else if (kind === 'name') id = koepfe.NAME_RE.test(raw) ? raw : null;
  if (!id) return res.status(400).end();
  if (!heads) return res.status(404).end();
  try {
    const file = await heads.resolve(kind, id);
    if (!file) return res.status(404).end();
    res.set('Cache-Control', 'private, max-age=86400');
    res.type('png');
    res.sendFile(file);
  } catch (e) {
    if (e && e.busy) {
      res.set('Retry-After', '20');
      return res.status(503).end();
    }
    res.status(404).end();
  }
});

// Item-Bilder aus dem eigenen Spiel (npm run bilder) - nur fuer Angemeldete, nur Namen a-z0-9_
app.get('/item-icons/:name', (req, res) => {
  const name = String(req.params.name || '').replace(/\.png$/, '');
  const file = ingame.iconFile(name);
  if (!file) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=86400');
  res.sendFile(file);
});

const MOUNTABLE_ANIMAL_NAMES = ['horse', 'donkey', 'mule', 'pig', 'strider', 'llama', 'camel'];

// Boote gibt es in neueren Minecraft-Versionen als EIGENE Entity pro Holzart
// (z.B. "oak_boat", "birch_boat" statt einfach "boat") - deshalb hier nicht auf einen
// festen Namen verlassen, sondern generisch auf "boat"/"raft"/"minecart" im Namen pruefen,
// plus zusaetzlich auf die von minecraft-data vergebene Kategorie "Vehicles".
function isMountableEntity(e) {
  if (!e || !e.name) return false;
  if (e.kind === 'Vehicles') return true;
  const n = e.name.toLowerCase();
  if (n.includes('boat') || n.includes('raft') || n.includes('minecart') || n.includes('bamboo')) return true;
  return MOUNTABLE_ANIMAL_NAMES.includes(n);
}

app.post('/api/control/:username/rightclick', requireAccountAccess, (req, res) => {
  const { username } = req.params;
  if (isBedrockKey(username)) {
    // wie unten: erst einsteigen, sonst das Item in der Hand benutzen
    return bedrockControl(req, res, async (client, view) => {
      const ziel = await client.befehl('fahrzeug');
      if (ziel) {
        view.clickEntity(ziel, 'interact');
        auditWeb(req, 'Rechtsklick', username, `einsteigen: ${bedrockInventar.vehicleLabel(ziel.typ)}`);
        return { ok: true, mounted: true };
      }
      const r = view.useHeld(!!(req.body || {}).hold);
      auditWeb(req, 'Rechtsklick', username, r.used ? r.label : 'leere Hand');
      return { ok: true, mounted: false, used: r.used };
    });
  }
  const botState = bots[username];
  if (!botState || !botState.bot) {
    return res.status(400).json({ error: 'Account ist nicht online' });
  }
  const bot = botState.bot;
  try {
    // Erst pruefen: steht in der Naehe ein Boot/eine Lore/ein reitbares Tier? Da es keine
    // Blickrichtungs-Steuerung gibt (also kein "worauf schaue ich gerade"), wird stattdessen
    // automatisch das naechste einsteigbare Fahrzeug im Umkreis gesucht und benutzt.
    let nearestVehicle = null;
    let nearestDist = Infinity;
    const nearbyForDebug = [];
    for (const id in bot.entities) {
      const e = bot.entities[id];
      if (!e || !e.name || e === bot.entity) continue;
      const dist = bot.entity.position.distanceTo(e.position);
      if (dist <= 6) nearbyForDebug.push(`${e.name} (kind=${e.kind}, dist=${dist.toFixed(1)})`);
      if (!isMountableEntity(e)) continue;
      if (dist <= 4 && dist < nearestDist) {
        nearestVehicle = e;
        nearestDist = dist;
      }
    }

    if (nearestVehicle) {
      bot.mount(nearestVehicle);
    } else {
      console.log(`[${username}] Rechtsklick: kein einsteigbares Fahrzeug in Reichweite gefunden. In der Naehe: ${nearbyForDebug.join(', ') || '(nichts)'}`);
      // Gedrueckt halten (Essen, Trinken, Bogen, Schild): benutzen, bis losgelassen wird
      bot.activateItem();
      if ((req.body || {}).hold) botState.holdingUse = true;
    }
    res.json({ ok: true, mounted: !!nearestVehicle });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Rechtsklick losgelassen: Benutzen beenden (wie Maustaste loslassen im Spiel)
app.post('/api/control/:username/rightclick-release', requireAccountAccess, (req, res) => {
  if (isBedrockKey(req.params.username)) {
    return bedrockControl(req, res, async (client, view) => ({ ok: true, ...view.useRelease() }));
  }
  const botState = bots[req.params.username];
  if (!botState || !botState.bot) return res.status(400).json({ error: 'Account ist nicht online' });
  try {
    if (botState.holdingUse) {
      botState.holdingUse = false;
      botState.bot.deactivateItem();
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/control/:username/leftclick', requireAccountAccess, (req, res) => {
  const { username } = req.params;
  if (isBedrockKey(username)) {
    return bedrockControl(req, res, async (client, view) => {
      const ziel = await client.befehl('angriff');
      if (ziel) view.clickEntity(ziel, 'attack');
      else await client.befehl('schwingen');
      const target = ziel ? (ziel.name || ziel.typ || 'entity') : null;
      auditWeb(req, 'Linksklick', username, target ? `auf ${target}` : 'in die Luft');
      return { ok: true, target };
    });
  }
  const botState = bots[username];
  if (!botState || !botState.bot) {
    return res.status(400).json({ error: 'Account ist nicht online' });
  }
  const bot = botState.bot;
  try {
    // Wie beim Rechtsklick: da es keine Blickrichtungs-Steuerung gibt, wird automatisch das
    // naechste angreifbare Lebewesen (Mob/Spieler) in Nahkampf-Reichweite gesucht und attackiert.
    let nearestEntity = null;
    let nearestDist = Infinity;
    for (const id in bot.entities) {
      const e = bot.entities[id];
      if (!e || e === bot.entity) continue;
      if (e.type !== 'mob' && e.type !== 'player') continue;
      const dist = bot.entity.position.distanceTo(e.position);
      if (dist <= 4 && dist < nearestDist) {
        nearestEntity = e;
        nearestDist = dist;
      }
    }

    if (nearestEntity) {
      bot.attack(nearestEntity);
      res.json({ ok: true, target: nearestEntity.username || nearestEntity.name || 'entity' });
    } else {
      res.json({ ok: true, target: null });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/tabcomplete', async (req, res) => {
  const { username, text } = req.body || {};
  if (!canAccessAccount(req.user, username)) {
    return res.status(403).json({ error: 'Kein Zugriff auf diesen Account.' });
  }
  const state = bots[username];
  if (!state || !state.bot) return res.json({ matches: [] });
  try {
    const assumeCommand = (text || '').startsWith('/');
    const bot = state.bot;
    // bot.tabComplete gibt nur packet.matches zurueck; wir greifen selbst auf den
    // rohen Server-Response zu, um auch start/length (Ersetzungsbereich) zu bekommen.
    let start;
    let length;
    let matches = [];
    try {
      bot._client.write('tab_complete', { text, assumeCommand, lookedAtBlock: undefined });
      const [packet] = await new Promise((resolve, reject) => {
        // Der Listener MUSS bei Zeitueberschreitung wieder entfernt werden - sonst sammeln
        // sich bei jeder unbeantworteten Anfrage Listener an ("MaxListenersExceededWarning:
        // 11 tab_complete listeners") und spaetere Antworten landen bei alten Anfragen.
        const onTabComplete = (p) => {
          clearTimeout(timer);
          resolve([p]);
        };
        const timer = setTimeout(() => {
          bot._client.removeListener('tab_complete', onTabComplete);
          reject(new Error('timeout'));
        }, 3000);
        bot._client.once('tab_complete', onTabComplete);
      });
      start = packet.start;
      length = packet.length;
      matches = (packet.matches || []).map((m) => (typeof m === 'string' ? m : m.match));
    } catch (inner) {
      matches = [];
    }
    res.json({ matches, start, length });
  } catch (e) {
    res.json({ matches: [] });
  }
});

app.post('/api/start-all', (req, res) => {
  // Ueber die Warteschlange starten lassen, statt alle gleichzeitig - verhindert
  // gleichzeitige Microsoft-Logins und damit 429-Fehler. Fuer eingeschraenkte
  // User-Rollen wird automatisch nur auf ihre erlaubten Accounts begrenzt.
  allConnKeys()
    .filter((key) => canAccessAccount(req.user, key))
    .forEach((key) => requestBotStart(key, { manual: true, source: `über „Alle starten“ im Dashboard (${req.user ? req.user.username : '?'})` }));
  auditWeb(req, 'Alle gestartet');
  res.json({ ok: true });
});

app.post('/api/stop-all', (req, res) => {
  allConnKeys()
    .filter((key) => canAccessAccount(req.user, key))
    .forEach((key) => stopByUser(key));
  auditWeb(req, 'Alle gestoppt');
  res.json({ ok: true });
});

app.post('/api/start/:username', requireAccountAccess, (req, res) => {
  requestBotStart(req.params.username, { manual: true, source: `über das Dashboard (${req.user ? req.user.username : '?'})` });
  auditWeb(req, 'Gestartet', req.params.username);
  res.json({ ok: true });
});

app.post('/api/stop/:username', requireAccountAccess, (req, res) => {
  stopByUser(req.params.username);
  auditWeb(req, 'Gestoppt', req.params.username);
  res.json({ ok: true });
});

app.post('/api/chat', (req, res) => {
  const { username, message } = req.body || {};
  if (!canAccessAccount(req.user, username)) {
    return res.status(403).json({ error: 'Kein Zugriff auf diesen Account.' });
  }
  const state = bots[username];
  if (!state || !state.bot) {
    return res.status(400).json({ error: 'Bot laeuft nicht' });
  }
  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'message fehlt' });
  }
  const result = sendChatMessage(username, message);
  if (!result.ok) {
    return res.status(400).json({ error: result.error });
  }
  logChat(username, `(gesendet) ${message}`);
  auditWeb(req, message.trim().startsWith('/') ? 'Befehl gesendet' : 'Chat gesendet', username, `"${message}"`);
  res.json({ ok: true });
});

io.on('connection', (socket) => {
  socket.emit('accounts', accountListForClient(socket.user));
  pruneChatHistory();
  socket.emit('chat-state', {
    primary: getPrimaryUsername(),
    active: isPrimaryRunning(),
    servers: chatStatusAll(),
    history: chatHistory,
  });
});

// ---------- Schnittstelle fuer eigene Erweiterungen (Ordner "erweiterungen") ----------
// Weitere Kanaele, in denen !-Befehle gelten (von Erweiterungen freigegeben)
const extraCommandChannels = new Set();

function isAccountOnline(username) {
  const s = bots[username];
  return !!(s && s.bot && s.status === 'online');
}

// Accounts aus einer Erweiterung starten/stoppen. Liefert { ok: true } oder { ok: false, error }
function extStartStop(ext, action, name, server) {
  const key = connKey(String(name || ''), server);
  if (!connectionExists(key)) return { ok: false, error: `Unbekannter Account "${key}"` };
  if (isConnActive(key) === (action === 'start')) return { ok: true }; // ist schon so
  audit.write({ src: 'system', who: `Erweiterung ${ext}`, action: action === 'start' ? 'Gestartet' : 'Gestoppt', target: key });
  if (action === 'start') requestBotStart(key, { manual: true, source: `durch die Erweiterung ${ext}` });
  else stopByUser(key);
  return { ok: true };
}

// ACHTUNG: Diese Schnittstelle ist in ERWEITERUNGEN.md beschrieben, andere bauen darauf auf.
// Nichts entfernen, umbenennen oder anders bedeuten lassen. Neues dazu: EXT_API_VERSION erhoehen,
// ERWEITERUNGEN.md und Szenario 11 ergaenzen.
const EXT_API_VERSION = 2;

// Was jede Erweiterung bekommt. Die Discord-Teile setzt der Discord-Block unten dazu
// (ohne eingerichteten Bot bleibt discordClient null).
const extApi = {
  app,
  requireOwner,
  requireAdmin,
  auditWeb,
  apiVersion: EXT_API_VERSION,
  // opts.alleServer: auch den Chat der weiteren Server (sonst nur Standardserver)
  onChat: (fn, opts) => { if (typeof fn === 'function') chatListeners.push({ fn, allServers: !!(opts && opts.alleServer) }); },
  addAdminScript: (code) => { extAdminScripts.push(String(code)); },
  // Optionaler dritter/zweiter Parameter: Kuerzel eines weiteren Servers (ohne = Standardserver)
  sendChatMessage: (name, text, server) => sendChatMessage(server ? connKey(name, server) : name, text),
  logChat,
  getAccounts: () => accounts,
  isAccountOnline: (name, server) => isAccountOnline(server ? connKey(name, server) : name),
  getServers: () => servers.map((sv) => ({ id: sv.id, name: sv.name, isDefault: !!sv.isDefault })),
  colors: { info: DISCORD_COLOR_INFO, ok: DISCORD_COLOR_OK, warn: DISCORD_COLOR_WARN, danger: DISCORD_COLOR_DANGER },
  discordClient: null,
  botChannelId: DISCORD_CHANNEL_ID,
  addCommandChannel: (id) => { if (id) extraCommandChannels.add(String(id)); },
};

function loadExtensions(api) {
  const dir = path.join(__dirname, 'erweiterungen');
  let files = [];
  try {
    // "_name.js" = ausgeschaltet
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !f.startsWith('_')).sort();
  } catch (_) {
    return; // kein Ordner -> keine Erweiterungen
  }
  for (const f of files) {
    try {
      const setup = require(path.join(dir, f));
      if (typeof setup !== 'function') throw new Error('Die Datei exportiert keine Funktion (module.exports = (api) => { ... })');
      if (Number(setup.apiVersion) > EXT_API_VERSION) {
        throw new Error(`braucht Version ${setup.apiVersion} der Schnittstelle, dieser Manager hat ${EXT_API_VERSION} - bitte den AFK-Manager aktualisieren`);
      }
      const name = f.slice(0, -3);
      const result = setup({
        ...api,
        name,
        startAccount: (account, server) => extStartStop(name, 'start', account, server),
        stopAccount: (account, server) => extStartStop(name, 'stop', account, server),
      });
      if (result && typeof result.catch === 'function') result.catch((e) => console.error(`Erweiterung ${f} Fehler:`, e && e.message));
      console.log(`Erweiterung geladen: ${f}`);
    } catch (e) {
      console.error(`Erweiterung ${f} konnte nicht geladen werden:`, e.message);
    }
  }
}

// ---------- Discord: Bot fuer eingehende Nachrichten (Discord -> Minecraft) ----------
if (DISCORD_BOT_TOKEN && DISCORD_CHANNEL_ID) {
  const { Client, GatewayIntentBits } = require('discord.js');

  discordClient = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  discordStartedAt = Date.now();
  discordClient.once('clientReady', async () => {
    console.log(`Discord-Bot eingeloggt als ${discordClient.user.tag}`);
    await resolveDiscordTargets();
    discordReady = true;
    flushDiscordPending();
    discordReadyWaiters.splice(0).forEach((fn) => fn());
    if (DISCORD_STATUS_MESSAGE && !instanceIdle && !discordStatus) {
      discordStatus = createStatusMessage({
        client: discordClient,
        channelId: DISCORD_STATUS_CHANNEL_ID || DISCORD_CHANNEL_ID,
        file: DISCORD_STATUS_FILE,
        build: () => accountOverviewMessage({ live: true }),
        every: DISCORD_STATUS_EVERY,
        isTemporary: discordTemporaryError,
        isIdle: () => instanceIdle,
      });
      discordStatus.start();
    }
  });
  // Kommt der Bot nicht rechtzeitig online, gehen die aufgehobenen Meldungen per Webhook raus
  setTimeout(() => {
    if (!discordReady && discordPending.length > 0) {
      console.warn('Discord-Bot ist noch nicht verbunden - aufgehobene Meldungen gehen per Webhook raus');
      flushDiscordPending();
    }
  }, DISCORD_READY_WAIT_MS + 1000);

  const EPHEMERAL = MessageFlags.Ephemeral;

  // Schreibt ins Log, WARUM ein Discord-Klick nicht geklappt hat
  function logInteractionProblem(where, e) {
    const code = e && e.code;
    if (code === 10062) {
      console.warn(`[Diagnose] Discord-Klick (${where}) kam zu spät an - Discord gibt nur 3 Sekunden. Der Prozess war in dem Moment ausgelastet; im Discord stand "Interaktion fehlgeschlagen".`);
    } else if (code === 40060) {
      console.warn(`[Diagnose] Discord-Klick (${where}) wurde schon von einer ANDEREN Instanz beantwortet - läuft der AFK-Manager doppelt (z.B. zusätzlich auf einem zweiten Rechner)?`);
    } else {
      console.error(`Discord-Interaction Fehler (${where}):`, e && e.message);
    }
  }

  async function denyWithoutRole(interaction, detail = interaction.customId) {
    if (hasAllowedRole(interaction.member)) return false;
    auditDiscord(interaction.user, interaction.channel, 'Klick abgelehnt (keine Berechtigung)', null, detail);
    await interaction.reply({ content: '❌ Du hast keine Berechtigung dafür.', flags: EPHEMERAL })
      .catch((e) => logInteractionProblem('Rechte-Hinweis', e));
    return true;
  }

  discordClient.on('interactionCreate', async (interaction) => {
    let where = 'unbekannt';
    try {
      // ---------- Bestehender Start-Button (bei "anderswo eingeloggt") ----------
      if (interaction.isButton() && interaction.customId.startsWith('start_')) {
        where = 'Start-Button';
        const username = interaction.customId.slice('start_'.length);
        // Verknuepfte Discord-Mitglieder (siehe discordLinkFor) duerfen ihre eigenen Accounts starten
        const link = hasAllowedRole(interaction.member) ? null : discordLinkFor(interaction.user, interaction.member);
        if (!(link && link.names.has(connUser(username))) && await denyWithoutRole(interaction)) return;
        // ERST Discord antworten, DANN den Bot starten: Discord erlaubt nur 3 Sekunden fuer
        // die Antwort, sonst steht dort "Die Anwendung hat nicht rechtzeitig reagiert".
        // Der Start laeuft auch dann los, wenn die Antwort zu spaet kommt - aber NICHT, wenn
        // eine andere Instanz den Klick schon beantwortet hat (die startet ihn dann selbst).
        let otherInstance = false;
        await interaction.update({
          content: `${interaction.message.content}\n\n▶️ **${connLabel(username)}** wird jetzt gestartet...`,
          components: [],
        }).catch((e) => {
          logInteractionProblem(`Start-Button ${username}`, e);
          if (e && e.code === 40060) otherInstance = true;
        });
        if (!otherInstance) {
          forgetElsewhereNotice(username, interaction.message.id);
          auditDiscord(interaction.user, interaction.channel, 'Gestartet (Knopf)', username, linkNote(link));
          requestBotStart(username, { manual: true, source: `über den Knopf (${interaction.user.username})` });
        }
        return;
      }

      // ---------- Auswahlfeld unter der Account-Übersicht: starten oder stoppen ----------
      if (interaction.isStringSelectMenu() && interaction.customId.startsWith(ACCOUNT_SELECT_PREFIX)) {
        where = 'Auswahlfeld';
        const [, action, key] = /^(start|stop):(.+)$/.exec((interaction.values || [])[0] || '') || [];
        if (!action) return;
        where = `Auswahlfeld ${key}`;
        const onlyFor = (content) => ({ content, flags: EPHEMERAL, allowedMentions: { parse: [] } }); // sieht nur, wer geklickt hat
        const link = hasAllowedRole(interaction.member) ? null : discordLinkFor(interaction.user, interaction.member);
        if (!link && await denyWithoutRole(interaction, `${action} ${key}`)) return;
        if (link && !link.names.has(connUser(key))) {
          auditDiscord(interaction.user, interaction.channel, 'Klick abgelehnt (nicht der eigene Account)', key, linkNote(link));
          await interaction.reply(onlyFor(`❌ Den Account „${connUser(key)}“ darfst du nicht bedienen.\n${accountsHint(link)}`))
            .catch((e) => logInteractionProblem(where, e));
          return;
        }
        // Wie beim Start-Knopf: erst Discord antworten (nur 3 Sekunden Zeit), dann handeln
        let otherInstance = false;
        await interaction.deferUpdate().catch((e) => {
          logInteractionProblem(where, e);
          if (e && e.code === 40060) otherInstance = true;
        });
        if (otherInstance) return;
        const tell = (content) => interaction.followUp(onlyFor(content)).catch((e) => logInteractionProblem(where, e));
        if (!connectionExists(key)) {
          tell(`❌ ${connUser(key)} gibt es im Manager nicht mehr.`);
        } else if (isConnActive(key) === (action === 'start')) {
          // jemand war schneller - nicht aus Versehen das Gegenteil tun
          tell(`ℹ️ **${connLabel(key)}** ist schon ${action === 'start' ? 'gestartet' : 'gestoppt'} (gerade: ${bots[key] ? bots[key].status : 'gestoppt'}).`);
        } else {
          auditDiscord(interaction.user, interaction.channel, action === 'start' ? 'Gestartet (Auswahl)' : 'Gestoppt (Auswahl)', key, linkNote(link));
          if (action === 'start') requestBotStart(key, { manual: true, source: `über das Auswahlfeld (${interaction.user.username})` });
          else stopByUser(key);
        }
        accountSelectRound++;
        if (discordStatus && discordStatus.isCurrent(interaction.message && interaction.message.id)) discordStatus.refresh();
        else await interaction.editReply(accountOverviewMessage()).catch((e) => logInteractionProblem(where, e)); // Antwort auf !list
        return;
      }
    } catch (e) {
      logInteractionProblem(where, e);
    }
  });

  // "Name", "Name@lobby" (Kuerzel oder Servername), "Name@alle" -> Verbindungen
  // Rueckgabe: { keys, account, server, all } oder { error }
  const findServerByText = (text) => {
    const x = String(text || '').trim().toLowerCase();
    if (!x) return null;
    return servers.find((sv) => sv.id === x || sv.tag === x) || servers.find((sv) => sv.name.toLowerCase() === x) || null;
  };
  const resolveTarget = (text) => {
    const raw = String(text || '').trim();
    const at = raw.lastIndexOf('@');
    const namePart = at > 0 ? raw.slice(0, at).trim() : raw;
    const serverPart = at > 0 ? raw.slice(at + 1).trim() : null;
    const account = accounts.find((a) => a.username.toLowerCase() === namePart.toLowerCase());
    if (!account) return { error: `Unbekannter Account "${namePart}".` };
    if (serverPart === null) return { keys: [account.username], account, server: defaultServer };
    if (/^(alle|all)$/i.test(serverPart)) return { keys: connKeysOfAccount(account.username), account, all: true };
    const sv = findServerByText(serverPart);
    if (!sv) {
      return { error: `Unbekannter Server "${serverPart}". Server: ${servers.map((x) => `\`${x.tag || x.id}\``).join(', ')}` };
    }
    const key = connKey(account.username, sv.id);
    if (!connectionExists(key)) return { error: `${account.username} ist nicht auf ${sv.name}.`, account, server: sv };
    return { keys: [key], account, server: sv };
  };
  // Hinweis im Protokoll, ueber welchen Dashboard-Nutzer ein eingeschraenktes Mitglied handeln durfte
  const linkNote = (link, detail = '') => (link ? `${detail ? `${detail} · ` : ''}als Dashboard-Nutzer ${link.via.map((v) => `„${v}“`).join(', ')}` : detail);
  const accountsHint = (link = null) => (link
    ? `Deine Accounts: ${[...link.names].filter((n) => accounts.some((a) => a.username === n)).join(', ') || '(keine)'}`
    : `Bekannte Accounts: ${accounts.map((a) => a.username).join(', ') || '(keine)'}`) +
    (servers.length > 1 ? `\nWeitere Server: ${servers.filter((sv) => !sv.isDefault).map((sv) => `\`@${sv.id}\``).join(', ')} (z.B. \`Name@${servers[1].id}\`, \`Name@alle\`)` +
      (defaultServer.tag ? ` - Standardserver: \`Name\` oder \`Name@${defaultServer.tag}\`` : '') : '');

  // Status-Nachricht: jede neue Nachricht im Kanal (auch von Bots) schiebt sie nach unten
  discordClient.on('messageCreate', (message) => { if (discordStatus) discordStatus.activity(message); });
  discordClient.on('messageDelete', (message) => { if (discordStatus && message) discordStatus.deleted(message.id); });
  discordClient.on('messageDeleteBulk', (messages) => {
    if (discordStatus && messages && typeof messages.keys === 'function') for (const id of messages.keys()) discordStatus.deleted(id);
  });

  discordClient.on('messageCreate', async (message) => {
    if (message.author.bot) return;
    // Befehle gelten im Bot-Kanal (und in Kanaelen, die eine Erweiterung freigegeben hat)
    const isCommandChannel = message.channelId === DISCORD_CHANNEL_ID || extraCommandChannels.has(message.channelId);
    if (!isCommandChannel) return;

    const content = message.content.trim();

    // Rollen-Pruefung nur bei tatsaechlichen Befehlsversuchen (fangen mit "!" an),
    // damit normale Chat-Nachrichten im Kanal nicht faelschlicherweise abgewiesen werden
    // Ohne erlaubte Rolle: mit einem Dashboard-Nutzer verknuepfte Mitglieder duerfen dessen Accounts
    // bedienen (link = { names, via }) - nur !start, !stop, !mc und !list
    let link = null;
    if (content.startsWith('!') && !hasAllowedRole(message.member)) {
      link = discordLinkFor(message.author, message.member);
      if (!link) {
        auditDiscord(message.author, message.channel, 'Befehl abgelehnt (keine Berechtigung)', null, content.slice(0, 120));
        message.reply('❌ Du hast keine Berechtigung, diese Befehle zu nutzen.').catch(() => {});
        return;
      }
      const limitedOk = /^!(list|status)$/i.test(content) || /^!(start|stop)\s+\S/i.test(content) ||
        content === DISCORD_COMMAND_PREFIX || content.startsWith(`${DISCORD_COMMAND_PREFIX} `);
      if (!limitedOk) {
        auditDiscord(message.author, message.channel, 'Befehl abgelehnt (nur eigene Accounts)', null, linkNote(link, content.slice(0, 120)));
        message.reply(`❌ Das darfst du nicht. Du kannst deine Accounts starten, stoppen und darüber schreiben: \`!start Name\`, \`!stop Name\`, \`${DISCORD_COMMAND_PREFIX} Name Text\`.\n${accountsHint(link)}`).catch(() => {});
        return;
      }
    }
    // Darf dieses Mitglied diesen Account bedienen?
    const mayUse = (accountName) => !link || link.names.has(connUser(accountName));

    // ---------- !rename: gibt es nicht mehr (der Manager uebernimmt den Namen selbst) ----------
    if (/^!rename(\s|$)/i.test(content)) {
      message.reply('ℹ️ Umbenennen ist nicht mehr nötig: Wird der Name bei Minecraft geändert, übernimmt der Manager ihn beim nächsten Login automatisch.').catch(() => {});
      return;
    }

    // ---------- !primary Accountname: legt die Chat-Quelle fest ----------
    const primaryMatch = content.match(/^!(primary|setchatsource)\s+(.+)$/i);
    if (primaryMatch) {
      const target = primaryMatch[2].trim();
      const resolved = resolveTarget(target);
      if (resolved.error || resolved.all) {
        message.reply(
          `❌ ${resolved.error || 'Bitte einen Server angeben, nicht @alle.'} Beispiel: \`!primary Accountname\`\n` + accountsHint()
        ).catch(() => {});
        return;
      }
      const key = resolved.keys[0];
      if (!isDefaultConn(key)) {
        if (isBedrockAccount(connUser(key))) {
          message.reply('❌ Bedrock-Accounts können keine Chat-Quelle sein.').catch(() => {});
          return;
        }
        extraConnections.forEach((c) => {
          if (c.server === connServerId(key)) c.preferredChatSource = c.username === connUser(key);
        });
        saveExtraConnections();
        broadcastAccountList();
        auditDiscord(message.author, message.channel, 'Chat-Quelle festgelegt', key);
        message.reply(`⭐ ${connLabel(key)} ist jetzt die Chat-Quelle für ${resolved.server.name}.`).catch(() => {});
        return;
      }
      const matchedAccount = resolved.account;
      makeAccountPrimary(matchedAccount.username);
      auditDiscord(message.author, message.channel, 'Chat-Quelle festgelegt', matchedAccount.username);
      message.reply(`⭐ ${matchedAccount.username} ist jetzt die Chat-Quelle.`).catch(() => {});
      return;
    }

    // ---------- !add Accountname: neuen Account hinzufuegen und starten ----------
    const addMatch = content.match(/^!add\s+(.+)$/i);
    if (addMatch && addMatch[1].includes('@')) {
      const raw = addMatch[1].trim();
      const at = raw.lastIndexOf('@');
      const name = raw.slice(0, at).trim();
      const sv = findServerByText(raw.slice(at + 1));
      const acc = accounts.find((a) => a.username.toLowerCase() === name.toLowerCase());
      if (!acc) {
        message.reply(`❌ Den Account "${name}" gibt es noch nicht – zuerst \`!add ${name}\`, dann \`!add ${name}@server\`.`).catch(() => {});
        return;
      }
      if (!sv) {
        message.reply(`❌ Unbekannter Server. Server: ${servers.map((x) => `\`${x.id}\``).join(', ')}`).catch(() => {});
        return;
      }
      const problem = addConnectionProblem(acc.username, sv.id);
      if (problem) {
        message.reply(`❌ ${problem.error}`).catch(() => {});
        return;
      }
      const key = addConnection(acc.username, sv.id);
      auditDiscord(message.author, message.channel, 'Verbindung angelegt und gestartet', key, `${sv.name} (${sv.host})`);
      requestBotStart(key, { manual: true, source: `per !add von ${message.author.username}` });
      broadcastAccountList();
      message.reply(`✅ **${acc.username}** geht jetzt zusätzlich auf **${sv.name}** und wird gestartet.`).catch(() => {});
      return;
    }
    if (addMatch) {
      const newUsername = addMatch[1].trim();
      const addProblem = accountNameProblem(newUsername);
      if (addProblem) {
        message.reply(`❌ ${addProblem}`).catch(() => {});
        return;
      }
      if (accounts.find((a) => a.username.toLowerCase() === newUsername.toLowerCase())) {
        message.reply(`❌ Account "${newUsername}" existiert schon.`).catch(() => {});
        return;
      }
      if (pausedByName(newUsername)) {
        message.reply(`⏸️ **${pausedByName(newUsername).account.username}** ist pausiert. Zurückholen geht im Dashboard in der Verwaltung unter „Pausierte Accounts“ – dann ist kein neuer Login nötig.`).catch(() => {});
        return;
      }
      const isFirstAccount = accounts.length === 0;
      accounts.push({
        username: newUsername,
        authType: 'premium',
        everJoined: false,
        preferredChatSource: isFirstAccount,
        ...newCacheIds(newUsername),
        notifyElsewhere: false, // Glocke bei neuen Accounts aus - im Dashboard einschaltbar
        autoChat: templateFor(DEFAULT_SERVER_ID),
      });
      if (isFirstAccount) currentChatSourceUsername = newUsername;
      saveAccounts();
      broadcastAccountList();
      auditDiscord(message.author, message.channel, 'Account angelegt und gestartet', newUsername);
      message.reply(
        `✅ **${newUsername}** hinzugefügt und wird gestartet. Falls ein Microsoft-Login nötig ist, kommt der Code gleich hier im Kanal.`
      ).catch(() => {});
      requestBotStart(newUsername, { manual: true });
      return;
    }

    // ---------- !list / !status: Uebersicht aller Accounts ----------
    // Im Kanal der Status-Nachricht: holt sie sofort nach unten. Sonst (Status-Nachricht aus,
    // anderer Kanal einer Erweiterung): Antwort mit der Uebersicht wie frueher.
    if (/^!(list|status)$/i.test(content)) {
      if (discordStatus && message.channelId === (DISCORD_STATUS_CHANNEL_ID || DISCORD_CHANNEL_ID)) {
        discordStatus.bump();
        return;
      }
      message.reply(accountOverviewMessage()).catch(() => {});
      return;
    }

    // ---------- !start / !stop Accountname (oder "all") ----------
    const startStopMatch = content.match(/^!(start|stop)\s+(.+)$/i);
    if (startStopMatch) {
      const action = startStopMatch[1].toLowerCase();
      const target = startStopMatch[2].trim();

      if (target.toLowerCase() === 'all' || target.toLowerCase() === 'alle') {
        // Alle Accounts auf allen Servern (wie "Alle starten/stoppen" im Dashboard) - verknuepfte
        // Mitglieder: nur ihre eigenen
        const keys = allConnKeys().filter((k) => mayUse(k));
        if (keys.length === 0) {
          message.reply(link ? `Du hast keine Accounts. ${accountsHint(link)}` : 'Keine Accounts vorhanden.').catch(() => {});
          return;
        }
        keys.forEach((k) => {
          if (action === 'start') requestBotStart(k, { manual: true, source: `per „!start all“ von ${message.author.username}` });
          else stopByUser(k);
        });
        auditDiscord(message.author, message.channel, action === 'start' ? 'Alle gestartet' : 'Alle gestoppt', null,
          linkNote(link, link ? keys.join(', ') : ''));
        message.react('✅').catch(() => {});
        return;
      }

      const resolved = resolveTarget(target);
      if (resolved.error || (resolved.account && !mayUse(resolved.account.username))) {
        if (!resolved.error) auditDiscord(message.author, message.channel, 'Befehl abgelehnt (nicht der eigene Account)', resolved.account.username, linkNote(link, content.slice(0, 120)));
        message.reply(
          `❌ ${resolved.error || `Den Account „${resolved.account.username}“ darfst du nicht bedienen.`} Beispiel: \`!${action} Accountname\`, \`!${action} Accountname@server\` oder \`!${action} all\`\n` + accountsHint(link)
        ).catch(() => {});
        return;
      }

      resolved.keys.forEach((k) => {
        if (action === 'start') requestBotStart(k, { manual: true, source: `per !start von ${message.author.username}` });
        else stopByUser(k);
      });
      auditDiscord(message.author, message.channel, action === 'start' ? 'Gestartet' : 'Gestoppt',
        resolved.all ? `${resolved.account.username}@alle` : resolved.keys[0],
        linkNote(link, resolved.all ? resolved.keys.join(', ') : ''));
      message.react('✅').catch(() => {});
      return;
    }

    // ---------- !mc Accountname Nachricht ----------
    if (!content.startsWith(DISCORD_COMMAND_PREFIX)) return;

    const rest = content.slice(DISCORD_COMMAND_PREFIX.length).trim();
    if (!rest) {
      message.reply(`Beispiel: \`${DISCORD_COMMAND_PREFIX} Accountname Hallo Leute\``).catch(() => {});
      return;
    }

    // Accountname ist jetzt Pflicht: erstes Wort MUSS ein bekannter Account sein.
    // Aufteilung an EINEM ODER MEHREREN Leerzeichen, damit z.B. "!mc Name  /befehl"
    // (zwei Leerzeichen) nicht dazu fuehrt, dass der Text mit einem Leerzeichen beginnt -
    // Minecraft wuerde ihn dann als normalen Chat statt als Befehl behandeln.
    const parts = rest.split(/\s+/);
    const maybeAccount = parts[0];
    const resolved = resolveTarget(maybeAccount);

    if (resolved.error || resolved.all || !mayUse(resolved.account.username)) {
      if (!resolved.error && !resolved.all) auditDiscord(message.author, message.channel, 'Befehl abgelehnt (nicht der eigene Account)', resolved.account.username, linkNote(link));
      message.reply(
        `❌ ${resolved.error || (resolved.all ? 'Bitte genau einen Server angeben (nicht @alle).' : `Über den Account „${resolved.account.username}“ darfst du nicht schreiben.`)} Beispiel: \`${DISCORD_COMMAND_PREFIX} Accountname Hallo Leute\`` +
        `${servers.length > 1 ? ` oder \`${DISCORD_COMMAND_PREFIX} Accountname@${servers[1].id} Hallo\`` : ''}\n` + accountsHint(link)
      ).catch(() => {});
      return;
    }

    const targetUsername = resolved.keys[0];
    // Alles nach dem Accountnamen, fuehrende Leerzeichen entfernt
    const chatText = rest.slice(maybeAccount.length).trim();

    if (!chatText) {
      message.reply('Nachricht fehlt nach dem Accountnamen.').catch(() => {});
      return;
    }

    const state = bots[targetUsername];
    if (!state || !state.bot) {
      message.reply(`❌ ${connLabel(targetUsername)} ist gerade nicht online.`).catch(() => {});
      return;
    }

    const sent = sendChatMessage(targetUsername, chatText);
    if (!sent.ok) {
      message.reply(`❌ Konnte nicht über ${connLabel(targetUsername)} senden: ${sent.error}`).catch(() => {});
      return;
    }
    logChat(targetUsername, `(von Discord, ${message.author.username}) ${chatText}`);
    auditDiscord(message.author, message.channel, chatText.startsWith('/') ? 'Befehl gesendet' : 'Chat gesendet', targetUsername, linkNote(link, `"${chatText}"`));
    message.react('✅').catch(() => {});
  });

  // Discord-Teile fuer die Erweiterungen (geladen werden sie nach diesem Block)
  Object.assign(extApi, { discordClient, hasAllowedRole, denyWithoutRole, logInteractionProblem, auditDiscord });

  // Erst einloggen, wenn der Webserver wirklich laeuft - eine doppelt gestartete Instanz
  // (Port belegt) verbindet sich so gar nicht erst mit Discord.
  whenServerListening(() => {
    discordClient.login(DISCORD_BOT_TOKEN).catch((e) => {
      console.error('Discord-Bot Login fehlgeschlagen:', e.message, '- Meldungen gehen per Webhook raus');
      discordStartedAt = 0; // nicht mehr auf den Bot warten
      flushDiscordPending();
    });
  });
} else if (DISCORD_WEBHOOK_URL) {
  console.log('Discord: nur Webhook-Benachrichtigungen aktiv (kein Bot-Token/Kanal fuer Ruecksenden gesetzt).');
}

// ---------- Eigene Erweiterungen ----------
// Liegen im Ordner "erweiterungen" .js-Dateien, werden sie hier geladen. Der Ordner gehoert
// nicht zum Projekt (.gitignore) - fuer Ergaenzungen, die nur auf diesem Rechner laufen.
// Jede Datei exportiert eine Funktion, die das Objekt extApi (oben) bekommt.
loadExtensions(extApi);

// ---------- Discord: taegliche Uptime-Zusammenfassung ----------
// Laeuft um 00:00 Uhr und zeigt die vollen 24h des ABGELAUFENEN Tages.
// ---------- Discord: taegliche Uptime-Zusammenfassung ----------
// Der Ablauf um Mitternacht:
//   1. Zusammenfassung mit den echten Tageswerten senden (getUptimeMs liefert noch die
//      vollen 24h, weil ensureStats() den Reset nicht mehr automatisch macht)
//   2. Danach erst resetDailyStats() aufrufen -> Zaehler starten bei 0 fuer den neuen Tag
// So stehen echte volle 24h in der Zusammenfassung, und der neue Tageszaehler laeuft
// ab genau 00:00 Uhr, ohne irgendwelche Abschneidungen.
let lastDiscordSummaryDate = null;

// Text der Zusammenfassung; msOf(key) liefert die Online-Zeit einer Verbindung
function sendDailySummary(title, msOf) {
  if (accounts.length === 0) return;
  const lines = accounts.map((a) => `**${a.username}**: ${formatDurationServer(msOf(a.username))}`);
  // Weitere Server jeweils als eigener Abschnitt
  for (const sv of servers.filter((x) => !x.isDefault)) {
    const keys = allConnKeys().filter((k) => connServerId(k) === sv.id);
    if (keys.length === 0) continue;
    lines.push('', `__${sv.name}__`);
    keys.forEach((k) => lines.push(`**${connUser(k)}**: ${formatDurationServer(msOf(k))}`));
  }
  const text = lines.join('\n');
  sendDiscordEmbed({
    title,
    description: text.length > 4000 ? text.slice(0, 3990) + '\n…' : text,
    color: DISCORD_COLOR_INFO,
  });
}

// ---------- Tagesstatistik ueber einen Neustart retten ----------
// Die Online-Zeiten von heute stehen jede Minute (und beim Beenden) in statistik.json. Nach einem
// Neustart am selben Tag zaehlen sie dort weiter, wo sie waren; die Zeit, in der der Manager aus
// war, zaehlt nicht. War der Manager um Mitternacht aus, wird die Zusammenfassung des Vortags
// beim Start nachgeholt (mit den Werten bis zum Beenden).
const STATS_FILE = path.join(__dirname, 'statistik.json');
function saveStats() {
  try {
    const totals = {};
    const segments = {};
    const now = Date.now();
    for (const key of Object.keys(accountStats)) {
      totals[key] = Math.round(getUptimeMs(key));
      const st = accountStats[key];
      const segs = (st.segments || []).map(([a, b]) => [a, b]);
      if (st.sessionStart) segs.push([st.sessionStart, now]); // laufende Sitzung bis jetzt
      if (segs.length) segments[key] = segs;
    }
    const data = JSON.stringify({ version: 2, day: getTodayStr(), savedAt: now, summarySentFor: lastDiscordSummaryDate, totals, segments });
    const tmp = STATS_FILE + '.tmp';
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, STATS_FILE);
  } catch (e) {
    console.error('[Statistik] Speichern fehlgeschlagen:', e.message);
  }
}
function restoreStats() {
  if (!fs.existsSync(STATS_FILE)) return;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
  } catch (e) {
    console.warn('[Statistik] statistik.json nicht lesbar - Tageszähler beginnen bei 0:', e.message);
    return;
  }
  if (!raw || typeof raw.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.day) || !raw.totals || typeof raw.totals !== 'object') return;
  const known = new Set(allConnKeys());
  const totals = {};
  for (const [key, ms] of Object.entries(raw.totals)) {
    if (known.has(key) && Number.isFinite(ms) && ms >= 0) totals[key] = Math.min(ms, 24 * 60 * 60 * 1000);
  }
  if (typeof raw.summarySentFor === 'string') lastDiscordSummaryDate = raw.summarySentFor;
  const today = getTodayStr();
  if (raw.day === today) {
    const mid = startOfToday();
    const savedAt = Number.isFinite(raw.savedAt) ? Math.min(raw.savedAt, Date.now()) : Date.now();
    for (const [key, ms] of Object.entries(totals)) {
      const st = ensureStats(key);
      st.totalMs = ms;
      st.sessionStart = null;
      st.day = today;
      st.segments = [];
      const list = raw.segments && Array.isArray(raw.segments[key]) ? raw.segments[key] : null;
      if (list) {
        const ok = list
          .slice(-1000) // Sicherheitsgrenze, gespeichert werden höchstens 150 pro Verbindung
          .filter((x) => Array.isArray(x) && Number.isFinite(x[0]) && Number.isFinite(x[1]) && x[1] > x[0])
          .map(([a, b]) => [Math.max(a, mid), Math.min(b, savedAt)])
          .filter(([a, b]) => b > a)
          .sort((x, y) => x[0] - y[0]);
        for (const [a, b] of ok) addSegment(st, a, b);
      } else if (!raw.segments && ms > 0) {
        // ältere statistik.json ohne Zeitleiste: so tun, als wäre es am Stück bis zum Speichern gewesen
        addSegment(st, Math.max(mid, savedAt - ms), savedAt);
      }
    }
    console.log(`[Statistik] Online-Zeiten von heute übernommen (${Object.keys(totals).length} Verbindungen)`);
  } else if (raw.day < today && lastDiscordSummaryDate !== raw.day) {
    // Mitternacht verpasst (Manager war aus): Zusammenfassung des Tages nachholen
    const [y, m, d] = raw.day.split('-');
    console.log(`[Statistik] Zusammenfassung vom ${d}.${m}.${y} wird nachgeholt (Manager war um Mitternacht aus)`);
    sendDailySummary(`📊 Tageszusammenfassung vom ${d}.${m}. (nachgeholt)`, (key) => totals[key] || 0);
    lastDiscordSummaryDate = raw.day;
  }
}
restoreStats();
setInterval(saveStats, 60 * 1000).unref();
process.on('exit', saveStats);

setInterval(() => {
  const now = new Date();
  if (now.getHours() === 0 && now.getMinutes() === 0) {
    const yesterday = getTodayStr(new Date(now.getTime() - 60 * 1000));
    if (lastDiscordSummaryDate !== yesterday) {
      lastDiscordSummaryDate = yesterday;

      // Schritt 1: Zusammenfassung mit den Werten des abgelaufenen Tages senden.
      // getUptimeMs() liefert hier noch die korrekten 24h-Werte, da ensureStats()
      // keinen automatischen Reset mehr macht.
      sendDailySummary('📊 Tageszusammenfassung', getUptimeMs);

      // Schritt 2: Erst NACH dem Senden die Zaehler fuer den neuen Tag auf 0 setzen.
      resetDailyStats();
      saveStats();
    }
  }
}, 60 * 1000);

// ---------- Selbstdiagnose ----------
// Schreibt nur dann etwas ins Log, wenn es relevant ist:
//  - der Prozess "haengt" (Event-Loop blockiert) -> erklaert Discord-Timeouts / langsame Seite
//  - Speicherverbrauch alle 10 Minuten -> zeigt ein langsames Wachstum (Speicherleck)
//  - warum der Prozess beendet wurde -> fehlt die Zeile vor einem Neustart, wurde der Prozess
//    hart abgeschossen (Speicher voll / Absturz), nicht normal beendet
//  - haengt er, einmal pro Stunde ein kurzes Profil: WAS im Haupt-Thread die Zeit braucht
//  - wie ausgelastet der Haupt-Thread und die Bedrock-Threads sind (100% = kommt nicht hinterher)
const diagMb = (n) => Math.round(n / 1048576);
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
let lastMemoryLogAt = 0;
let lastCpuUsage = process.cpuUsage();
let lastCpuAt = Date.now();
let lastLoopUse = performance.eventLoopUtilization();
// Zusaetzlich eine eigene, einfache Messung: monitorEventLoopDelay uebersieht Haenger, die in
// I/O-Callbacks oder Microtasks passieren (z.B. beim Verarbeiten eingehender Pakete) - ein
// Timer, der zu spaet kommt, merkt jeden Haenger.
const LAG_TICK_MS = 200;
let lagLastAt = performance.now();
let lagMaxMs = 0;
setInterval(() => {
  const now = performance.now();
  lagMaxMs = Math.max(lagMaxMs, now - lagLastAt - LAG_TICK_MS);
  lagLastAt = now;
}, LAG_TICK_MS).unref();

// Profil des Haupt-Threads bei einem Haenger: hoechstens alle DIAG_PROFILE_MINUTES Minuten
// (Standard 60, 0 = aus), nicht in den ersten 10 Minuten nach dem Start (da verbinden sich
// gerade alle Accounts - das ist normal und sagt nichts ueber den Dauerbetrieb).
const DIAG_PROFILE_MINUTES = (() => {
  const v = parseInt(process.env.DIAG_PROFILE_MINUTES ?? '60', 10);
  return Number.isFinite(v) && v >= 0 ? v : 60;
})();
const DIAG_PROFILE_SECONDS = 10;
const DIAG_PROFILE_NOT_BEFORE_MS = 10 * 60 * 1000;
const diagStartedAt = Date.now();
let lastProfileAt = 0;
let profileRunning = false;
function maybeProfileMainThread(hangMs) {
  if (!DIAG_PROFILE_MINUTES || profileRunning) return;
  const now = Date.now();
  if (now - diagStartedAt < DIAG_PROFILE_NOT_BEFORE_MS) return;
  if (lastProfileAt && now - lastProfileAt < DIAG_PROFILE_MINUTES * 60 * 1000) return;
  lastProfileAt = now;
  profileRunning = true;
  cpuProfil.profileMainThread(DIAG_PROFILE_SECONDS * 1000)
    .then((summary) => {
      for (const line of cpuProfil.profileLines(summary, `${DIAG_PROFILE_SECONDS} s, nach einem Hänger von ${hangMs} ms`)) console.warn(line);
    })
    .catch(() => {})
    .finally(() => { profileRunning = false; });
}

// Auslastung der Bedrock-Threads seit der letzten Diagnose-Zeile, die hoechsten zuerst
function bedrockThreadLoadText() {
  const loads = [];
  for (const [key, st] of Object.entries(bots)) {
    const c = st && st.bot;
    if (!c || typeof c.threadLoad !== 'function') continue;
    const u = c.threadLoad();
    if (u != null) loads.push([key, u]);
  }
  if (!loads.length) return '';
  loads.sort((a, b) => b[1] - a[1]);
  const shown = loads.slice(0, 5).map(([k, u]) => `${k} ${Math.round(u * 100)}%`).join(', ');
  return `, Bedrock-Threads: ${shown}${loads.length > 5 ? ` (+${loads.length - 5} weitere)` : ''}`;
}

// Java-Entlastung (java-entlastung.js): bei wie vielen Bots ist die Physik gerade pausiert, und
// wie viele Block-Aenderungen pro Sekunde kamen seit der letzten Zeile an (Farmen in der Naehe)?
let lastJavaBlockCount = 0;
let lastJavaBlockAt = Date.now();
function javaReliefText() {
  let java = 0;
  let paused = 0;
  for (const st of Object.values(bots)) {
    const p = st && st.bot && st.bot.__physikPause;
    if (!p) continue;
    java++;
    if (p.paused) paused++;
  }
  const now = Date.now();
  const perSec = Math.round((javaBlockCounter.n - lastJavaBlockCount) / Math.max(1, (now - lastJavaBlockAt) / 1000));
  lastJavaBlockCount = javaBlockCounter.n;
  lastJavaBlockAt = now;
  return `${java ? `, Java-Physik pausiert ${paused}/${java}` : ''}${MC_LEAN_BLOCK_UPDATES && javaBlockCounter.n ? `, Java-Blockänderungen/s ${perSec}` : ''}`;
}

setInterval(() => {
  const maxMs = Math.round(Math.max(loopDelay.max / 1e6, lagMaxMs));
  const p99Ms = Math.round(loopDelay.percentile(99) / 1e6);
  loopDelay.reset();
  lagMaxMs = 0;
  const mem = process.memoryUsage();
  if (maxMs >= 1000) {
    console.warn(`[Diagnose] Prozess hing bis zu ${maxMs} ms (99% der Zeit unter ${p99Ms} ms) - RAM ${diagMb(mem.rss)} MB, Heap ${diagMb(mem.heapUsed)} MB`);
    maybeProfileMainThread(maxMs);
  }
  if (Date.now() - lastMemoryLogAt >= 10 * 60 * 1000) {
    lastMemoryLogAt = Date.now();
    const limit = v8.getHeapStatistics().heap_size_limit;
    // CPU des Prozesses seit der letzten Zeile (100% = ein Kern voll ausgelastet)
    const cpu = process.cpuUsage(lastCpuUsage);
    const secs = Math.max(1, (Date.now() - lastCpuAt) / 1000);
    lastCpuUsage = process.cpuUsage();
    lastCpuAt = Date.now();
    const cpuPct = Math.round((cpu.user + cpu.system) / 1e4 / secs);
    let bedrockInfo = '';
    if (bedrockPacketTotals.read || bedrockPacketTotals.dropped) {
      const rate = (n) => { const r = n / secs; return r >= 10 ? String(Math.round(r)) : r.toFixed(1); };
      bedrockInfo = `, Bedrock-Pakete/s gelesen ${rate(bedrockPacketTotals.read)}, verworfen ${rate(bedrockPacketTotals.dropped)}`;
      bedrockPacketTotals.read = 0;
      bedrockPacketTotals.dropped = 0;
    }
    // Haupt-Thread: Anteil der Zeit, in der er gearbeitet hat (100% = kommt nicht mehr hinterher)
    const loopUse = performance.eventLoopUtilization();
    const mainPct = Math.round(performance.eventLoopUtilization(loopUse, lastLoopUse).utilization * 100);
    lastLoopUse = loopUse;
    console.log(`[Diagnose] RAM ${diagMb(mem.rss)} MB, Heap ${diagMb(mem.heapUsed)} von max. ${diagMb(limit)} MB, CPU ${cpuPct}%, Hauptthread ${mainPct}%, ${Object.values(bots).filter((b) => b && b.bot).length} Bots verbunden${javaReliefText()}${bedrockInfo}${bedrockThreadLoadText()}`);
  }
}, 60 * 1000).unref();
['SIGINT', 'SIGTERM'].forEach((sig) => {
  process.on(sig, async () => {
    console.log(`[Diagnose] ${sig} empfangen - Server wird normal beendet`);
    // Status-Nachricht im Discord als "aus" markieren (wartet hoechstens 3 Sekunden)
    if (discordStatus) await discordStatus.shutdown(STATUS_OFF_EMBED, 3000).catch(() => {});
    process.exit(0);
  });
});
process.on('exit', (code) => console.log(`[Diagnose] Prozess beendet (Code ${code})`));

server.listen(PORT, () => {
  console.log(`AFK-Manager laeuft auf Port ${PORT}`);
  if (MC_SERVER_HOST) console.log(`Zielserver: ${MC_SERVER_HOST}:${MC_SERVER_PORT}`);
  else console.error('[Server] MC_SERVER_HOST fehlt in der .env - ohne Standardserver startet kein Account! Bitte eintragen und neu starten.');
  if (servers.length > 1) console.log(`Weitere Server: ${servers.filter((sv) => !sv.isDefault).map((sv) => `${sv.name} (${sv.host})`).join(', ')}`);

  // Start-Meldung; wird bearbeitet, bis alle Accounts online sind (siehe startupReport)
  const autoStartCount = allConnKeys().filter((k) => !(connSettings(k) || {}).stopped).length;
  startStartupReport(
    MC_SERVER_HOST
      ? `Verbindet mit ${defaultServer.name.toLowerCase() === MC_SERVER_HOST.toLowerCase() ? MC_SERVER_HOST : `${defaultServer.name} (${MC_SERVER_HOST})`}, ${autoStartCount} Account(s) werden automatisch gestartet` +
        `${allConnKeys().some(isUserStopped) ? `, ${allConnKeys().filter(isUserStopped).length} bleiben gestoppt` : ''}` +
        `${allConnKeys().some(isStoppedElsewhere) ? `, ${allConnKeys().filter(isStoppedElsewhere).length} anderswo eingeloggt` : ''}.`
      : 'MC_SERVER_HOST fehlt in der .env - es startet kein Account.',
    !!MC_SERVER_HOST && autoStartCount > 0
  );

  // Alle gespeicherten Accounts automatisch starten (z.B. nach Stromausfall/Neustart via pm2).
  // Laeuft ueber die Reconnect-Warteschlange, damit sie nacheinander statt gleichzeitig
  // einen Microsoft-Login versuchen (verhindert 429-Fehler bei vielen Accounts).
  allConnKeys().forEach((key) => {
    if ((connSettings(key) || {}).stopped) {
      console.log(`Auto-Start übersprungen (war gestoppt, startet erst wieder per Start): ${key}`);
      if (!bots[key]) {
        bots[key] = { bot: null, status: 'gestoppt', hideTimer: null, autoChatTimers: [], manualStop: true, hasSpawnedThisConnection: false };
      }
      return;
    }
    console.log(`Auto-Start (Serverstart): ${key}`);
    // bots-Objekt vorab anlegen damit der Status auf der Webseite sofort sichtbar ist,
    // auch wenn der Account noch in der Warteschlange auf seinen Verbindungsversuch wartet.
    if (!bots[key]) {
      bots[key] = { bot: null, status: 'Warteschlange...', hideTimer: null, autoChatTimers: [], manualStop: false, hasSpawnedThisConnection: false };
    }
    requestBotStart(key, { source: 'nach einem Neustart des AFK-Managers' });
  });
  broadcastAccountList();

  // Regelmaessig die Account-Liste neu senden, damit die Uptime-Anzeige live mitzaehlt
  setInterval(() => broadcastAccountList(), 30 * 1000);
});
