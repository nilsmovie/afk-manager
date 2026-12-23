'use strict';
// ---------- Dialoge vom Server (Java ab Minecraft 1.21.6) ----------
// Server koennen Spielern eigene Fenster schicken: Titel, Text, Items, Eingabefelder und Knoepfe
// ("Dialoge", Paket show_dialog). mineflayer kennt die nicht - hier werden sie mitgelesen, fuer
// das Dashboard aufbereitet und die Knoepfe so ausgefuehrt, wie es das Spiel tun wuerde.
//
// Sicherheit: Das Dashboard schickt nur "Knopf Nr. X" und die Eingaben. Was ein Knopf tut,
// steht ausschliesslich im Dialog, den der Server geschickt hat. Eingaben werden gegen die
// Felder des Dialogs geprueft (Laenge, erlaubte Werte, Bereich). Links werden nie selbst
// geoeffnet, sondern nur ans Dashboard gemeldet.

const nbt = require('prismarine-nbt');
const ingame = require('./ingame');

const MAX_BODY = 24;
const MAX_INPUTS = 24;
const MAX_BUTTONS = 64;
const MAX_OPTIONS = 100;
const MAX_REGISTRY = 1000;
const MAX_TEXT_INPUT = 2000;     // Obergrenze, auch wenn der Server mehr erlaubt
const MAX_COMMAND = 255;         // + "/" = 256 Zeichen, mehr teilt mineflayer in mehrere Nachrichten
const KEY_RE = /^[A-Za-z0-9_]{1,64}$/;

const LINK_LABEL = {
  bug_report: 'Fehler melden', community_guidelines: 'Regeln', support: 'Support', status: 'Status',
  feedback: 'Feedback', community: 'Community', website: 'Webseite', forums: 'Forum',
  news: 'Neuigkeiten', announcements: 'Ankündigungen',
};

// ---------- NBT lesen ----------
const tagOf = (comp, name) => (comp && comp.type === 'compound' && comp.value ? comp.value[name] : undefined);
const NUM_TYPES = new Set(['byte', 'short', 'int', 'float', 'double']);
function str(tag, def) {
  return tag && tag.type === 'string' && typeof tag.value === 'string' ? tag.value : def;
}
function num(tag, def) {
  if (!tag) return def;
  if (NUM_TYPES.has(tag.type) && Number.isFinite(tag.value)) return tag.value;
  if (tag.type === 'long' && Array.isArray(tag.value)) return tag.value[0] * 4294967296 + (tag.value[1] >>> 0);
  return def;
}
function bool(tag, def) {
  if (!tag) return def;
  if (tag.type === 'byte' || tag.type === 'short' || tag.type === 'int') return tag.value !== 0;
  if (tag.type === 'string') return tag.value === 'true' ? true : tag.value === 'false' ? false : def;
  return def;
}
// Ein Feld darf ein einzelnes Element oder eine Liste davon sein
function many(tag) {
  if (!tag) return [];
  if (tag.type === 'list') {
    const inner = tag.value || {};
    return (inner.value || []).map((v) => ({ type: inner.type, value: v }));
  }
  return [tag];
}
const shortId = (id) => String(id || '').replace(/^minecraft:/, '');
const fullId = (id) => (String(id).includes(':') ? String(id) : `minecraft:${id}`);

// Text (String, Text-Komponente als NBT) -> { text, segs } wie im Chat
function line(tag, fmt, max = 300) {
  if (tag === undefined || tag === null) return null;
  let r = null;
  try { r = fmt ? fmt(tag) : null; } catch (e) { r = null; }
  if (!r || typeof r.text !== 'string') r = { text: tag.type === 'string' ? String(tag.value) : '' };
  r.text = r.text.replace(/§./g, '').slice(0, max);
  if (r.segs && r.text.length >= max) delete r.segs;
  return r;
}
const plain = (text) => ({ text: String(text) });
// Nur der reine Text einer Text-Komponente (fuers Log, ohne Uebersetzungen)
function plainText(tag, depth = 0) {
  if (!tag || depth > 8) return '';
  if (tag.type === 'string') return String(tag.value);
  if (tag.type === 'list') return many(tag).map((x) => plainText(x, depth + 1)).join('');
  if (tag.type !== 'compound') return '';
  const own = str(tagOf(tag, 'text'), null) ?? str(tagOf(tag, 'translate'), '');
  return (own + many(tagOf(tag, 'extra')).map((x) => plainText(x, depth + 1)).join('')).replace(/\u00a7./g, '').slice(0, 200);
}

