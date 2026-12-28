// Beispiel: Stoppt Accounts nachts und startet sie morgens wieder.
// Einstellungen in der .env (ohne NACHTPAUSE_ACCOUNTS passiert nichts):
//   NACHTPAUSE_ACCOUNTS=Name1,Name2
//   NACHTPAUSE_VON=02:00
//   NACHTPAUSE_BIS=07:00
module.exports = (api) => {
  const namen = (process.env.NACHTPAUSE_ACCOUNTS || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (!namen.length) return
  const von = process.env.NACHTPAUSE_VON || '02:00'
  const bis = process.env.NACHTPAUSE_BIS || '07:00'

  let letzteMinute = ''
  setInterval(() => {
    const jetzt = new Date().toTimeString().slice(0, 5) // "02:00"
    if (jetzt === letzteMinute) return
    letzteMinute = jetzt
    for (const name of namen) {
      let r = null
      if (jetzt === von) r = api.stopAccount(name)
      if (jetzt === bis) r = api.startAccount(name)
      if (r && !r.ok) console.log(`[Nachtpause] ${name}: ${r.error}`)
    }
  }, 15000)
}
module.exports.apiVersion = 2
