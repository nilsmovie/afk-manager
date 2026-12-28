# Eigene Erweiterungen

Du kannst den AFK-Manager um eigene Funktionen ergänzen, ohne seine Dateien zu ändern. So
funktionieren Updates mit `git pull` weiter.

## In 3 Schritten

1. Lege im Ordner des Managers den Ordner `erweiterungen` an und kopiere ein Beispiel hinein:
   ```
   mkdir -p erweiterungen
   cp beispiele/erweiterungen/antwort.js erweiterungen/
   ```
2. Starte den Manager neu, z.B. `pm2 restart afk-manager` (oder wie dein Prozess heißt).
3. Im Log steht `Erweiterung geladen: antwort.js`. Schreibt jetzt jemand `!hallo` in den Chat,
   antwortet dein Account.

Änderungen an einer Erweiterung gelten erst nach einem Neustart.

## Beispiele zum Kopieren

| Datei | Was sie zeigt |
|---|---|
| [`antwort.js`](beispiele/erweiterungen/antwort.js) | Chat mitlesen und antworten |
| [`nachtpause.js`](beispiele/erweiterungen/nachtpause.js) | Accounts zu festen Zeiten stoppen und starten, Einstellungen aus der `.env` |
| [`knopf.js`](beispiele/erweiterungen/knopf.js) | eigene Karte in der Verwaltung mit Knopf |

## Aufbau

Jede Datei exportiert eine Funktion. Sie wird beim Start einmal aufgerufen und bekommt `api`:

```js
module.exports = (api) => {
  // hier deine Funktionen anmelden
}
module.exports.apiVersion = 2 // gebaut für diese Version der Schnittstelle
```

Beim Aufruf ist noch kein Account online. Accounts und Discord deshalb erst später benutzen, also
in `onChat`, in einem Timer oder wenn jemand einen Knopf drückt.

## Funktionen

`server` ist überall freiwillig: die Kennung eines weiteren Servers (siehe `getServers`), ohne
Angabe ist der Standardserver gemeint.

### Minecraft

| Funktion | Was sie macht |
|---|---|
| `onChat(fn)` | ruft `fn({ account, text, ts, server })` für jede Chat-Zeile vom Standardserver auf |
| `onChat(fn, { alleServer: true })` | dasselbe für alle Server *(ab 2)* |
| `sendChatMessage(name, text, server)` | schreibt Text oder einen `/Befehl`. Liefert `{ ok: true }` oder `{ ok: false, error }` |
| `startAccount(name, server)` | startet einen Account. Liefert `{ ok }` bzw. `{ ok: false, error }` *(ab 2)* |
| `stopAccount(name, server)` | stoppt ihn; er bleibt aus, bis ihn jemand startet *(ab 2)* |
| `isAccountOnline(name, server)` | `true` oder `false` |
| `getAccounts()` | Liste der Accounts, der Name steht in `username`. Nur lesen, nicht ändern |
| `getServers()` | `[{ id, name, isDefault }]` |
| `logChat(name, text)` | schreibt eine Zeile in den Chat im Dashboard (nicht ins Spiel) |

`onChat` liefert pro Server den Chat **eines** Accounts (der Chat-Quelle). Jede Zeile kommt also nur
einmal, auch wenn viele Accounts online sind. `account` ist dieser Account.

### Dashboard

| Funktion | Was sie macht |
|---|---|
| `app` | die [Express](https://expressjs.com/)-App, für eigene Adressen (`app.get`, `app.post`) |
| `requireOwner`, `requireAdmin` | nur Owner bzw. Owner und Admins dürfen eine Adresse aufrufen |
| `addAdminScript(code)` | JavaScript für die Verwaltungsseite, läuft nur beim Owner |
| `auditWeb(req, aktion, ziel, detail)` | Eintrag im Protokoll für etwas, das jemand im Dashboard gemacht hat |

Schütze **jede** eigene Adresse mit `requireOwner` oder `requireAdmin`. Ohne das darf sie jeder
angemeldete Benutzer aufrufen.

### Discord

Ohne eingerichteten Bot ist `discordClient` `null` und `hasAllowedRole`, `denyWithoutRole`,
`logInteractionProblem` und `auditDiscord` fehlen. Prüfe also zuerst `if (!api.discordClient) return`.

| Funktion | Was sie macht |
|---|---|
| `discordClient` | der Bot ([discord.js](https://discord.js.org/)) |
| `botChannelId` | ID des Bot-Kanals |
| `addCommandChannel(id)` | erlaubt die `!`-Befehle in einem weiteren Kanal |
| `hasAllowedRole(member)` | hat das Mitglied eine Rolle aus `DISCORD_ALLOWED_ROLE_IDS`? |
| `denyWithoutRole(interaction)` | lehnt einen Klick ohne Rolle ab und liefert dann `true` |
| `logInteractionProblem(wo, fehler)` | schreibt verständlich ins Log, warum ein Klick nicht ging |
| `auditDiscord(user, channel, aktion, ziel, detail)` | Eintrag im Protokoll |
| `colors` | Farben für Embeds: `info`, `ok`, `warn`, `danger` |

### Sonstiges

| | |
|---|---|
| `apiVersion` | Version der Schnittstelle, gerade `2` *(ab 2)* |
| `name` | Dateiname deiner Erweiterung ohne `.js` *(ab 2)* |

## Damit Updates keine Probleme machen

- **Ändere nie die Dateien des Managers.** Sonst bricht `git pull` ab. Alles Eigene gehört in
  `erweiterungen/`; den Ordner fasst Git nicht an.
- **Beispiele erst kopieren, dann ändern.** Der Ordner `beispiele/` gehört zum Manager.
- **Benutze nur, was hier steht.** Diese Funktionen bleiben bei Updates erhalten und werden bei jeder
  Version getestet. Lädst du dagegen Dateien des Managers selbst (`require('../server.js')`) oder
  verlässt dich auf andere Felder, kann das jederzeit kaputtgehen.
- **Trage `apiVersion` ein.** Ist der Manager zu alt für deine Erweiterung, sagt er das im Log,
  statt später mit einem unklaren Fehler zu scheitern.
- **Nimm eindeutige Namen.** Eigene Adressen am besten `/api/ext/<name>/...`, Kennungen von
  Discord-Knöpfen mit deinem Namen davor.
- **Einstellungen** gehören in die `.env` (`process.env.MEIN_WERT`) oder in eine eigene
  `.json`-Datei in `erweiterungen/`.
- **Eigene npm-Pakete** nicht im Ordner des Managers installieren, das ändert dessen
  `package.json`. Stattdessen:
  ```
  cd erweiterungen
  npm init -y
  npm install paketname
  ```

Muss sich an der Schnittstelle doch einmal etwas ändern, steht es im [CHANGELOG](CHANGELOG.md).

## Gut zu wissen

- Geladen wird jede Datei, die auf `.js` endet und direkt in `erweiterungen/` liegt, **auch
  Sicherungskopien**. Zum Ausschalten einen Unterstrich davor setzen: `_antwort.js`.
- Hat eine Erweiterung beim Laden einen Fehler, startet der Manager trotzdem. Der Grund steht im Log.
- Sichere den Ordner selbst, er liegt nicht auf GitHub.
- **Sicherheit:** Eine Erweiterung darf alles, was der Manager darf, auch Discord-Token und
  Microsoft-Logins lesen. Benutze nur Dateien, denen du vertraust, und lies sie vorher durch.
- Beachte die Regeln deines Servers, vor allem bei automatischen Nachrichten.