// ---------- Mitlesen ----------
function trackDialogs(bot, opts = {}) {
  const c = bot && bot._client;
  if (!c || typeof c.on !== 'function') return null;
  const state = { registry: [], links: [], current: null, seq: 0 };
  bot.__afkDialogs = state;
  const log = typeof opts.onLog === 'function' ? opts.onLog : () => {};

  // Dialoge, die der Server beim Verbinden als "Registry" schickt (show_dialog verweist dann nur
  // auf die Nummer). Vanilla-Dialoge kommen dabei ohne Inhalt (den kennt nur das Spiel selbst).
  c.on('registry_data', (p) => {
    if (!p || shortId(p.id) !== 'dialog' || !Array.isArray(p.entries)) return;
    state.registry = p.entries.slice(0, MAX_REGISTRY).map((e) => ({ key: fullId(e.key), data: e.value && e.value.type === 'compound' ? e.value : null }));
  });
  c.on('server_links', (p) => {
    state.links = Array.isArray(p && p.links) ? p.links.slice(0, MAX_BUTTONS) : [];
  });
  c.on('show_dialog', (p) => {
    const h = (p && p.dialog) || {};
    let raw = null;
    let key = null;
    if (h.data) raw = h.data;
    else if (Number.isInteger(h.dialog)) {
      const e = state.registry[h.dialog];
      key = e ? e.key : `#${h.dialog}`;
      raw = e ? e.data : null;
    }
    open(state, raw, key);
    log(describe(state.current));
  });
  c.on('clear_dialog', () => {
    if (state.current) log('Dialog vom Server geschlossen');
    state.current = null;
  });
  return state;
}

function open(state, raw, key) {
  state.seq += 1;
  state.current = { seq: state.seq, raw: raw && raw.type === 'compound' ? raw : null, key: key || null, waiting: false, at: Date.now() };
}

function describe(cur) {
  if (!cur) return '';
  if (!cur.raw) return `Dialog vom Server: ${cur.key || '?'} (Inhalt nicht mitgeschickt - nicht anzeigbar)`;
  const t = plainText(tagOf(cur.raw, 'title'));
  const p = parse(null, cur.raw, null);
  const extra = p.unsupported.length ? `, nicht unterstuetzt: ${p.unsupported.join(', ')}` : '';
  return `Dialog vom Server: "${t.slice(0, 60)}" (${p.type}, ${p.buttons.length} Knoepfe, ${p.inputs.length} Eingaben${extra})`;
}

// ---------- Aufbau eines Dialogs (fuer Anzeige UND Ausfuehrung dieselbe Reihenfolge) ----------
function button(tag, def = {}) {
  if (!tag || tag.type !== 'compound') return null;
  return {
    label: tagOf(tag, 'label'),
    tooltip: tagOf(tag, 'tooltip') || null,
    width: num(tagOf(tag, 'width'), def.width || 150),
    action: tagOf(tag, 'action') && tagOf(tag, 'action').type === 'compound' ? tagOf(tag, 'action') : null,
  };
}

function resolveDialog(state, tag) {
  if (!tag) return null;
  if (tag.type === 'compound') return { raw: tag, key: null };
  const id = str(tag);
  if (!id || id.startsWith('#')) return null;
  const e = state && state.registry.find((x) => x.key === fullId(id));
  return { raw: e ? e.data : null, key: fullId(id) };
}

