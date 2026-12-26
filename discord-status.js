// Status-Nachricht im Discord: eine Account-Übersicht, die immer ganz unten im Bot-Kanal steht.
//
// - Ändert sich ein Status (online, offline, verbindet ...), wird die Nachricht bearbeitet -
//   höchstens alle paar Sekunden, damit viele Wechsel auf einmal (z.B. beim Start) zu einer
//   Bearbeitung zusammenfallen.
// - Sind seit der Übersicht `every` andere Nachrichten in den Kanal gekommen (von Menschen, Bots,
//   Webhooks oder unseren eigenen Meldungen; die Antwort unseres Bots auf einen Befehl zählt nicht
//   extra), wird sie nach kurzer Ruhe neu geschickt und die alte
//   gelöscht. Wird ununterbrochen geschrieben, kommt sie spätestens nach maxWaitMs nach unten.
//   Sie geht "stumm" raus (ohne Push-Benachrichtigung) - Bearbeitungen benachrichtigen ohnehin nicht.
// - Die ID der Nachricht steht in einer kleinen Datei, damit nach einem Neustart die alte
//   gelöscht wird statt liegen zu bleiben.
// - Beim normalen Beenden wird sie als "AFK-Manager ist aus" markiert, damit niemand einem
//   veralteten "online" glaubt.
'use strict';

const fs = require('fs');

const UNKNOWN_MESSAGE = 10008;
const SUPPRESS_NOTIFICATIONS = 4096; // MessageFlags.SuppressNotifications ("@silent")
const UNKNOWN_CHANNEL = 10003;

