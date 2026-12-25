// Microsoft-Login per Geraete-Code (prismarine-auth, Ablauf "live") robuster machen.
//
// Problem: Lehnt Microsoft die Anmeldung nach der Code-Eingabe ab (z.B. "The user could not be
// authenticated or user interaction is required"), fragt prismarine-auth trotzdem bis zum Ablauf
// des Codes (15 Minuten) alle 5 Sekunden weiter nach - jedes Mal mit der Antwort "device_code has
// already been used", die nur still ins Log geschrieben wird. Der Account stand so lange auf
// "Login nötig", obwohl die Eingabe auf der Microsoft-Seite "erfolgreich" aussah.
//
// Hier ersetzt: Endgueltige Antworten von Microsoft beenden das Warten sofort mit einem Fehler
// (code MSA_LOGIN_REJECTED), den der Manager verstaendlich anzeigt. Ausserdem hat jede Anfrage
// ein Zeitlimit, und "slow_down" wird beachtet. Sonst verhaelt es sich wie das Original.
'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const REQUEST_TIMEOUT_MS = 20000
const REJECTED = 'MSA_LOGIN_REJECTED'

function patch (file) {
  const LiveTokenManager = require(file)
  if (!LiveTokenManager || !LiveTokenManager.prototype || LiveTokenManager.prototype.__afkPatched) return false
  const { Endpoints } = require(path.join(path.dirname(file), '..', 'common', 'Constants'))
  if (!Endpoints || !Endpoints.live || !Endpoints.live.deviceCodeRequest || !Endpoints.live.tokenRequest) return false

  LiveTokenManager.prototype.authDeviceCode = async function authDeviceCode (deviceCodeCallback) {
    const acquireTime = Date.now()
    const cookies = []
    const resp = await fetch(Endpoints.live.deviceCodeRequest, {
      method: 'post',
      body: new URLSearchParams({ scope: this.scopes, client_id: this.clientId, response_type: 'device_code' }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    }).then(async (r) => {
      if (r.status !== 200) {
        const text = await r.text().catch(() => '')
        throw new Error(`Microsoft hat keinen Login-Code ausgegeben (HTTP ${r.status}) ${text.slice(0, 200)}`.trim())
      }
      const cookie = r.headers.get('set-cookie')
      if (cookie) cookies.push(cookie.split(';')[0])
      return r.json()
    })
    resp.message = `To sign in, use a web browser to open the page ${resp.verification_uri} and use the code ${resp.user_code} or visit http://microsoft.com/link?otc=${resp.user_code}`
    deviceCodeCallback(resp)

    const expireTime = acquireTime + (Number(resp.expires_in) || 900) * 1000 - 100
    let interval = Math.max(1, Number(resp.interval) || 5)
    let netWarned = false
    this.polling = true
    try {
      while (this.polling && expireTime > Date.now()) {
        await new Promise((resolve) => setTimeout(resolve, interval * 1000))
        if (!this.polling) break
        let body
        try {
          const r = await fetch(Endpoints.live.tokenRequest + '?client_id=' + this.clientId, {
            method: 'post',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookies.join('; ') },
            body: new URLSearchParams({
              client_id: this.clientId,
              device_code: resp.device_code,
              grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
            }).toString(),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
          })
          body = await r.json()
        } catch (e) {
          // Netzwerkproblem: weiter nachfragen (wie das Original), aber nur einmal ins Log
          if (!netWarned) console.warn(`[Microsoft-Login] Nachfragen bei Microsoft fehlgeschlagen (${e.message}) - versuche es weiter`)
          netWarned = true
          continue
        }
        if (body && body.error) {
          if (body.error === 'authorization_pending') continue
          if (body.error === 'slow_down') { interval += 5; continue }
          const desc = String(body.error_description || '').split(/\r?\n/)[0].slice(0, 300)
          const err = new Error(`Microsoft hat die Anmeldung abgelehnt (${body.error}): ${desc}`)
          err.code = REJECTED
          throw err
        }
        if (!body || !body.access_token) continue
        try {
          await this.updateCache(body)
        } catch (e) {
          console.warn(`[Microsoft-Login] Anmeldung konnte nicht gespeichert werden: ${e.message}`)
        }
        return { accessToken: body.access_token }
      }
    } finally {
      this.polling = false
    }
    throw Error('Authentication failed, timed out')
  }
  LiveTokenManager.prototype.__afkPatched = true
  return true
}