function parse(state, raw, fmt) {
  const unsupported = [];
  const type = shortId(str(tagOf(raw, 'type'), ''));
  const out = { type: type || '?', body: [], inputs: [], buttons: [], columns: 1, unsupported };

  for (const b of many(tagOf(raw, 'body')).slice(0, MAX_BODY)) {
    const bt = shortId(str(tagOf(b, 'type'), ''));
    if (bt === 'plain_message') {
      out.body.push({ kind: 'text', contents: tagOf(b, 'contents'), width: num(tagOf(b, 'width'), 200) });
    } else if (bt === 'item') {
      const it = tagOf(b, 'item');
      let desc = tagOf(b, 'description');
      if (desc && desc.type === 'compound' && tagOf(desc, 'contents')) desc = tagOf(desc, 'contents');
      out.body.push({ kind: 'item', item: it, description: desc || null });
    } else {
      out.body.push({ kind: 'unsupported', what: bt || '?' });
      unsupported.push(`Inhalt ${bt || '?'}`);
    }
  }

  for (const i of many(tagOf(raw, 'inputs')).slice(0, MAX_INPUTS)) {
    const it = shortId(str(tagOf(i, 'type'), ''));
    const key = str(tagOf(i, 'key'), '');
    const label = tagOf(i, 'label');
    if (!KEY_RE.test(key)) {
      out.inputs.push({ kind: 'unsupported', what: it || '?', label });
      unsupported.push(`Eingabe ohne gueltigen Namen (${it || '?'})`);
      continue;
    }
    if (it === 'text') {
      const ml = tagOf(i, 'multiline');
      out.inputs.push({
        kind: 'text', key, label,
        labelVisible: bool(tagOf(i, 'label_visible'), true),
        width: num(tagOf(i, 'width'), 200),
        initial: str(tagOf(i, 'initial'), ''),
        maxLength: Math.max(1, Math.min(MAX_TEXT_INPUT, Math.floor(num(tagOf(i, 'max_length'), 32)))),
        multiline: ml && ml.type === 'compound' ? { maxLines: num(tagOf(ml, 'max_lines'), null) } : null,
      });
    } else if (it === 'boolean') {
      out.inputs.push({
        kind: 'boolean', key, label,
        initial: bool(tagOf(i, 'initial'), false),
        onTrue: str(tagOf(i, 'on_true'), 'true'),
        onFalse: str(tagOf(i, 'on_false'), 'false'),
      });
    } else if (it === 'single_option') {
      const options = [];
      let initial = null;
      for (const o of many(tagOf(i, 'options')).slice(0, MAX_OPTIONS)) {
        const id = o.type === 'string' ? o.value : str(tagOf(o, 'id'), null);
        if (typeof id !== 'string' || options.some((x) => x.id === id)) continue;
        options.push({ id, display: o.type === 'compound' ? (tagOf(o, 'display') || null) : null });
        if (o.type === 'compound' && bool(tagOf(o, 'initial'), false) && initial === null) initial = id;
      }
      if (!options.length) {
        out.inputs.push({ kind: 'unsupported', what: 'single_option ohne Auswahl', label });
        unsupported.push('Auswahl ohne Eintraege');
        continue;
      }
      out.inputs.push({
        kind: 'option', key, label,
        labelVisible: bool(tagOf(i, 'label_visible'), true),
        width: num(tagOf(i, 'width'), 200),
        options, initial: initial === null ? options[0].id : initial,
      });
    } else if (it === 'number_range') {
      const start = num(tagOf(i, 'start'), 0);
      const end = num(tagOf(i, 'end'), 0);
      const step = num(tagOf(i, 'step'), null);
      const lo = Math.min(start, end);
      const hi = Math.max(start, end);
      let initial = num(tagOf(i, 'initial'), (start + end) / 2);
      initial = snapRange(initial, start, end, step);
      out.inputs.push({ kind: 'range', key, label, width: num(tagOf(i, 'width'), 200), start, end, lo, hi, step: step > 0 ? step : null, initial });
    } else {
      out.inputs.push({ kind: 'unsupported', what: it || '?', label });
      unsupported.push(`Eingabe ${it || '?'}`);
    }
  }

  const exit = button(tagOf(raw, 'exit_action'));
  if (type === 'notice') {
    out.buttons.push(button(tagOf(raw, 'action')) || { label: null, literal: 'OK', tooltip: null, width: 150, action: null });
  } else if (type === 'confirmation') {
    const yes = button(tagOf(raw, 'yes'));
    const no = button(tagOf(raw, 'no'));
    if (yes) out.buttons.push(yes);
    if (no) out.buttons.push(no);
    out.columns = 2;
  } else if (type === 'multi_action') {
    for (const b of many(tagOf(raw, 'actions')).slice(0, MAX_BUTTONS)) {
      const x = button(b);
      if (x) out.buttons.push(x);
    }
    out.columns = num(tagOf(raw, 'columns'), 2);
    if (exit) out.buttons.push({ ...exit, exit: true });
  } else if (type === 'server_links') {
    const w = num(tagOf(raw, 'button_width'), 150);
    for (const l of (state ? state.links : []).slice(0, MAX_BUTTONS)) {
      if (!l || typeof l.link !== 'string') continue;
      const label = l.hasKnownType ? null : l.unknownType;
      out.buttons.push({
        label, literal: l.hasKnownType ? (LINK_LABEL[l.knownType] || String(l.knownType)) : null,
        tooltip: null, width: w,
        action: nbt.comp({ type: nbt.string('minecraft:open_url'), url: nbt.string(l.link) }),
      });
    }
    out.columns = num(tagOf(raw, 'columns'), 2);
    if (exit) out.buttons.push({ ...exit, exit: true });
  } else if (type === 'dialog_list') {
    const w = num(tagOf(raw, 'button_width'), 150);
    const list = tagOf(raw, 'dialogs');
    if (list && list.type === 'string' && list.value.startsWith('#')) unsupported.push(`Dialog-Liste per Tag (${list.value})`);
    for (const d of many(list).slice(0, MAX_BUTTONS)) {
      const r = resolveDialog(state, d);
      if (!r) continue;
      const label = r.raw ? (tagOf(r.raw, 'external_title') || tagOf(r.raw, 'title')) : null;
      out.buttons.push({ label, literal: label ? null : shortId(r.key || '?'), tooltip: null, width: w, action: nbt.comp({ type: nbt.string('minecraft:show_dialog'), dialog: d }) });
    }
    out.columns = num(tagOf(raw, 'columns'), 2);
    if (exit) out.buttons.push({ ...exit, exit: true });
  } else {
    unsupported.push(`Dialog-Art ${type || '?'}`);
    if (exit) out.buttons.push({ ...exit, exit: true });
  }
  out.columns = Math.max(1, Math.min(4, Math.floor(out.columns) || 1));

  for (const b of out.buttons) {
    const a = b.action ? shortId(str(tagOf(b.action, 'type'), '')) : '';
    if (a && !ACTIONS.has(a)) unsupported.push(`Knopf-Aktion ${a}`);
  }
  return out;
}