function createStatusMessage(opts) {
  const {
    client,                 // discord.js-Client
    channelId,              // Kanal der Übersicht
    file,                   // Datei für die Nachrichten-ID (oder null)
    build,                  // () => { embeds: [...], components: [...] } - aktueller Inhalt, ohne Uhrzeit
    every = 5,              // erst nach so vielen anderen Nachrichten wieder nach unten
    quietMs = 10 * 1000,    // so lange muss der Kanal ruhig sein, bevor sie neu kommt
    maxWaitMs = 60 * 1000,  // spätestens dann kommt sie trotzdem
    editGapMs = 5 * 1000,   // Mindestabstand zwischen zwei Bearbeitungen
    retryMs = 30 * 1000,    // Discord gerade nicht erreichbar -> so lange warten
    blockMs = 10 * 60 * 1000, // Bot darf im Kanal nicht schreiben -> so lange Pause
    checkMs = 30 * 1000,    // zur Sicherheit regelmäßig vergleichen
    isTemporary = () => false,
    isIdle = () => false,
    log = (m) => console.log(m),
    warn = (m) => console.warn(m),
  } = opts;

  const st = {
    id: null,          // aktuelle Status-Nachricht
    lastSeen: null,    // neueste Nachricht im Kanal (vom Gateway)
    since: 0,          // andere Nachrichten seit der Übersicht
    key: null,         // Inhalt, der gerade in der Nachricht steht
    builtKey: null,    // zuletzt gebauter Inhalt (für die Uhrzeit "Stand")
    changedAt: Date.now(),
    orphans: [],       // alte Nachrichten, deren Löschen noch nicht geklappt hat: { channelId, id }
    pendingSince: 0,   // seit wann sie neu nach unten muss (0 = steht unten)
    repostTimer: null,
    editTimer: null,
    retryTimer: null,
    lastEditAt: 0,
    blockedUntil: 0,
    blockLogged: false,
    started: false,
    stopped: false,
  };
  let checkTimer = null;
  let chain = Promise.resolve();
  // Alles nacheinander, damit sich Senden, Bearbeiten und Löschen nicht überholen
  const run = (fn) => {
    chain = chain.then(fn).catch((e) => warn(`Discord-Status: unerwarteter Fehler (${e && e.message})`));
    return chain;
  };

  function save() {
    if (!file) return;
    const data = { channelId, messageId: st.id, orphans: st.orphans.slice(-20) };
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
      fs.renameSync(`${file}.tmp`, file);
    } catch (e) {
      warn(`Discord-Status: konnte ${file} nicht speichern (${e.message})`);
    }
  }

  function load() {
    if (!file) return;
    let data = null;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return; }
    if (!data || typeof data !== 'object') return;
    const okId = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(x);
    if (Array.isArray(data.orphans)) {
      st.orphans = data.orphans.filter((o) => o && okId(o.id) && okId(o.channelId)).slice(-20);
    }
    if (okId(data.messageId)) {
      // Nachricht vom letzten Lauf: im selben Kanal wird sie beim ersten Neu-Schicken ersetzt,
      // in einem anderen Kanal (Einstellung geändert) nur gelöscht
      if (data.channelId === channelId) st.id = data.messageId;
      else if (okId(data.channelId)) st.orphans.push({ channelId: data.channelId, id: data.messageId });
    }
  }

  function current() {
    const content = build();
    const key = JSON.stringify(content);
    if (key !== st.builtKey) {
      st.builtKey = key;
      st.changedAt = Date.now();
    }
    const when = new Date(st.changedAt).toISOString();
    return {
      key,
      payload: {
        allowedMentions: { parse: [] },
        embeds: (content.embeds || []).map((e) => ({ ...e, timestamp: when })),
        components: content.components || [],
      },
    };
  }

  const getChannel = async (id = channelId) => {
    const ch = await client.channels.fetch(id);
    if (!ch || typeof ch.send !== 'function') throw Object.assign(new Error('Kanal nicht gefunden'), { code: UNKNOWN_CHANNEL });
    return ch;
  };

  const blocked = () => Date.now() < st.blockedUntil;

  // Ein einziger Wiederholungs-Timer, damit sich bei längeren Störungen nichts aufstaut
  function retryLater(ms, fn) {
    if (st.retryTimer || st.stopped) return;
    st.retryTimer = setTimeout(() => {
      st.retryTimer = null;
      if (!st.stopped) fn();
    }, Math.max(1000, ms));
    st.retryTimer.unref?.();
  }
  const retryRepost = (ms) => retryLater(ms, () => run(repost));

  // Fehler einordnen: kurz weg -> später nochmal; keine Rechte/Kanal weg -> 10 Minuten Pause
  function handleError(what, e) {
    if (isTemporary(e)) {
      retryRepost(retryMs);
      return;
    }
    st.blockedUntil = Date.now() + blockMs;
    if (!st.blockLogged) {
      st.blockLogged = true;
      warn(`Discord-Status: ${what} in Kanal ${channelId} geht nicht (${e && e.message}) - neuer Versuch in ${Math.round(blockMs / 60000)} Minuten. Hat der Bot dort "Kanal ansehen", "Nachrichten senden" und "Links einbetten"?`);
    }
    retryRepost(blockMs + 1000);
  }

  async function deleteOrphans() {
    if (!st.orphans.length) return;
    const rest = [];
    for (const o of st.orphans) {
      try {
        const ch = await getChannel(o.channelId);
        await ch.messages.delete(o.id);
      } catch (e) {
        // schon weg, Kanal weg oder keine Rechte: vergessen; nur bei "kurz weg" später nochmal
        if (isTemporary(e)) rest.push(o);
      }
    }
    if (rest.length !== st.orphans.length) {
      st.orphans = rest;
      save();
    }
  }

  // Neu unten hinschicken, dann die alte löschen (so gibt es keinen Moment ohne Übersicht)
  async function repost() {
    if (st.stopped || isIdle()) return;
    clearTimeout(st.repostTimer);
    st.repostTimer = null;
    if (blocked()) {
      retryRepost(st.blockedUntil - Date.now() + 1000);
      return;
    }
    st.pendingSince = 0;
    const { payload, key } = current();
    let msg;
    try {
      const ch = await getChannel();
      // stumm (nur beim Schicken - beim Bearbeiten lässt Discord dieses Kennzeichen nicht zu)
      msg = await ch.send({ ...payload, flags: SUPPRESS_NOTIFICATIONS });
    } catch (e) {
      if (!st.pendingSince) st.pendingSince = Date.now();
      handleError('Senden', e);
      return;
    }
    const old = st.id;
    st.id = msg.id;
    st.since = 0;
    st.key = key;
    st.lastEditAt = Date.now();
    st.blockLogged = false;
    if (old && old !== msg.id) st.orphans.push({ channelId, id: old });
    save();
    await deleteOrphans();
  }

  async function edit() {
    st.editTimer = null;
    if (st.stopped || isIdle()) return;
    if (blocked()) {
      retryRepost(st.blockedUntil - Date.now() + 1000);
      return;
    }
    if (!st.id) return; // die erste Nachricht ist noch unterwegs
    const { payload, key } = current();
    if (key === st.key) return;
    try {
      const ch = await getChannel();
      await ch.messages.edit(st.id, payload);
      st.key = key;
      st.lastEditAt = Date.now();
    } catch (e) {
      if (e && e.code === UNKNOWN_MESSAGE) {
        // jemand hat sie gelöscht -> neu schicken
        st.id = null;
        save();
        await repost();
        return;
      }
      // "kurz weg": die regelmäßige Prüfung (checkMs) bearbeitet sie später
      if (isTemporary(e)) return;
      handleError('Bearbeiten', e);
    }
  }

  // Der Inhalt hat sich (vielleicht) geändert -> bald bearbeiten
  function changed() {
    if (!st.started || st.stopped || st.editTimer) return;
    const wait = Math.max(1000, st.lastEditAt + editGapMs - Date.now());
    st.editTimer = setTimeout(() => run(edit), wait);
    st.editTimer.unref?.();
  }

  // Sofort bearbeiten (jemand hat im Auswahlfeld etwas angetippt und will sehen, dass es wirkt).
  // Mehrere schnell hintereinander fallen zusammen, solange die erste noch unterwegs ist.
  let refreshWaiting = false;
  function refresh() {
    if (!st.started || st.stopped || refreshWaiting) return;
    refreshWaiting = true;
    clearTimeout(st.editTimer);
    st.editTimer = null;
    run(() => {
      refreshWaiting = false;
      return edit();
    });
  }

  function scheduleRepost() {
    if (!st.pendingSince) st.pendingSince = Date.now();
    clearTimeout(st.repostTimer);
    const delay = Math.max(0, Math.min(quietMs, st.pendingSince + maxWaitMs - Date.now()));
    st.repostTimer = setTimeout(() => run(async () => {
      // Steht sie inzwischen schon unten (z.B. war die "neue" Nachricht unsere eigene)? Dann nichts tun.
      if (st.id && st.lastSeen === st.id) {
        st.pendingSince = 0;
        return;
      }
      await repost();
    }), delay);
    st.repostTimer.unref?.();
  }

  const REPLY_TYPE = 19; // MessageType.Reply
  function isOwnReply(message) {
    const me = client && client.user && client.user.id;
    if (!me || !message.author || message.author.id !== me) return false;
    return !!((message.reference && message.reference.messageId) || message.type === REPLY_TYPE);
  }

  // Jede neue Nachricht im Kanal (auch von Bots und uns selbst)
  function activity(message) {
    if (!message || message.channelId !== channelId) return;
    st.lastSeen = message.id;
    if (!st.started || st.stopped) return;
    if (message.id && message.id === st.id) return; // das ist sie selbst
    // Antworten unseres Bots auf einen Befehl zählen nicht extra: Befehl + Antwort = eine Nachricht
    if (isOwnReply(message)) return;
    st.since++;
    if (st.since >= Math.max(1, every)) scheduleRepost();
  }

  function deleted(messageId) {
    if (!st.started || st.stopped || !messageId || messageId !== st.id) return;
    st.id = null;
    save();
    scheduleRepost();
  }

  return {
    start() {
      if (st.started || isIdle()) return;
      st.started = true;
      load();
      run(repost);
      checkTimer = setInterval(changed, checkMs);
      checkTimer.unref?.();
      log(`Discord-Status: Übersicht steht immer unten in Kanal ${channelId}`);
    },
    changed,
    refresh,
    isCurrent: (messageId) => !!messageId && messageId === st.id,
    activity,
    deleted,
    // !list: sofort nach unten holen
    bump() {
      if (!st.started || st.stopped) return Promise.resolve();
      st.blockedUntil = 0; // jemand fragt ausdrücklich danach -> Pause beenden
      return run(repost);
    },
    // Beim Beenden: Nachricht als "aus" markieren (höchstens timeoutMs warten)
    async shutdown(offEmbed, timeoutMs = 3000) {
      if (!st.started || st.stopped) return;
      st.stopped = true;
      clearTimeout(st.repostTimer);
      clearTimeout(st.editTimer);
      clearTimeout(st.retryTimer);
      clearInterval(checkTimer);
      if (!st.id || isIdle()) return;
      const id = st.id;
      const work = chain.then(async () => {
        const ch = await getChannel();
        // ohne Auswahlfeld: solange der Manager aus ist, würde darauf niemand antworten
        await ch.messages.edit(id, { allowedMentions: { parse: [] }, embeds: [{ ...offEmbed, timestamp: new Date().toISOString() }], components: [] });
      }).catch(() => {});
      await Promise.race([work, new Promise((r) => setTimeout(r, timeoutMs))]);
    },
    // für Tests
    _state: st,
  };
}

module.exports = { createStatusMessage };