// Alle prismarine-auth-Kopien (die eigene und ggf. die von minecraft-protocol / bedrock-protocol)
function install () {
  const roots = [__dirname]
  for (const lib of ['minecraft-protocol', 'bedrock-protocol']) {
    try { roots.push(path.dirname(require.resolve(lib))) } catch (e) { /* nicht installiert */ }
  }
  const files = new Set()
  for (const root of roots) {
    try { files.add(require.resolve('prismarine-auth/src/TokenManagers/LiveTokenManager', { paths: [root] })) } catch (e) { /* fehlt */ }
  }
  let n = 0
  for (const f of files) {
    try { if (patch(f)) n++ } catch (e) { console.warn(`[Microsoft-Login] Anpassung fuer ${f} nicht moeglich: ${e.message}`) }
  }
  return n
}

// ---------- Gespeicherten Login frisch halten (pausierte Accounts) ----------
// Ein gespeicherter Login, der lange nicht benutzt wird, verfaellt bei Microsoft. Deshalb kann der
// Manager ihn erneuern, ohne den Account zu starten: dieselbe Anfrage, die prismarine-auth beim
// Verbinden stellt (LiveTokenManager.refreshTokens), aber mit Zeitlimit und klarem Ergebnis.
// Die Datei benennt prismarine-auth nach den ersten 6 Zeichen des SHA1-Hashes vom Cache-Schluessel.
const SCOPE = 'service::user.auth.xboxlive.com::MBI_SSL'

function loginFile (folder, cacheId) {
  const hash = crypto.createHash('sha1').update(cacheId ?? '', 'binary').digest('hex').substring(0, 6)
  return path.join(folder, `${hash}_live-cache.json`)
}

function readLogin (file) {
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'))
    return cached && cached.token && typeof cached.token.refresh_token === 'string' && cached.token.refresh_token ? cached : null
  } catch (e) {
    return null
  }
}

// Wann wurde der gespeicherte Login zuletzt erneuert? null = es gibt keinen
function storedLoginAt ({ folder, cacheId }) {
  const file = loginFile(folder, cacheId)
  const cached = readLogin(file)
  if (!cached) return null
  if (Number.isFinite(cached.token.obtainedOn)) return cached.token.obtainedOn
  try { return Math.round(fs.statSync(file).mtimeMs) } catch (e) { return null }
}

// -> { ok: true } | { ok: false, expired, error }
//    expired: Microsoft nimmt den gespeicherten Login nicht mehr an, nur ein neuer Code hilft.
//    Sonst (Netzwerk, Stoerung bei Microsoft): spaeter nochmal versuchen.
async function refreshStored ({ folder, cacheId, clientId }) {
  const file = loginFile(folder, cacheId)
  const cached = readLogin(file)
  if (!cached) return { ok: false, expired: true, error: 'kein gespeicherter Login' }
  const { Endpoints } = require('prismarine-auth/src/common/Constants')
  const used = cached.token.refresh_token
  let status = 0
  let body = null
  try {
    const r = await fetch(Endpoints.live.tokenRequest, {
      method: 'post',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ scope: SCOPE, client_id: clientId, grant_type: 'refresh_token', refresh_token: used }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    status = r.status
    body = await r.json()
  } catch (e) {
    return { ok: false, expired: false, error: status ? `HTTP ${status}` : String(e.message).slice(0, 120) }
  }
  if (!body || !body.access_token) {
    const code = body && typeof body.error === 'string' ? body.error.replace(/[^\w-]/g, '').slice(0, 60) : ''
    return { ok: false, expired: code === 'invalid_grant' || code === 'interaction_required', error: code || `HTTP ${status}` }
  }
  // Inzwischen geloescht oder vom laufenden Account selbst erneuert? Dann nichts anfassen
  const now = readLogin(file)
  if (!now || now.token.refresh_token !== used) return { ok: true }
  const tmp = `${file}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ ...now, token: { refresh_token: used, ...body, obtainedOn: Date.now() } }), { mode: fs.statSync(file).mode })
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch (_) { /* gab es nicht */ }
    return { ok: false, expired: false, error: `Speichern fehlgeschlagen (${e.code || e.message})` }
  }
  return { ok: true }
}

module.exports = { install, REJECTED, storedLoginAt, refreshStored }