function snapRange(v, start, end, step) {
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  let x = Math.max(lo, Math.min(hi, Number(v)));
  if (step > 0) {
    x = start + Math.round((x - start) / step) * step;
    x = Math.max(lo, Math.min(hi, x));
    x = Math.round(x * 1e6) / 1e6;
  }
  return x;
}

const ACTIONS = new Set(['run_command', 'dynamic/run_command', 'custom', 'dynamic/custom', 'show_dialog', 'copy_to_clipboard', 'suggest_command', 'open_url', 'change_page']);

// Was macht ein Knopf? (fuer Anzeige und Protokoll)
function actionInfo(action) {
  if (!action) return { what: 'none' };
  const t = shortId(str(tagOf(action, 'type'), ''));
  switch (t) {
    case 'run_command': return { what: 'command', detail: `/${str(tagOf(action, 'command'), '').replace(/^\//, '')}`.slice(0, 120) };
    case 'dynamic/run_command': return { what: 'command', detail: `/${str(tagOf(action, 'template'), '').replace(/^\//, '')}`.slice(0, 120) };
    case 'custom': case 'dynamic/custom': return { what: 'custom', detail: str(tagOf(action, 'id'), '').slice(0, 80) };
    case 'show_dialog': return { what: 'dialog' };
    case 'copy_to_clipboard': return { what: 'copy' };
    case 'suggest_command': return { what: 'suggest', detail: str(tagOf(action, 'command'), '').slice(0, 120) };
    case 'open_url': return { what: 'url', detail: str(tagOf(action, 'url'), '').slice(0, 200) };
    case 'change_page': return { what: 'none' };
    default: return { what: 'unsupported', detail: t };
  }
}

