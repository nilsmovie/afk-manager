// Beispiel: Schreibt jemand "!hallo" in den Chat, antwortet der Account, der den Chat mitliest.
module.exports = (api) => {
  const PAUSE_MS = 10000 // höchstens alle 10 Sekunden antworten, sonst gilt der Account als Spammer
  let zuletzt = 0

  api.onChat(({ account, text, server }) => {
    if (!text.includes('!hallo')) return
    if (Date.now() - zuletzt < PAUSE_MS) return
    zuletzt = Date.now()
    // Die Antwort darf den Auslöser nicht selbst enthalten - der Account liest auch seinen eigenen Chat
    const r = api.sendChatMessage(account, 'Hallo zurück!', server)
    if (!r.ok) console.log(`[Antwort] nicht gesendet: ${r.error}`)
  }, { alleServer: true })
}
module.exports.apiVersion = 2
