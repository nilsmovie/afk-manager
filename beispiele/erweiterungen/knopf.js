// Beispiel: eigene Karte in der Verwaltung (sieht nur der Owner) mit Textfeld und Knopf.
// "Senden" schreibt den Text über alle Accounts, die gerade auf dem Standardserver online sind.
module.exports = (api) => {
  // 1. Adresse im Manager. WICHTIG: immer mit requireOwner oder requireAdmin schützen, sonst darf
  //    sie jeder angemeldete Benutzer aufrufen.
  api.app.post('/api/ext/knopf/senden', api.requireOwner, (req, res) => {
    const text = String((req.body && req.body.text) || '').trim().slice(0, 200)
    if (!text) return res.status(400).json({ error: 'Text fehlt' })
    const online = api.getAccounts().map((a) => a.username).filter((name) => api.isAccountOnline(name))
    const gesendet = online.filter((name) => api.sendChatMessage(name, text).ok)
    api.auditWeb(req, 'Text über alle Accounts', null, text) // Eintrag im Protokoll
    res.json({ anzahl: gesendet.length })
  })

  // 2. Karte auf der Verwaltungsseite. Dieser Teil läuft im Browser.
  api.addAdminScript(`
    const karte = document.createElement('div');
    karte.className = 'card';
    karte.id = 'extKnopf';
    karte.innerHTML = '<h2>Text über alle Accounts</h2><input type="text" maxlength="200" placeholder="Nachricht"> <button>Senden</button> <span></span>';
    document.getElementById('serverCard').after(karte);
    const meldung = karte.querySelector('span');
    karte.querySelector('button').addEventListener('click', async () => {
      const res = await fetch('/api/ext/knopf/senden', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: karte.querySelector('input').value }),
      });
      const r = await res.json();
      // Texte immer mit textContent einsetzen, nie mit innerHTML
      meldung.textContent = res.ok ? 'Gesendet über ' + r.anzahl + ' Account(s)' : r.error;
    });
  `)
}
module.exports.apiVersion = 1