// ---------- Fuer das Dashboard ----------
function itemView(tag, bot, fmt) {
  const id = shortId(str(tagOf(tag, 'id'), ''));
  if (!id || !/^[a-z0-9_./-]{1,64}$/.test(id)) return null;
  const known = bot && bot.registry && bot.registry.itemsByName && bot.registry.itemsByName[id];
  const custom = line(tagOf(tagOf(tag, 'components'), 'minecraft:custom_name'), fmt, 64);
  const out = {
    slot: -1, name: id,
    label: ingame.germanName(id) || (known && known.displayName) || id,
    count: Math.max(1, Math.min(99, Math.floor(num(tagOf(tag, 'count'), 1)))),
    stackSize: (known && known.stackSize) || 64,
    enchants: [],
  };
  if (custom && custom.text) { out.custom = custom.text; if (custom.segs) out.customSegs = custom.segs; }
  return out;
}

function dialogSnapshot(bot, fmt) {
  const state = bot && bot.__afkDialogs;
  const cur = state && state.current;
  if (!cur) return null;
  if (!cur.raw) {
    return {
      seq: cur.seq, type: '?', title: plain('Dialog vom Server'), body: [], inputs: [], buttons: [], columns: 1,
      canEscape: true, waiting: false,
      unsupported: [`Der Server hat nur auf „${shortId(cur.key || '?')}“ verwiesen – den Inhalt kennt nur das Spiel selbst`],
    };
  }
  const p = parse(state, cur.raw, fmt);
  return {
    seq: cur.seq,
    type: p.type,
    title: line(tagOf(cur.raw, 'title'), fmt, 120) || plain(''),
    body: p.body.map((b) => {
      if (b.kind === 'text') return { kind: 'text', line: line(b.contents, fmt, 2000) || plain(''), width: b.width };
      if (b.kind === 'item') return { kind: 'item', item: itemView(b.item, bot, fmt), description: line(b.description, fmt, 500) };
      return b;
    }),
    inputs: p.inputs.map((i) => {
      const base = { kind: i.kind, key: i.key, label: line(i.label, fmt, 200) || plain('') };
      if (i.kind === 'text') return { ...base, labelVisible: i.labelVisible, width: i.width, initial: i.initial.slice(0, i.maxLength), maxLength: i.maxLength, multiline: !!i.multiline, maxLines: i.multiline ? i.multiline.maxLines : null };
      if (i.kind === 'boolean') return { ...base, initial: i.initial };
      if (i.kind === 'option') return { ...base, labelVisible: i.labelVisible, width: i.width, initial: i.initial, options: i.options.map((o) => ({ id: o.id, display: o.display ? (line(o.display, fmt, 120) || plain(o.id)) : plain(o.id) })) };
      if (i.kind === 'range') return { ...base, width: i.width, start: i.start, end: i.end, lo: i.lo, hi: i.hi, step: i.step, initial: i.initial };
      return { kind: 'unsupported', what: String(i.what).slice(0, 60), label: base.label };
    }),
    buttons: p.buttons.map((b, idx) => ({
      i: idx,
      label: b.label ? (line(b.label, fmt, 120) || plain('')) : plain(b.literal || ''),
      tooltip: b.tooltip ? line(b.tooltip, fmt, 300) : null,
      width: b.width,
      exit: !!b.exit,
      ...actionInfo(b.action),
    })),
    columns: p.columns,
    canEscape: bool(tagOf(cur.raw, 'can_close_with_escape'), true),
    afterAction: shortId(str(tagOf(cur.raw, 'after_action'), 'close')),
    waiting: !!cur.waiting,
    unsupported: p.unsupported.slice(0, 12),
  };
}

// ---------- Eingaben pruefen ----------
const BAD_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f§]/;
function readValues(inputs, given) {
  const src = given && typeof given === 'object' && !Array.isArray(given) ? given : {};
  const vals = Object.create(null); // Feldnamen kommen vom Server - keine geerbten Namen wie "constructor"
  for (const i of inputs) {
    if (i.kind === 'unsupported') continue;
    const has = Object.prototype.hasOwnProperty.call(src, i.key);
    const v = has ? src[i.key] : undefined;
    if (i.kind === 'text') {
      let s = has ? v : i.initial;
      if (typeof s !== 'string') throw new Error(`Eingabe „${i.key}“ muss Text sein`);
      s = s.replace(/\r\n?/g, '\n');
      if (!i.multiline && s.includes('\n')) throw new Error(`Eingabe „${i.key}“ darf nur eine Zeile haben`);
      if (BAD_CHARS.test(s)) throw new Error(`Eingabe „${i.key}“ enthält Zeichen, die im Spiel nicht erlaubt sind`);
      if (s.length > i.maxLength) throw new Error(`Eingabe „${i.key}“ ist zu lang (höchstens ${i.maxLength} Zeichen)`);
      if (i.multiline && i.multiline.maxLines && s.split('\n').length > i.multiline.maxLines) throw new Error(`Eingabe „${i.key}“ hat zu viele Zeilen`);
      vals[i.key] = { kind: 'text', value: s };
    } else if (i.kind === 'boolean') {
      const b = has ? v : i.initial;
      if (typeof b !== 'boolean') throw new Error(`Eingabe „${i.key}“ muss an oder aus sein`);
      vals[i.key] = { kind: 'boolean', value: b, onTrue: i.onTrue, onFalse: i.onFalse };
    } else if (i.kind === 'option') {
      const id = has ? v : i.initial;
      if (typeof id !== 'string' || !i.options.some((o) => o.id === id)) throw new Error(`Bei „${i.key}“ gibt es diese Auswahl nicht`);
      vals[i.key] = { kind: 'option', value: id };
    } else if (i.kind === 'range') {
      const n = has ? v : i.initial;
      if (typeof n !== 'number' || !Number.isFinite(n) || n < i.lo - 1e-9 || n > i.hi + 1e-9) throw new Error(`„${i.key}“ liegt außerhalb des Bereichs`);
      vals[i.key] = { kind: 'range', value: snapRange(n, i.start, i.end, i.step) };
    }
  }
  return vals;
}
function asTemplateText(v) {
  if (v.kind === 'boolean') return v.value ? v.onTrue : v.onFalse;
  if (v.kind === 'range') return Number.isInteger(v.value) ? String(v.value) : String(Math.round(v.value * 1e6) / 1e6);
  return String(v.value);
}
function asPayload(vals, additions) {
  const out = Object.create(null);
  if (additions && additions.type === 'compound') Object.assign(out, additions.value);
  for (const [k, v] of Object.entries(vals)) {
    if (v.kind === 'boolean') out[k] = nbt.byte(v.value ? 1 : 0);
    else if (v.kind === 'range') out[k] = nbt.float(v.value);
    else out[k] = nbt.string(v.value);
  }
  return nbt.comp(out);
}
function checkCommand(cmd) {
  const c = String(cmd || '').replace(/^\//, '');
  if (!c.trim()) throw new Error('Der Knopf hat keinen Befehl');
  if (BAD_CHARS.test(c) || c.includes('\n')) throw new Error('Der Befehl enthält Zeichen, die im Spiel nicht erlaubt sind');
  if (c.length > MAX_COMMAND) throw new Error('Der Befehl ist zu lang');
  return c;
}

// ---------- Knopf ausfuehren ----------
// sendCommand(cmd ohne "/") schickt einen Befehl ueber den Account. Ergebnis fuer das Dashboard:
// { ok, did, label, title, detail?, copy?, suggest?, url? }
// ---------- Antwort "custom_click_action" ----------
// So erwartet das Spiel das Paket: Identifier, dann die Laenge in Bytes (VarInt) und darin der
// Tag ohne Namen - ohne Nutzdaten ein einzelnes TAG_End (0x00). minecraft-data beschreibt es
// dagegen als "Ja/Nein-Byte + Tag" ohne Laenge. So geschickt, konnte der Server das Paket nicht
// lesen und warf den Account raus ("Failed to decode packet 'serverbound/minecraft:custom_click_action'").
const WRONG_CUSTOM_CLICK = JSON.stringify(['container', [{ name: 'id', type: 'string' }, { name: 'nbt', type: ['option', 'anonymousNbt'] }]]);
const MAX_CLICK_PAYLOAD = 65536; // laenger nimmt das Spiel nicht an

function varint(n) {
  const out = [];
  let v = n >>> 0;
  while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
  out.push(v);
  return Buffer.from(out);
}

function customClickDefinition(bot) {
  const p = bot && bot.registry && bot.registry.protocol;
  if (!p) return null;
  const play = p.play && p.play.toServer && p.play.toServer.types;
  const def = (play && (play.packet_custom_click_action || play.packet_common_custom_click_action)) ||
    (p.types && p.types.packet_common_custom_click_action);
  return def ? JSON.stringify(def) : null;
}

function writeCustomClick(bot, id, payload) {
  const c = bot._client;
  const def = customClickDefinition(bot);
  if (def && def !== WRONG_CUSTOM_CLICK) {
    // minecraft-data beschreibt das Paket inzwischen anders (vermutlich richtig) - dann normal senden
    c.write('custom_click_action', payload ? { id, nbt: payload } : { id });
    return;
  }
  const ser = c.serializer;
  if (!ser || typeof ser.createPacketBuffer !== 'function' || !ser.proto || typeof c.writeRaw !== 'function') {
    throw new Error('Diese Antwort kann der Account gerade nicht senden');
  }
  // Paket-Nummer und Identifier baut die Bibliothek; am Ende steht ihr "nein"-Byte (0x00) fuer
  // "keine Nutzdaten" - das wird durch Laenge + Tag ersetzt
  const head = ser.createPacketBuffer({ name: 'custom_click_action', params: { id } });
  if (!head.length || head[head.length - 1] !== 0) throw new Error('Diese Antwort kann der Account gerade nicht senden');
  const tag = payload ? ser.proto.createPacketBuffer('anonymousNbt', payload) : Buffer.from([0]);
  if (tag.length > MAX_CLICK_PAYLOAD) throw new Error('Die Eingaben sind zu lang für den Server');
  c.writeRaw(Buffer.concat([head.subarray(0, head.length - 1), varint(tag.length), tag]));
}

function dialogAction(bot, seq, index, values, { fmt, sendCommand } = {}) {
  const state = bot && bot.__afkDialogs;
  const cur = state && state.current;
  if (!cur) throw new Error('Es ist kein Dialog mehr offen');
  if (cur.seq !== seq) throw new Error('Der Dialog hat sich inzwischen geändert – bitte nochmal');
  if (!cur.raw) throw new Error('Dieser Dialog lässt sich hier nicht bedienen');
  const p = parse(state, cur.raw, fmt);
  const b = Number.isInteger(index) ? p.buttons[index] : null;
  if (!b) throw new Error('Diesen Knopf gibt es nicht');
  const label = b.label ? ((line(b.label, fmt, 60) || {}).text || '') : (b.literal || '');
  const title = (line(tagOf(cur.raw, 'title'), fmt, 60) || {}).text || '';
  const res = { ok: true, label, title, did: 'none' };
  const a = b.action;
  const t = a ? shortId(str(tagOf(a, 'type'), '')) : '';

  if (t === 'run_command' || t === 'dynamic/run_command') {
    let cmd;
    if (t === 'run_command') cmd = str(tagOf(a, 'command'), '');
    else {
      const vals = readValues(p.inputs, values);
      cmd = str(tagOf(a, 'template'), '').replace(/\$\(([A-Za-z0-9_]+)\)/g, (m, k) => {
        if (!vals[k]) throw new Error(`Die Vorlage des Knopfs braucht die Eingabe „${k}“, die es nicht gibt`);
        return asTemplateText(vals[k]);
      });
    }
    cmd = checkCommand(cmd);
    if (typeof sendCommand !== 'function') throw new Error('Befehle gehen gerade nicht');
    sendCommand(cmd);
    Object.assign(res, { did: 'command', detail: `/${cmd}` });
  } else if (t === 'custom' || t === 'dynamic/custom') {
    const id = str(tagOf(a, 'id'), '');
    if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$|^[a-z0-9_./-]+$/.test(id)) throw new Error('Der Knopf hat eine ungültige Aktion');
    let payload;
    if (t === 'custom') payload = tagOf(a, 'payload');
    else payload = asPayload(readValues(p.inputs, values), tagOf(a, 'additions'));
    const c = bot._client;
    if (!c || c.state !== 'play') throw new Error('Account ist gerade nicht im Spiel');
    writeCustomClick(bot, fullId(id), payload);
    Object.assign(res, { did: 'custom', detail: fullId(id) });
  } else if (t === 'show_dialog') {
    const r = resolveDialog(state, tagOf(a, 'dialog'));
    if (!r) throw new Error('Den Dialog, den der Knopf öffnen soll, gibt es hier nicht');
    open(state, r.raw, r.key);
    return Object.assign(res, { did: 'dialog' });
  } else if (t === 'copy_to_clipboard') {
    Object.assign(res, { did: 'copy', copy: str(tagOf(a, 'value'), '').slice(0, 2000) });
  } else if (t === 'suggest_command') {
    Object.assign(res, { did: 'suggest', suggest: str(tagOf(a, 'command'), '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 256) });
  } else if (t === 'open_url') {
    const url = str(tagOf(a, 'url'), '');
    if (!/^https?:\/\/[^\s]{1,2000}$/i.test(url)) throw new Error('Der Knopf hat einen ungültigen Link');
    Object.assign(res, { did: 'url', url });
  } else if (t && t !== 'change_page') {
    throw new Error(`Diese Knopf-Aktion (${t}) kann das Dashboard nicht`);
  }

  // Danach wie im Spiel: schliessen (Standard), offen lassen oder auf den Server warten
  const after = shortId(str(tagOf(cur.raw, 'after_action'), 'close'));
  if (state.current === cur) {
    if (after === 'none') { /* bleibt offen */ } else if (after === 'wait_for_response' && t) cur.waiting = true;
    else state.current = null;
  }
  return res;
}

// Nur im Dashboard ausblenden (der Server bekommt davon nichts mit, wie bei einem Bot ohne Bildschirm)
function dialogDismiss(bot, seq, fmt) {
  const state = bot && bot.__afkDialogs;
  const cur = state && state.current;
  if (!cur) return { ok: true, wasOpen: false };
  if (Number.isInteger(seq) && cur.seq !== seq) throw new Error('Der Dialog hat sich inzwischen geändert – bitte nochmal');
  state.current = null;
  return { ok: true, wasOpen: true, title: cur.raw ? ((line(tagOf(cur.raw, 'title'), fmt, 60) || {}).text || '') : '' };
}

module.exports = { trackDialogs, dialogSnapshot, dialogAction, dialogDismiss, _parse: parse, _writeCustomClick: writeCustomClick };
