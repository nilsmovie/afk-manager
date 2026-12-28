# Änderungen

## Erweiterungen: Anleitung, Beispiele und mehr Funktionen (Dezember 2026)

- Neu `ERWEITERUNGEN.md` (alle Funktionen, Regeln für problemlose Updates) und fertige Beispiele in
  `beispiele/erweiterungen/`.
- Schnittstelle Version 2: `startAccount`, `stopAccount`, `onChat(fn, { alleServer: true })`, `apiVersion`, `name`.
  Bestehende Erweiterungen laufen unverändert weiter.
- Braucht eine Erweiterung eine neuere Schnittstelle (`module.exports.apiVersion`), steht das im Log. Dateien mit
  `_` am Anfang werden nicht geladen. Fehler in async-Funktionen werden abgefangen. Exportiert eine Datei keine
  Funktion, steht das jetzt als Fehler im Log (vorher "geladen", obwohl nichts passierte).
- Szenario 11 prüft die ganze Schnittstelle und die Beispiele.

## Discord: Accounts per Auswahlfeld starten und stoppen (Dezember 2026)

- Unter der Account-Übersicht (und der Antwort auf `!list`, wenn die Übersicht aus ist) steht ein Auswahlfeld mit
  allen Accounts und ihren weiteren Servern. Auswählen stoppt, wer an ist (`isConnActive`: online oder verbindet
  von selbst weiter), und startet, wer aus ist. Bis 125 Verbindungen (5 Felder mit je 25 Einträgen).
- Die Aktion steht im Wert des Eintrags (`stop:Name`): Hat sich der Status inzwischen geändert, kommt ein Hinweis
  statt des Gegenteils. Nach jeder Auswahl wird die Übersicht sofort bearbeitet (`refresh` in `discord-status.js`)
  und bekommt eine neue Kennung, damit derselbe Eintrag noch einmal gewählt werden kann.
- Rechte wie bei `!start`/`!stop`: erlaubte Rollen alles, verknüpfte Mitglieder nur ihre eigenen Accounts.
  Einträge im Protokoll: "Gestartet (Auswahl)", "Gestoppt (Auswahl)", abgelehnte Klicks.
- Beim Beenden des Managers verschwindet das Feld aus der Nachricht.
- Neues Szenario 67.

## Bedrock-Accounts fallen, schleichen und klicken (Dezember 2026)

- Ursache fürs "in der Luft stehen": Fallen berechnet in Minecraft der Client. bedrock-protocol tut das nicht,
  der Manager schickte nie `player_auth_input`. Geyser wertet Bewegung nur mit diesem Paket aus und wartet damit
  auch auf die Bestätigung jedes Teleports – der Account stand für den Server für immer an der Teleport-Stelle.
- Neu `bedrock-bewegung.js` (läuft im Thread des Accounts): liest Chunks, Blockänderungen, Entities, Teleports,
  Rückstoß, Effekte und Flugmodus direkt aus den Paketbytes (vor dem Paketfilter), rechnet mit
  prismarine-physics (wie mineflayer bei Java) und schickt `player_auth_input` – 20x pro Sekunde bei Bewegung,
  1x pro Sekunde im Stehen. Ohne geladenen Chunk, im Flugmodus oder in der Pause wird keine Position gemeldet
  (sonst Kick wegen "Fliegen").
- Neu `bedrock-bloecke.js`: Blocknummern und Formen aus minecraft-data als kleine Tabellen, einmal gelesen und von
  allen Threads geteilt. Eigene Blöcke des Servers (`start_game.block_properties`) verschieben die Nummern und
  werden wie bei Geyser einsortiert (FNV-1-Hash des Namens).
- Sicherungen: Der Aufbau aller benutzten Pakete wird mit den Protokolldaten der Version verglichen, bei
  Abweichung bleibt alles wie früher (eine Zeile im Log). Nach 4x Zurücksetzen in 10 s Pause (1, 5, 15 min).
- Bewegung im Dashboard für Bedrock: Schleichen, Linksklick, Rechtsklick (einsteigen, sonst Item benutzen, auch
  gedrückt halten). Kein Laufen. Routen wie bei Java (`/api/control/:name/move|rightclick|rightclick-release|leftclick`),
  gleiche Rechte, Einträge im Protokoll. Fehler stehen jetzt unter den Knöpfen.
- "Schleichen" zeigt für beide Arten den echten Stand des gewählten Accounts (vorher blieb der Knopf beim Wechsel an).
- Gestorbene Bedrock-Accounts drücken selbst auf "Wiederbeleben" (wie Java-Accounts).
- Aus: `MC_BEDROCK_PHYSICS=0`.
- Neues Szenario 66 mit einem kleinen Nachbau von Geyser (`test/lib/geyser-nachbau.js`).

## Accounts pausieren (Dezember 2026)

- ✕ am Account fragt jetzt "Abbrechen / Pausieren / Entfernen". Pausieren nimmt den Account aus der Liste
  wie Entfernen, der gespeicherte Microsoft-Login bleibt. Zurückholen und endgültig löschen in der
  Verwaltung, Karte "Pausierte Accounts" (Owner/Admin).
- Neue Datei `pausierte-accounts.json` (+ `.backup.json`, beide in `.gitignore`): Einstellungen, Verbindungen
  zu weiteren Servern, berechtigte Benutzer und Nachbarn in der Liste. Nach dem Zurückholen bleibt der
  Account gestoppt.
- Routen: `POST /api/accounts/:name/pause`, `GET /api/paused-accounts`,
  `POST /api/paused-accounts/:name/restore`, `DELETE /api/paused-accounts/:name`.
- Gespeicherte Logins pausierter Accounts werden alle `MC_PAUSED_LOGIN_REFRESH_DAYS` (Standard 30) Tage bei
  Microsoft erneuert, ohne Verbindung zum Server (`microsoftLogin.refreshStored`). Netzwerkfehler: später
  nochmal; lehnt Microsoft ab, steht "Login abgelaufen" in der Verwaltung und im Protokoll.
- Hinzufügen (Dashboard, `!add`) und automatisches Umbenennen kennen die Namen pausierter Accounts.
- Neue Accounts bekommen einen eigenen Login-Schlüssel, wenn ein anderer (umbenannter oder pausierter)
  Account den Namen noch als Schlüssel benutzt – vorher teilten sich beide einen Login.
- Der letzte Account in der Liste lässt sich jetzt dauerhaft entfernen (kam nach einem Neustart zurück).
- Neues Szenario 65 (58 ok).

## Chat: Emojis richtig lesen, Klick legt Befehl in die Eingabe (Dezember 2026)

- Java schreibt Texte in NBT-Daten in "modified UTF-8": Emojis (z.B. das Schwert U+1F5E1) stehen dort als
  zwei Hälften mit je 3 Bytes. prismarine-nbt liest normales UTF-8, daraus wurden 6 kaputte Zeichen.
  Neu `java-text.js`: ersetzt beim Start den Text-Typ `shortString` von prismarine-nbt für Java-Verbindungen
  (Bedrock bleibt unverändert) – gilt für Chat, Popups, Item-Namen, Dialoge usw.
- Auch beim Schreiben: Ein Emoji in einem Dialog-Eingabefeld ging als 4 Bytes raus, die ein Java-Server
  nicht lesen kann.
- Symbole im Popup erscheinen in der Schriftfarbe wie im Spiel statt als buntes Emoji (`font-variant-emoji`).
- Klick im Chat: `suggest_command` (`clickEvent` bis 1.21.4, `click_event` ab 1.21.5) legt den Text in die
  Eingabe, abgeschickt wird nichts von selbst. Am Handy bei Stellen mit Popup erst beim zweiten Antippen.
  Steuerzeichen und § werden entfernt, höchstens 256 Zeichen. `run_command` und Links bleiben ohne Funktion.
- §-Hex-Farben im Text verlieren das Popup nicht mehr.
- Szenario 56 (Schwert als echtes Paket, Klicks am Computer und Handy) und 50 (Emoji im Formular) erweitert.

## Dialoge: Antwort-Knöpfe kicken nicht mehr (Dezember 2026)

- Knöpfe mit Antwort an den Server (`custom` / `dynamic/custom`) schickten `custom_click_action` so, wie
  minecraft-data es beschreibt: Ja/Nein-Byte + Tag. Das Spiel erwartet aber Identifier, die Länge in Bytes
  (VarInt) und den Tag (ohne Nutzdaten ein einzelnes TAG_End). Der Server konnte das Paket nicht lesen und
  kickte den Account ("Failed to decode packet 'serverbound/minecraft:custom_click_action'") – auf jedem Server.
- `dialoge.js` baut das Paket jetzt selbst (Paket-Nummer und Identifier von der Bibliothek, dann Länge + Tag)
  und schickt es mit `writeRaw`. Beschreibt minecraft-data das Paket irgendwann anders, wird wieder normal gesendet.
- Test-Client liest das Paket wie ein echter Server; Szenario 50 prüft beide Fälle (mit/ohne Nutzdaten).

## Bewegung: Aussteigen richtig erkennen, kein Absteigen-Knopf mehr (Dezember 2026)

- mineflayer vergaß das Aussteigen: Neuere Server melden es mit `set_passengers` für das Fahrzeug ohne
  den Bot (mineflayer erwartet "Fahrzeug -1"), und auf das Verschwinden des Fahrzeugs lauscht mineflayer
  am falschen Objekt. Danach stand im Dashboard weiter "Im Boot", und W/A/S/D gingen an das (nicht mehr
  vorhandene) Boot statt an die Beine. `ingame.trackVehicle` löscht `bot.vehicle` in diesen Fällen sowie
  bei Respawn/Login und meldet `dismount`; der Boots-Fahrer vergisst dann seine gedrückten Tasten.
- Knopf "Absteigen" und `POST /api/control/:name/dismount` entfernt: mineflayer schickt seit 1.21.2 dafür
  "Springen", das Spiel steigt aber mit Schleichen aus – und Schleichen geht schon im Widget.
- Szenario 27 prüft Aussteigen per `set_passengers`, verschwundenes Fahrzeug und Respawn.

## Name automatisch übernehmen statt Umbenennen-Knopf (Dezember 2026)

- Beim Login merkt sich der Manager den Namen, den Microsoft meldet (Java: Minecraft-Profil aus
  `session.selectedProfile.name`, frisch von Mojang; Bedrock: Xbox-Gamertag aus `session`). Weicht er
  vom Namen in der Liste ab, wird der Account 12 s nach dem Login (wenn die Warteschlange weiter ist)
  kurz getrennt, mit `renameAccount` umbenannt (alle Verbindungen, Rechte, Statistik, Chat-Verlauf) und
  über die Warteschlange neu gestartet – außer selbst gestoppten Verbindungen. Discord: "Alt heißt jetzt
  Neu", Protokoll: "Account automatisch umbenannt" (Quelle System).
- Java: Name genau übernehmen (auch Groß-/Kleinschreibung). Bedrock: `.` + Gamertag mit `_` statt
  Leerzeichen (wie Floodgate); Unterschiede nur bei Groß-/Kleinschreibung oder Leerzeichen/_ zählen nicht.
- Gibt es den neuen Namen schon als anderen Account (oder ist er ungültig): nicht umbenennen, einmal
  warnen (Log, Discord, Protokoll).
- Bedrock: neuer fester Schlüssel `bedrockCacheId` für den Login-Speicher (bisher der aktuelle Name –
  nach einem Umbenennen war der Login weg). Bestehende Accounts bekommen ihren bisherigen Gamertag.
- Entfernt: ✏️-Knopf, `POST /api/accounts/:name/rename`; `!rename` antwortet nur noch mit einem Hinweis.
- Testhilfe: `angemeldet(name)` für Java und Bedrock. Szenarien 13 (32 ok), 16 und 08 umgestellt.

## Strikte Warteschlange, Kick-Meldung nur einmal pro Ausfall (Dezember 2026)

- Ein gescheiterter Account behält seinen Platz in der Warteschlange, während er seine 60 s wartet –
  vorher durfte in der Zeit schon der nächste anklopfen, nach einem Server-Neustart verbanden sich so
  mehrere kurz hintereinander ("Connection throttled! Please wait before reconnecting.").
  Nach der Wartezeit entscheidet wieder die Reihenfolge der Liste.
- Ein Login zählt erst als geklappt, wenn er 10 s hält (`holdUntilSettled`, Java und Bedrock). Fliegt
  der Account vorher raus (z.B. "Wartungsarbeiten"), ist das ein Fehlschlag statt "war online".
- Mindestabstand zwischen zwei Verbindungsversuchen: `MC_CONNECT_MIN_GAP_S` (Standard 5).
- Nach `MC_QUEUE_HOLD_MAX_FAILS` (Standard 10) Fehlschlägen hintereinander lässt ein Account den anderen
  wartenden den Vortritt ("Warteschlange... (lässt den anderen den Vortritt)"); Start drücken setzt das zurück.
  Drückt jemand Start, während der Account seine 60 s wartet, versucht er es gleich. Selbst gestartete
  Accounts dürfen auch die Wartezeit eines anderen nutzen (`manualWaiting`, `slotWaitingFor`).
- Kick-Meldungen: Nach einer Meldung (einzeln oder in der Sammelmeldung) kommt für denselben Account
  erst wieder eine, wenn er `MC_KICK_REARM_S` (Standard 120 s) am Stück online war – vorher reichte der
  Login, und es gab für denselben Ausfall eine zweite Meldung. Die alte 5-Minuten-Sperre fällt weg;
  Start drücken hebt die Sperre auf. Übersprungene Meldungen stehen in der Konsole.
- Szenario 02 wartet vor dem Massen-Kick, bis die Warteschlange fertig ist; Szenarien 33, 41, 47 und 53 an die strikte Reihenfolge angepasst; neues Szenario 64 (27 ok).

## Reihenfolge der Accounts ändern (Dezember 2026)

- Dashboard (Owner/Admin): "↕ Reihenfolge" in der Account-Karte schaltet in einen Sortiermodus mit
  Platz-Nummer, "▲ Hoch" und "▼ Runter"; jeder Druck wird sofort gespeichert, "✓ Fertig" beendet ihn.
- `POST /api/accounts/order` mit der ganzen neuen Liste (muss genau die vorhandenen Accounts enthalten,
  sonst 409 "bitte neu laden"); `accounts` wird an Ort und Stelle umsortiert und gespeichert, Protokoll
  "Account-Reihenfolge geändert".
- Gilt für Liste, Discord-Übersicht und Reconnect-Warteschlange (die nimmt immer den obersten
  wartenden aus `allConnKeys()`), auch sofort für schon wartende Accounts.
- Neues Szenario 63 (33 ok).

## Benutzer mit Discord verknüpfen (Dezember 2026)

- Bei Benutzern mit Rolle User lassen sich in der Verwaltung optional Discord-Nutzer-IDs und/oder
  Discord-Rollen-IDs eintragen (`discordUserIds`, `discordRoleIds` in `users.json`, je höchstens 10,
  17–20 Ziffern). Wer im Discord diese ID bzw. Rolle hat, darf im Bot-Kanal genau die Accounts dieses
  Benutzers bedienen, auch ohne Rolle aus `DISCORD_ALLOWED_ROLE_IDS`: `!start`/`!stop` (auch `all` = alle
  eigenen, `Name@server`, `Name@alle`), `!mc`, `!list` und den Start-Knopf bei "anderswo eingeloggt".
- `!add`, `!rename`, `!primary` und die Erweiterungen bleiben bei `DISCORD_ALLOWED_ROLE_IDS`
  (`hasAllowedRole` unverändert). Hinweise nennen verknüpften Mitgliedern nur ihre eigenen Accounts.
- Protokoll: Discord-Aktionen über eine Verknüpfung mit "als Dashboard-Nutzer „Name“", Abgelehntes
  ("nur eigene Accounts", "nicht der eigene Account"), Änderungen der Verknüpfung beim Benutzer.
  Wird ein Benutzer Admin, fällt die Verknüpfung weg.
- Testhilfe: `t.discord.befehl`/`knopf` nehmen jetzt auch eine Discord-ID und eine Liste von Rollen-IDs.
- Neues Szenario 62 (52 ok).

## Fix: Gebaute Item-Bilder (Köpfe, Truhen, Betten …) fehlten zeitweise (Dezember 2026)

- `ingame.iconState` prüft `icons.json` alle 30 s. War die Datei unverändert, wurde die schon gelesene
  Zuordnung noch einmal nach `.items` durchsucht - bei jedem zweiten Prüfen war sie dadurch leer. Bilder
  aus `made/` (Steve-Kopf, Truhen, Betten, Pfeile …), nach denen in so einer Phase zum ersten Mal gefragt
  wurde, galten bis zum nächsten Neustart als "fehlt". Betraf Java und Bedrock.
- Szenario 29 prüft jetzt auch nach 30 und 60 s (25 ok; schlägt mit dem alten Code fehl).

## Bedrock: Köpfe als Steve statt ▪️ (Dezember 2026)

- Altes Bedrock-Item `skull` (Art in der Zusatznummer: 0 Skelett … 3 Spieler … 6 Piglin) wird zum
  passenden Java-Kopf.
- Köpfe mit bei Geyser eingetragenem Skin kommen als eigenes Item `geyser_custom:player_skull_<Hash>`;
  der Hash ist der Textur-Hash von Mojang - daraus wird `player_head` mit dem echten Gesicht (`head.tex`).
- Items aus fremden Namensräumen schreibt der Account einmal ins Log ("Item ohne Vanilla-Namen vom
  Server: ..."), damit man sieht, warum ein Item ohne Bild erscheint.
- Dashboard: Köpfe ohne Bild bekommen ein Kopf-Symbol (👤, 💀, 🧟, 💥, 🐉, 🐷) statt ▪️ - auch bei Java.
- Szenario 61 erweitert (22 ok).

## npm: Bauskript von raknet-native freigegeben (Dezember 2026)

- `package.json` bekommt `"allowScripts": { "raknet-native": true }`. npm 11 (bei Node 24 dabei) warnt sonst
  bei jeder Installation, dass das Bauskript von raknet-native nicht freigegeben ist; künftige
  npm-Versionen würden es ganz überspringen. Ältere npm-Versionen ignorieren das Feld.
- Komplette Suite unter Node 24 geprüft (1810 ok, nur der bekannte Wackler in Szenario 46).

## Bedrock: Kartenbilder und echte Spielerköpfe (Dezember 2026)

- Karten: Geyser schreibt die Nummer der Java-Karte als NBT `map_uuid` ins Bedrock-Item und schickt
  die Bildpunkte per `clientbound_map_item_data` (Farben schon als ABGR). Der Bedrock-Thread wandelt sie
  in RGBA um, `karten.js` speichert jetzt alle Bilder als RGBA (`applyRgba` für Bedrock, `apply` für
  Java wie bisher) - Java- und Bedrock-Accounts auf demselben Server teilen sich die Bilder.
- Der Paketfilter liest bei `clientbound_map_item_data` nur die Kartennummer und verwirft Karten, die
  nicht im Inventar bzw. in einem offenen Fenster des Accounts liegen (z.B. Kartenbilder in Rahmen am
  Spawn) - ungelesen. Welche gerade dort liegen, merkt sich `bedrockTuning.noteMapItems`.
- Spielerköpfe: Geyser schickt keinen Skin. Bei Köpfen ohne eigenen Namen setzt Geyser "<Name>'s Head"
  (der Account meldet sich auf Englisch an) - daraus wird der echte Kopf über den Namen (wie bei Java).
  Kursive Namen (eigener Name) und Menü-Köpfe bleiben das normale Kopf-Bild.
- Neues Szenario 61 (17 ok).

## Fix: Bedrock-Account wurde beim Essen gekickt (Dezember 2026)

- Die "Berichtigung" von `inventory_transaction` (Ja/Nein-Byte vor `legacy_transactions` entfernen) war
  falsch: Seit Bedrock 1.26.40 gehört das Byte ins Protokoll (gophertunnel schreibt es genauso, die
  Protokolldaten von minecraft-data auch). Ohne das Byte las Geyser das Paket falsch und warf den Account
  raus. `bedrockTuning.fixOutgoingPackets`/`fixTransactionBuffer` sind wieder entfernt, das Paket geht
  wie alle anderen über bedrock-protocol.

## Bedrock: Inventar bedienen wie bei Java, Position im Bewegungs-Widget (Dezember 2026)

- Bedrock-Accounts lassen sich im Inventar wie Java-Accounts bedienen: Verschieben (auch Rüstung und
  Zweithand), Droppen (1 / alle), Rechtsklick = Hälfte an die Maus, Ablegen, Zurücklegen, "In die
  Hand" (`mob_equipment`), Essen/Trinken (`inventory_transaction` "item_use" in die Luft wie ein
  Rechtsklick - fertig isst der Java-Server). Craften nicht.
- Dafür öffnet der Account sein Inventar wie ein Spieler (`interact` "open_inventory", Geyser antwortet
  mit `container_open` Nummer 0), klickt per `item_stack_request` (gleiche Technik wie bei den
  Truhen-Menüs) und schließt es wieder. Mit Item an der Maus nach spätestens 15 s: Öffnet der Server
  währenddessen ein Menü, schließt Geyser das Inventar mit einem Block-Trick und wartet auf die
  Bestätigung - sonst würde das Menü hängen.
- (`inventory_transaction` wurde hier zuerst nachträglich verändert - das war falsch, siehe Fix oben.)
- Position und Dimension für Bedrock aus `move_player` (nur der eigene Spieler, Augen- auf Fußhöhe:
  y − 1,62) und `change_dimension`/`start_game`. Der Paketfilter liest bei `move_player` nur die
  Spieler-Nummer und verwirft fremde Bewegungen ungelesen (die kommen bei vielen Spielern sehr oft).
- Dashboard: Bedrock-Accounts auch in der Auswahl bei "Bewegung" - dort nur die Position, ohne
  Steuerknöpfe; Chat, Bewegung und Inventar wählen jetzt immer denselben Account.
- Neues Szenario 60 (57 ok); 58, 19, 27 angepasst.

## Gleiche Account-Auswahl in Chat, Bewegung und Inventar (Dezember 2026)

- Wer im Chat, bei der Bewegung oder beim Inventar einen Account wählt, hat ihn auch in den anderen
  gewählt (bisher nur Bewegung und Inventar). Der Chat folgt nur, wenn der Account bzw. die
  Verbindung auf dem gerade gezeigten Chat-Server ist. Bedrock-Accounts wandern zwischen Chat und
  Inventar mit; die Bewegung bleibt dann beim zuletzt gewählten Java-Account.
- Szenario 19 prüft die Kopplung (auch mit Verbindungen auf weiteren Servern).

## Bedrock: Truhen-Menüs, Leben und Hunger (Dezember 2026)

- Fix: Schließt der Server ein Fenster (`container_close` mit `server=true`), schickt der Account jetzt
  wie das echte Spiel eine Bestätigung zurück. Geyser wartet darauf - ohne sie öffnete sich nach dem
  ersten vom Server geschlossenen Menü kein weiteres mehr (bis zum nächsten Einloggen).

- `bedrock-inventar.js`: Fenster vom Server (Geyser-Platzhalter-Truhe): Titel aus `block_entity_data`
  (`CustomName` an der Stelle aus `container_open`), Inhalt aus `inventory_content`/`inventory_slot`
  mit der Fensternummer (auch wenn er vor dem Öffnen kommt), Item an der Maus aus Fenster `ui`
  Platz 0. Geysers Auffüll-Plätze (ganze Reihen ohne Stapel-Nummer) werden abgeschnitten, Typ wie
  bei Java (`generic_9x1` … `generic_9x6`, `hopper`, `generic_3x3`) - das Dashboard zeigt das Fenster
  mit der vorhandenen Ansicht.
- Klicks als `item_stack_request` wie das Spiel: Linksklick `take` (ganzer Stapel an die Maus),
  Rechtsklick die größere Hälfte, mit Item an der Maus `place` (leer/gleiches Item) bzw. `swap`,
  außerhalb `drop`. Mit Stapel-Nummern der Plätze; Anfrage-Nummern -1, -3, …; sofort selbst
  umgesetzt und mit `item_stack_response` berichtigt (abgelehnt: alter Stand und Meldung). Ein
  Klick zur Zeit; öffnet der Klick ein neues Fenster, gilt er als angekommen. Schließen per
  `container_close` mit der Fensternummer wie beim Öffnen (Nummer 1 = `first`).
- Leben und Hunger aus `update_attributes` (nur der eigene Spieler, Nummer aus `start_game`).
  `bedrockTuning.slimEvent` sortiert schon im Bedrock-Thread aus: Leben anderer Mobs und Blöcke
  ohne Namen werden gar nicht erst an den Haupt-Thread gereicht.
- Routen `window-click`/`window-close` für Bedrock (gleiche Rechte, Protokoll wie bei Java).
- Neues Szenario 59 (58 ok).

## Bedrock: Inventar und Formulare im Dashboard (Dezember 2026)

- Neues Modul `bedrock-inventar.js`: liest pro Bedrock-Verbindung `item_registry`,
  `inventory_content`, `inventory_slot`, `player_hotbar`, `modal_form_request` und
  `clientbound_close_form` (alle selten) und liefert Inventar und Formular in derselben Form wie
  `ingame.js`/`dialoge.js`. Bedrock-Plätze werden auf die Java-Nummern umgerechnet (Schnellleiste
  36-44, Rüstung 5-8, Zweithand 45), Items auf Java-Namen (`bedrock-namen.js`, erzeugt mit
  `tools/bedrock-namen.js` aus GeyserMC/mappings, MIT) - damit passen Bilder und deutsche Namen.
  Eigene Namen und Beschreibungen mit Bedrock-Farbcodes (auch Materialfarben §g-§v),
  Verzauberungen (Bedrock-Nummern), Haltbarkeit aus `Damage`, Shulker-Inhalt aus `Items`.
  Ohne Item-Liste vom Server: Nummern der Vanilla-Items aus minecraft-data.
- Formulare (`form`, `modal`, `custom_form`) werden wie Java-Dialoge angezeigt; Eingaben in der
  Reihenfolge des Servers (Text dazwischen bleibt an seiner Stelle). Die Antwort wird gegen das
  Formular geprüft (Knopf vorhanden, Auswahl im Bereich, Regler begrenzt, keine Steuer- oder
  Farbzeichen) und als `modal_form_response` geschickt; „Schließen“ schickt `closed` wie das X im
  Spiel. Gleiche Rechte wie das Inventar, Knöpfe und Schließen im Protokoll.
- Thread-Clients reichen diese Pakete an den Haupt-Thread weiter (`cfg.forward`), von der
  Item-Liste nur Name und Nummer (`bedrockTuning.slimEvent`). Der Paketfilter lässt sie durch.
- Dashboard: Bedrock-Accounts stehen in der Auswahl beim Inventar (nicht bei der Bewegung),
  Inventar nur zum Ansehen (kein Ziehen/Verschieben/Craften, Details beim Antippen).
- Abschalten: `MC_BEDROCK_INVENTORY=0`. Neues Szenario 58 (92 ok).
- ANLEITUNG: Node.js 24 statt 22 (bedrock-protocol 3.61 verlangt `node >= 24`).

## Chat-Popups: alle Zeilen wie im Spiel (Dezember 2026)

- Ab 1.21.5 (NBT) kommt Text ohne eigenen Stil in einer gemischten Liste als `{ "": "..." }`.
  `walkChatNode` liest das jetzt (vorher fehlten z.B. in den Stats auf ClashSMP Überschrift,
  „Rang:“, „Geld:“ und die Zeilenumbrüche – nur die farbigen Werte standen in einer Zeile).
- Popup wie im Spiel: Rahmen mit Verlauf (Lila → Dunkellila), Schatten unter der Schrift, etwas
  größere Schrift und Zeilenabstand, Breite nach Inhalt. Zeichen aus eigenen Schriften des
  Servers (privater Unicode-Bereich) werden weggelassen statt als Kästchen gezeigt.
- Szenario 56 um ein Stats-Popup wie auf ClashSMP erweitert (31 ok).

## Items in Shulkerkisten antippen (Dezember 2026)

- Im Detailbereich (Kiste ausgewählt bzw. am Handy angetippt) lassen sich die Items im Raster
  antippen/anklicken (auch per Tastatur): darunter Name (mit Farben), Anzahl, Haltbarkeit,
  Verzauberungen, Beschreibung und bei Karten das Bild. Die Auswahl bleibt beim Neuzeichnen
  stehen; nochmal antippen schließt sie. Das schwebende Kästchen (Maus) bleibt reine Vorschau.
- `itemInfo()`: Items in Shulkerkisten/Bündeln haben jetzt auch ihre Beschreibung (`lore`).
- Szenario 54 erweitert (40 ok).

## Karten im Inventar (Dezember 2026)

- Neues Modul `karten.js`: schreibt die `map`-Pakete pro Server und Karten-Nummer mit (ganz und
  in Teilen, geprüfte Grenzen; nur Markierungen ändern nichts; höchstens 300 Karten pro Server),
  Farbtabelle der Karten (62 Grundfarben × 4 Helligkeiten, Minecraft-Wiki) und eigener
  PNG-Schreiber (128x128 RGBA). `mapIdOf(item)`: Komponente `map_id`, vorher NBT `map`.
- Inventar: Karten haben `map: { id, v }` – `v` ist der Stand des Bildes (0 = noch nicht bekannt),
  auch in Fenstern und in Shulkerkisten. Route `GET /api/inventory/:username/map/:id` (gleiche
  Rechte wie das Inventar).
- Dashboard: Bild auf „Papier“ im schwebenden Kästchen bzw. im Detailbereich; ändert sich das
  Bild, lädt es neu (Stand in der Adresse). Unbekannt → Hinweis.
- Tests: Szenario 57 (Farben aus dem PNG nachgerechnet, Teil-Updates, kaputte Pakete, Rechte).

## Popups im Chat (Dezember 2026)

- `walkChatNode` nimmt Hover-Ereignisse mit: `hoverEvent` (bis 1.21.4, `contents` oder alt `value`)
  und `hover_event` (ab 1.21.5, `value`/`id`/`uuid`/`components`) – aus den Rohdaten der
  prismarine-chat-Nachricht (`.json`), weil prismarine-chat `hover_event` nicht übernimmt. Arten:
  Text (`{ k: 'text', segs }`), Item (`{ k: 'item', id, label, count, name, lore }`), Wesen
  (`{ k: 'entity', type, label, name, uuid }`). Teile erben das Popup ihres Eltern-Teils.
- In den Chat-Stücken steht das Popup beim ersten Stück (`h: {...}`), weitere Stücke desselben
  Popups verweisen mit `h: <Nummer des ersten Stücks>`. Grenzen: 24 Popups pro Nachricht, 700
  Zeichen Text, 10 Zeilen Beschreibung, kein Popup im Popup.
- Listen von Teilen (z.B. Popup-Text als Liste) werden jetzt überall gelesen.
- Dashboard: gepunktet unterstrichen; Maus zeigt das Popup, Klick/Antippen hält es offen, woanders
  klicken oder scrollen schließt. Dunkles Kästchen wie im Spiel, Farben aus dem Spiel.
- Tests: Szenario 56 mit echten prismarine-chat-Nachrichten in beiden Formaten.

## Echte Spielerköpfe im Inventar (Dezember 2026)

- Neues Modul `koepfe.js`: `headOf(item)` liest die Komponente `profile` (vor 1.20.5 NBT
  `SkullOwner`) → `{ tex }` (Skin-Hash aus der textures-Eigenschaft, nur Adressen von
  textures.minecraft.net), sonst `{ uuid }` oder `{ name }`. `createHeads()` lädt Skins
  (PNG 64x64/64x32, höchstens 64 KB) nach `item-icons/koepfe/<hash>.png`, schlägt UUID/Name bei
  Mojang nach (gemerkt: 1 Tag, „gibt es nicht“ 1 Stunde, in `index.json`), begrenzt Anfragen
  (60 Nachschlagen/120 Downloads pro Minute, sonst 503 + Retry-After), höchstens 3000 Dateien.
- Server: `GET /api/head/:kind/:id` (tex/uuid/name, streng geprüft; nur angemeldet). `MC_HEADS=0`
  schaltet es ab; `MC_HEAD_SKIN_URL`/`MC_HEAD_SESSION_URL`/`MC_HEAD_NAME_URL` nur für Tests.
- Dashboard: Gesicht (8x8) samt Hut-Ebene per Canvas ausgeschnitten (alte Skins ohne
  Durchsichtigkeit: Hut wie im Spiel ignoriert), bis dahin das normale Bild; 503 → bis zu
  3 neue Versuche nach 20 s.
- Tests: Szenario 55 mit lokalem Ersatz für Mojang und selbst erzeugten Bildern; Harness mit
  `t.roh()` und `t.datei(name, 'buffer')`.

## Inhalt von Shulkerkisten und Bündeln im Inventar (Dezember 2026)

- `ingame.js`: `itemInfo()` liefert für Shulkerkisten/Bündel `contents: { kind, size, items[, more] }`
  aus der Komponente `container` bzw. `bundle_contents` (ab 1.20.5), vorher aus dem NBT
  (`BlockEntityTag.Items`/`Items`). Plätze wie im Spiel (leere Plätze zählen mit), höchstens 64
  Items; die Items darin ohne Beschreibung und ohne eigenen Inhalt (klein halten). Leere
  Shulkerkiste/leeres Bündel: `items: []`.
- Dashboard: Mit der Maus erscheint neben dem Feld ein schwebendes Kästchen (Raster mit Bildern und
  Anzahl, darunter zusammengezählt) – im Inventar und in offenen Fenstern, bleibt beim Neuzeichnen
  stehen, nie aus dem Bild. Am Handy (und bei Auswahl) steht der Inhalt im Detailbereich.
- Tests: Harness mit `t.item()`/`t.rohSlot()` (echte prismarine-item-Items mit Komponenten), Fenster
  nehmen auch fertige Items; neues Szenario 54. Hinweis für Browser-Tests: Playwrights Wartezeiten
  laufen im Zeitraffer mit (gleicher Prozess) – auf Daten der Seite mit `loadInventory(true)` warten.

## Status-Übersicht: erst nach 5 Nachrichten neu, und stumm (Dezember 2026)

- Die Account-Übersicht im Bot-Kanal kommt nicht mehr nach jeder anderen Nachricht neu, sondern
  erst nach 5 (`DISCORD_STATUS_EVERY`, 1 = wie vorher). Danach wie bisher 10 s Ruhe abwarten bzw.
  spätestens 60 s. `!list` und eine von Hand gelöschte Übersicht holen sie weiter sofort zurück.
- Ein Befehl und die Antwort des Bots darauf zählen zusammen als eine Nachricht (Antworten unseres
  Bots mit Verweis auf eine Nachricht zählen nicht extra); eigene Meldungen zählen weiter.
- Sie wird „stumm“ geschickt (`SuppressNotifications`), damit nicht zu jeder Meldung eine zweite
  Benachrichtigung kommt. Beim Bearbeiten lässt Discord dieses Kennzeichen nicht zu; das ist auch
  nicht nötig, weil Bearbeitungen nicht benachrichtigen.

## Java: hängt nicht mehr auf „verbinde…“ (Dezember 2026)

Anlass: Nach dem ClashSMP-Neustart am 12.12. stand ein Java-Account drei Stunden auf „verbinde…“.
Microsoft hatte beim Anmelden „429 Too Many Requests“ geantwortet; danach kam nichts mehr.

- **Anmeldung scheitert ohne Verbindung:** minecraft-protocol baut nach einem Fehler bei der
  Microsoft-/Mojang-Anmeldung gar keine Verbindung auf und meldet nie ein `end`. Kommt ein Fehler,
  solange es noch keinen Socket gibt (und kein Login-Code offen ist), beendet der Manager den
  Versuch nach 2 s selbst; danach greift der normale Ablauf (in der Warteschlange: neuer Versuch
  nach 60 s).
- **Warteschlange:** Die 60-s-Wiederholung eines gescheiterten Accounts startete direkt, auch wenn
  gerade ein anderer Account verband – und schaltete dabei dessen 45-s-Sicherheitsnetz ab. Hing
  dessen Versuch, blieb er für immer hängen (genau das passierte am 12.12.: CrimsonXDusts
  Wiederholung 20 s nach ClashTubs 429). Jetzt reiht sich die Wiederholung in die Warteschlange
  ein. Nebenbei verbinden so auch nicht mehr zwei Accounts gleichzeitig („Connection throttled“).
- **Sicherheitsnetz pro Java-Account:** Kommt nach 3 Minuten kein Login, wird der Versuch
  abgebrochen und neu gestartet. Die Zeit mit offenem Login-Code zählt nicht; das deckt auch die
  Zeit nach einer Code-Eingabe ab, für die es bisher kein Netz gab. Einstellbar mit
  `MC_JAVA_CONNECT_TIMEOUT_MIN`.
- Tests: Java-Attrappe kann `anmeldungScheitert()` (Fehler ohne Socket) und `haengt()`; neues
  Szenario 53 (scheitert auf dem alten Stand an allen drei Stellen).

## Account-Übersicht immer unten im Discord-Kanal (Dezember 2026)

Statt `!list` mit einer neuen Antwort steht im Bot-Kanal jetzt dauerhaft eine Account-Übersicht
ganz unten (neues Modul `discord-status.js`).

- Statuswechsel (online, offline, verbindet ...) bearbeiten die Nachricht, höchstens alle 5 s;
  mehrere Änderungen fallen zu einer Bearbeitung zusammen. Unten steht die Uhrzeit der letzten
  Änderung.
- Jede andere Nachricht im Kanal (Menschen, andere Bots, Webhooks, eigene Meldungen) schiebt sie
  nach 10 s Ruhe wieder nach unten: neu schicken, dann die alte löschen. Bei Dauer-Geschreibsel
  spätestens nach 60 s. Die eigene neue Nachricht löst nichts aus (kein Hin und Her).
- `!list`/`!status` holen sie sofort nach unten; eine eigene Antwort gibt es nicht mehr.
- Von Hand gelöscht → kommt nach kurzer Zeit wieder. Discord kurz weg → später nochmal; keine
  Rechte im Kanal → ein Hinweis im Log, neuer Versuch nach 10 Minuten oder per `!list`.
- Die Nachrichten-ID steht in `discord-status.json` (nicht im Repo): nach einem Neustart wird die
  alte gelöscht statt liegen zu bleiben. Beim Beenden (SIGTERM/SIGINT) wird sie als „AFK-Manager
  ist aus“ markiert (der Prozess wartet darauf höchstens 3 s).
- Abschalten mit `DISCORD_STATUS_MESSAGE=0` (dann wieder das alte `!list`), anderer Kanal mit
  `DISCORD_STATUS_CHANNEL_ID`.
- Tests: Discord-Attrappe kann jetzt löschen und per ID bearbeiten, und die eigenen Nachrichten
  kommen wie bei echtem Discord als `messageCreate` an; neues Szenario 52 (3 Phasen inkl.
  Neustart und Beenden). In den alten Szenarien ist die Übersicht aus
  (`TEST_STATUS_NACHRICHT=1` schaltet sie dort ein).

## Passwort erzeugen beim Anlegen eines Benutzers (Dezember 2026)

In der Verwaltung gibt es beim Anlegen eines Benutzers neben dem Passwortfeld den Knopf
„Erzeugen“.

- Er erzeugt ein Zufallspasswort mit 16 Zeichen ohne leicht verwechselbare Zeichen (0/O, 1/l/I),
  zeigt es im Feld an und legt es gleich in die Zwischenablage; „Kopieren“ legt es nochmal hinein.
- Das Passwort entsteht im Browser (`crypto.getRandomValues`, ohne Verzerrung) und geht wie ein
  getipptes an den Server, der es wie bisher nur gehasht speichert. Am Server, im Protokoll und
  im Log ändert sich nichts.
- Tippt man selbst im Feld, ist es wieder ein normales, verdecktes Passwortfeld. Nach dem Anlegen
  wird das Feld geleert und „Benutzer … angelegt“ angezeigt.
- Ohne HTTPS (kein `navigator.clipboard`) wird über den alten Kopierweg kopiert; klappt auch das
  nicht, ist das Passwort markiert, und ein Hinweis sagt, dass man es selbst kopieren muss.

## Dialoge vom Server im Dashboard (Dezember 2026)

Seit Minecraft 1.21.6 können Java-Server eigene Fenster schicken („Dialoge“): Titel, Text, Items,
Eingabefelder (Text, Schalter, Auswahl, Schieberegler) und Knöpfe. mineflayer kennt die nicht –
der AFK-Manager liest sie jetzt selbst mit und zeigt sie im Inventar-Widget an.

- Knöpfe tun dasselbe wie im Spiel: Befehl schicken (auch mit den Eingaben als Vorlage), Antwort
  an den Server (mit den Eingaben), anderen Dialog öffnen, Text kopieren, Befehl in die Chat-Zeile
  legen. Links öffnen sich nur nach Rückfrage.
- Danach wie im Spiel: Dialog zu, offen lassen oder auf den Server warten.
- Das Dashboard schickt nur, welcher Knopf gedrückt wurde, und die Eingaben. Was der Knopf tut,
  kommt aus dem Dialog vom Server; Eingaben werden gegen die Felder geprüft (Länge, Auswahl,
  Bereich, keine Steuer- oder Farbzeichen). Befehle höchstens 256 Zeichen.
- Auch Dialoge, die der Server beim Verbinden mitschickt und später nur per Nummer öffnet,
  Dialog-Listen und Server-Links. Was das Dashboard nicht kann, wird markiert und geloggt.
- „Ausblenden“ blendet nur im Dashboard aus. Gleiche Rechte wie Klicks in Fenstern; jeder Klick
  steht im Protokoll.
- Nur Java (Bedrock hat keine Inventar-Ansicht).

## „Anderswo eingeloggt“ auch ohne Kick-Meldung erkennen (Dezember 2026)

Loggt man sich mit einem Java-Account selbst ein, kickt der Server den Bot normalerweise mit
„duplicate_login“ – dann verbindet er nicht neu. Manchmal kommt diese Meldung aber nicht an (die
Verbindung wird nur hart getrennt, „read ECONNRESET“). Dann verband sich der Bot nach 10 Sekunden
neu und warf den Spieler wieder raus.

- Endet eine Java-Verbindung ohne Kick-Meldung, schaut der Account vor dem Reconnect in die
  Spielerliste (Tab-Liste) der anderen Java-Bots auf demselben Server.
- Ist sein Name dort gerade neu aufgetaucht, gilt er sofort als „anderswo eingeloggt“ (gestoppt,
  Discord-Meldung mit Start-Knopf, Chat-Quelle weicht aus – wie beim Kick).
- Steht nur noch der alte Eintrag drin (der Server hat den Abbruch noch nicht bemerkt), wartet der
  Reconnect: Verschwindet der Name, verbindet er neu; steht er nach einer Minute immer noch drin,
  gilt er als „anderswo eingeloggt“.
- Nicht in der Liste, Kick mit Meldung oder kein anderer Java-Bot auf dem Server: Reconnect wie
  bisher nach 10 Sekunden. Start im Dashboard/Discord wirkt sofort.
- Abschalten: `MC_ELSEWHERE_TABLIST=0`.

## Weniger Last im Haupt-Thread bei Java (Dezember 2026)

Die Profile im Log zeigten: Der Haupt-Thread (alle Java-Accounts, Webseite, Discord) lief dauerhaft
bei 95 %, rund die Hälfte davon für Block-Objekte von mineflayer.

- Block-Änderungen in der Nähe der Bots (Farmen) werden schlank verarbeitet: nur im Chunk
  eintragen statt jedes Mal vier Block-Objekte zu bauen. Am Bot selbst und für Stellen, auf die
  etwas wartet, bleibt alles wie vorher. Abschalten: `MC_LEAN_BLOCK_UPDATES=0`.
- Steht ein Java-Bot ein paar Sekunden still auf dem Boden, pausiert seine Physik. Positionspakete
  gehen weiter wie bisher; Teleport, Respawn, Rückstoß, Blockänderung am Bot, Steuerung, Fahrzeug
  und alle 30 Sekunden ein Kontrollblick wecken sie sofort. Abschalten: `MC_PHYSICS_PAUSE=0`.
- Diagnose-Zeile: „Java-Physik pausiert X/Y“ und „Java-Blockänderungen/s“.
- Hauptthread-Profil: neue Zeile „Abläufe“ (Zeit inklusive allem, was eine Aufgabe aufruft);
  die Messung selbst zählt nicht mehr mit.
- Gemessen mit echtem mineflayer an einem Test-Server (15 Bots, 2000 Blockänderungen pro Sekunde
  und Bot): Rechenzeit von 28 % auf 18 % eines Kerns.

## Diagnose bei Verbindungsabbrüchen (Dezember 2026)

- Java: Die Log-Zeile beim Verbindungsende nennt jetzt den Grund und wie lange der Account drin
  war, z.B. „Verbindung beendet (vom Server oder unterwegs abgebrochen (read ECONNRESET), nach
  1.9 min)“ oder „(gekickt: Derzeit werden Wartungsarbeiten durchgeführt., vor dem Login)“.
- Java: Blieb eine Verbindung nach einem nicht lesbaren Paket hängen, wurde sie zwar getrennt, aber
  es kam kein Reconnect – der Account blieb weg und stand im Dashboard weiter auf „online“.
  Jetzt verbindet er neu. Die irreführende Zeile „Fataler Fehler, erzwinge Reconnect“ (kam auch
  bei normalen Verbindungsabbrüchen) gibt es nicht mehr.
- Die 10-Minuten-Diagnose-Zeile zeigt, wie ausgelastet der Haupt-Thread und die Bedrock-Threads
  sind (die 5 höchsten); beim Bedrock-Abbruch steht die Auslastung des Threads mit in der Zeile.
- Hängt der Manager, schreibt er höchstens einmal pro Stunde ein kurzes Profil des Haupt-Threads
  ins Log (welche Bibliotheken und Funktionen die Zeit brauchen). Abstand: `DIAG_PROFILE_MINUTES`
  (0 = aus).
- Hänger werden genauer erkannt: Die eingebaute Messung übersah Hänger beim Verarbeiten
  eingehender Daten; jetzt misst zusätzlich ein einfacher Timer. Es können also mehr
  „Prozess hing“-Zeilen kommen als vorher – das heißt nicht, dass es schlechter geworden ist.
- Bedrock-Sichtweite standardmäßig 2 Chunks (vorher 4; die `.env.example` hatte schon 2).

## „Alle Accounts wieder online“ auch nach Stoppen und Starten (Dezember 2026)

- Seit der Start-Meldung kam nach Stoppen und Wiederstarten eines Accounts kein „Alle Accounts
  wieder online“ mehr. Jetzt wieder: Wird ein gestoppter Account gestartet (Dashboard, Discord,
  Start-Knopf – auch nach „anderswo eingeloggt“), kommt die Meldung, sobald alle da sind. Immer,
  egal wie lange er aus war.
- Ausnahme: Nach einem Neustart des Managers fasst das wie gehabt die Start-Meldung zusammen.
- Solange ein Account gestoppt ist, zählt er nicht mit – ein Sammel-Kick bekommt also trotzdem
  sein „Alle wieder online (… 1 gestoppt)“.

## „Alle Accounts wieder online“ nach „anderswo eingeloggt“ (Dezember 2026)

- War ein Account „anderswo eingeloggt“ (z.B. weil du selbst damit gespielt hast) und wurde danach
  wieder gestartet, kam kein „Alle Accounts wieder online“, obwohl alle da waren. Grund: Er galt
  als „vom Benutzer gestoppt“, und die zählen seit der Start-Meldung nicht mehr mit.
- Jetzt zählt „anderswo eingeloggt“ als Ausfall: Kommt er wieder und sind alle da, kommt die
  Meldung – bei Accounts mit Glocke immer, ohne Glocke nach mehr als 10 Minuten (wie bei Kicks).
  Mit dem Stop-Knopf gestoppte Accounts zählen weiterhin nicht mit.
- Die Start-Meldung nennt solche Accounts „anderswo eingeloggt“ statt „gestoppt“.

## Discord-Chat-Kanal pro Server (November 2026)

- In der Verwaltung lässt sich bei jedem Server unter „Bearbeiten“ optional eine Discord-Kanal-ID
  für den Chat eintragen. Der Chat dieses Servers (von seiner Chat-Quelle) kommt dann vom Bot in
  diesen Kanal – auch für weitere Server, deren Chat es bisher nur im Dashboard gab.
- Beim Standardserver ersetzt der Eintrag den Kanal aus der .env; leer = wie bisher
  (DISCORD_CHAT_CHANNEL_ID bzw. Chat-Webhook).
- Nur über den Bot: Darf er im Kanal nicht schreiben, landet der Chat nirgends sonst (nicht bei den
  Meldungen), im Log steht ein Hinweis. Schon beim Speichern prüft die Verwaltung, ob der Bot den
  Kanal sieht und dort schreiben darf, und zeigt sonst einen Hinweis.
- Teilen sich mehrere Server einen Kanal, steht vor jeder Zeile der Servername.

## Standardserver: Name und Kürzel änderbar (November 2026)

- In der Verwaltung hat der Standardserver jetzt auch „Bearbeiten“: Name (z.B. „ClashSMP“ statt
  der Adresse) und Kürzel für Discord (z.B. `!start NilsMovie@clash`). Beides gilt sofort,
  die Accounts laufen einfach weiter (intern bleibt er „standard“, `Name@standard` geht weiter).
- Überall, wo bei anderen Servern der Name steht, steht damit auch beim Standardserver der Name:
  Server-Übersicht im Dashboard, Discord-Meldungen („Alle Accounts wieder online (ClashSMP)“),
  Start-Meldung, Seitentitel und „Hauptserver: ClashSMP (clashsmp.de)“.
- Adresse und Ports des Standardservers bleiben in der .env. Gespeichert wird in `servers.json`;
  Name wie in der .env und Kürzel „standard“ setzen es zurück.

## Handy: Karten wieder mittig (November 2026)

- Auf dem Handy standen die Karten rechts über den Bildschirmrand, links war eine Lücke. Schuld
  war eine Server-Zeile („Steal a Spawner · CHAT-QUELLE · ⏱ 1 · online“), die in einem Stück
  breiter war als die Karte und so die ganze Spalte breiter gemacht hat. Die Spalte richtet sich
  jetzt nach dem Bildschirm, und wird es eng, kürzt sich zuerst der Servername – der Status bleibt
  lesbar.
- Die Online-Zeit einer Server-Zeile steht jetzt rechts neben ihrem Balken (wie beim Account),
  damit die Knöpfe darunter in eine Reihe passen. Auf ganz schmalen Handys rutschen die Symbole in
  eine zweite Reihe statt aus der Karte.

## Start-Meldung mit Fortschritt, Servername überall (November 2026)

- Nach einem Neustart des Managers kommt nicht mehr für jeden Server einzeln „Alle Accounts
  wieder online“. Die Meldung „AFK-Manager gestartet“ aktualisiert sich selbst (höchstens alle
  15 Sekunden): pro Server ⏳ 20/26 online, ✅ wenn ein Server komplett ist, und am Ende
  „AFK-Manager gestartet – alle Accounts online“ mit der Dauer.
- Sind nach 20 Minuten noch nicht alle online, wird daraus „nicht alle online“ mit den fehlenden
  Accounts. Für diesen Server kommt dann später wie gewohnt „Alle Accounts wieder online“.
- „Alle Accounts wieder online“, „Alle Accounts offline“ und der Sammel-Kick nennen jetzt auch
  beim Standardserver den Server, z.B. „Alle Accounts wieder online (clashsmp.de)“.
- Selbst gestoppte Accounts zählen bei „Alle Accounts wieder online“ nicht mehr mit – vorher kam
  für einen Server mit einem gestoppten Account diese Meldung nie.

## Discord: kurze Ausfälle nicht mehr über den Webhook (November 2026)

- War Discord kurz nicht erreichbar (Internet weg, z.B. die nächtliche Zwangstrennung des
  Routers, oder eine Störung bei Discord), ist der Manager für 10 Minuten auf den Webhook
  umgestiegen. Die Meldungen kamen dann von „AFK Manager (WH)“, und was während der Störung
  passiert ist, ging verloren.
- Jetzt werden die Meldungen aufgehoben und vom Bot nachgeschickt, sobald Discord wieder
  erreichbar ist: in der richtigen Reihenfolge und mit der Uhrzeit, zu der es passiert ist.
  Das gilt auch für den Chat-Spiegel. Danach geht alles sofort wieder über den Bot.
- Der Webhook springt nur noch ein, wenn der Bot im Kanal nicht schreiben darf (fehlende Rechte,
  Kanal weg) oder Discord länger als 15 Minuten nicht erreichbar ist.
- Im Log steht „Discord: gerade nicht erreichbar …“ und danach „wieder erreichbar (nach ca. N
  Min.) – N aufgehobene Meldung(en) nachgeschickt“.

## iPhone: kein Hineinzoomen, kein Passwort-Vorschlag (November 2026)

- Auf dem iPhone ist Safari beim Neuladen ins Feld „Account hinzufügen“ gesprungen, hat
  hineingezoomt und das gespeicherte Passwort bzw. „Benutzernamen ausfüllen“ vorgeschlagen.
  Das Feld heißt jetzt „Minecraft-Name“, ist für Safari und Passwort-Apps klar kein Login-Feld
  (autocomplete aus, kein „username“ im Namen, kein Formular), und Enter fügt den Account hinzu.
- Alle Eingabefelder und Auswahllisten (auch Farbschema und Schriftart) haben auf Handys und
  Touch-Geräten 16px Schrift – darunter zoomt Safari beim Antippen hinein. Am Computer bleibt alles
  wie bisher. Mit zwei Fingern zoomen geht weiterhin.
- Login-Seite: echtes Formular mit `autocomplete="username"` und `"current-password"`, damit der
  Schlüsselbund nur dort Namen und Passwort einsetzt. Der Cursor springt nur am Computer von
  selbst ins Namensfeld, auf dem Handy nicht. Nach dem Anmelden wird das Dashboard neu geladen –
  das Login-Formular gibt es dort gar nicht.
- Verwaltung: „Benutzer anlegen“ und „Neues Passwort“ schlagen kein gespeichertes Passwort mehr vor.

## Tagesbalken als Zeitleiste (November 2026)

- Der Balken unter jedem Account ist jetzt eine Zeitleiste des Tages: links 0 Uhr, rechts 24 Uhr.
  Markiert ist, zu welcher Uhrzeit der Account wirklich online war – Ausfälle (Kick, Stop,
  Neustart) sind Lücken an der richtigen Stelle. Dunkler Grund = schon vorbei, Strich = jetzt.
  Unterbrechungen unter einer Minute zählen nicht als Lücke.
- Antippen/Anklicken klappt die Uhrzeiten als Liste auf („Online: 10:00–11:00, seit 11:30“),
  darunter 0/6/12/18/24 Uhr. Bleibt beim Aktualisieren der Liste offen.
- Verbindungen auf weiteren Servern haben eine eigene, schmalere Zeitleiste.
- Der Manager merkt sich dafür, wann eine Verbindung on- und offline ging (in `statistik.json`,
  übersteht Neustarts; um Mitternacht beginnt die Zeitleiste neu). Aus einer älteren
  `statistik.json` ohne Uhrzeiten wird die heutige Zeit am Stück bis zum letzten Speichern
  eingezeichnet.

## Tagesbalken = 24 Stunden (November 2026)

- Der Balken unter jedem Account war schon nach 8 Stunden voll – deshalb sah er fast immer voll
  aus. Jetzt steht der ganze Balken für den ganzen Tag (24 Stunden), gefüllt ist der Teil, den der
  Account heute online war (12 h = halber Balken). Feine Striche bei 6, 12 und 18 Stunden; beim
  Drüberfahren steht z.B. „12h 0m von 24 Stunden online (50 %)“. Rechts bleibt die Zeit.

## Menüs am Handy: erst lesen, dann klicken (November 2026)

- Auf iPhone und iPad hat ein Tippen auf ein Item in einem Menü (z.B. /warp) sofort geklickt –
  man landete auf der nächsten Seite, bevor man lesen konnte, was das Item macht. Ursache: Safari
  meldet nach einem Tippen teils „Maus“. Jetzt zählt, womit wirklich gedrückt wurde: Mit dem Finger
  wählt ein Tippen das Item nur aus (wie mit der Maus drüberfahren) – unten stehen Name bzw.
  eigener Name, Verzauberungen und Beschreibung, und man wählt per Knopf Linksklick, Rechtsklick
  oder Abbrechen. Mit der Maus wird weiter direkt geklickt.
- Gilt genauso im normalen Inventar (Item an der Maus ablegen).

## Discord aufräumen (November 2026)

- Neuer Befehl `npm run discord-aufraeumen`: löscht alle Nachrichten des AFK-Managers (Bot und
  seine Webhooks aus der .env) in einem Kanal und Zeitraum – z.B. nach einer Nacht voller Kick-
  und „Alle wieder online“-Meldungen. Nachrichten von Menschen und anderen Bots bleiben stehen.
- Ohne `--loeschen` zeigt er nur an, was er löschen würde; mit `--loeschen` fragt er nochmal nach.
- Mit dem Bot-Recht „Nachrichten verwalten“ in Hunderterpaketen, sonst einzeln; Nachrichten der
  Webhooks werden über den Webhook selbst gelöscht. Siehe ANLEITUNG, Abschnitt 7c.

## Position in der Bewegung (November 2026)

- Die Bewegung zeigt jetzt, wo der ausgewählte Account ist: **Dimension** (🌍 Oberwelt, 🔥 Nether,
  🌌 Ende; auf Servern mit eigenen Welten auch deren Name, z.B. „Welt: hub“), **Koordinaten**
  (Blockkoordinaten wie mit F3) und **Blickrichtung**.
- In Oberwelt und Nether steht die passende Stelle in der anderen Dimension dabei (÷8 bzw. ×8).
- Klick auf die Koordinaten kopiert sie („123 64 -46“).
- Das Inventar wird beim Laufen nicht mehr ständig neu gezeichnet (nur wenn es sich ändert).

## Chat: Hochscrollen bleibt stehen (November 2026)

- Wer im Chat hochscrollt, wird von neuen Nachrichten nicht mehr nach unten geworfen. Stattdessen
  erscheint unten ein Knopf „↓ 3 neue Nachrichten“ – ein Klick (oder selbst runterscrollen)
  springt zurück nach unten. Unten läuft der Chat wie gewohnt mit.
- Auch beim Wechsel des Farbschemas bleibt die Stelle; eigene Nachrichten, ein anderer Server
  oder eine neue Suche springen nach unten.

## Server-Kürzel änderbar (November 2026)

- Das Kürzel eines weiteren Servers (für Discord, z.B. `!start Name@lobby`) lässt sich jetzt in
  der Verwaltung unter „Bearbeiten“ ändern. Alle Verbindungen ziehen mit um: Einstellungen,
  Auto-Chat, Online-Zeit, „gestoppt“-Merker und Chat-Verlauf.
- Laufende Verbindungen auf dem Server werden dafür kurz getrennt und gleich wieder gestartet
  (mit Rückfrage); gestoppte bleiben gestoppt. In Discord gilt sofort das neue Kürzel, der
  Servername funktioniert weiterhin. Die Änderung steht im Protokoll.

## Microsoft lehnt die Anmeldung ab (November 2026)

- Lehnt Microsoft die Anmeldung nach der Code-Eingabe ab (z.B. „user interaction is required“ –
  das Konto braucht eine Bestätigung bei Microsoft), merkt der Manager das jetzt **sofort**. Bisher
  hat er 15 Minuten lang weiter nachgefragt (im Log: „device_code has already been used“), der
  Account stand die ganze Zeit auf „Login nötig“ und bekam danach einfach einen neuen Code.
- Jetzt: Status „Microsoft lehnt Login ab – Konto prüfen“, Erklärung im Chat, die Discord-Meldung
  zeigt den Grund mit Start-Knopf. Der Login pausiert, bis man Start drückt.
- Anfragen an Microsoft haben ein Zeitlimit; „slow_down“ wird beachtet.
- Ein erzwungener Abbruch löst keinen zusätzlichen neuen Verbindungsversuch mehr aus.

## Login-Status nach eingegebenem Code (November 2026)

- Nach erfolgreicher Microsoft-Anmeldung steht beim Account sofort „verbinde...“ statt weiter
  „Login nötig (Code eingeben)“ – auch wenn die Verbindung zum Server noch dauert (bei Bedrock
  oft deutlich länger). Der Code-Kasten verschwindet, die Discord-Meldung zeigt „angemeldet“.
- Fehler behoben: Dauerte die Verbindung nach dem Code länger, als der Code gültig gewesen wäre,
  hat der Manager sie abgebrochen und einen neuen Code verlangt.

## Rechtsklick im Inventar (November 2026)

- **Halben Stapel nehmen wie im Spiel**: Rechtsklick (Maus) auf einen Stapel im Inventar-Widget
  nimmt die Hälfte „an die Maus“; am Handy über „Hälfte nehmen“ beim ausgewählten Item.
- Mit Item an der Maus: Linksklick legt alles ab, Rechtsklick eins (auch zum Tauschen und
  Dazulegen); am Handy Platz antippen, dann „Alles ablegen“ / „Eins ablegen“ / „Abbrechen“.
- Knöpfe „Zurücklegen“ und „Wegwerfen“; andere Aktionen (Verschieben, Droppen, Essen, Craften)
  legen das Item an der Maus vorher von selbst zurück. Klicks stehen im Protokoll.

## Tier auswählen (November 2026)

- Im Widget „Katzenpause“ kann man jetzt per Auswahl das Tier wechseln: **Katze, Hund, Fuchs,
  Hase, Panda, Pinguin oder Axolotl**. Es ändert sich das Tier im Widget (mit eigener Überschrift
  und eigenen Sprüchen) und das Tier, das unten hin und her läuft (der Hase hoppelt, der Pinguin
  watschelt). Die Auswahl merkt sich der Browser.

## Item-Bilder für alle Items (November 2026)

- **Bilder auch für Items ohne eigenes Bild**: `npm run bilder` liest jetzt die Modelle aus dem
  Spiel. Stufen, Treppen, Mauern, Zäune, Knöpfe, Teppiche, gewachste Kupferblöcke und Ähnliches
  zeigen das Bild ihres Blocks; der verzauberte goldene Apfel das des goldenen Apfels.
- **Truhen, Endertruhen, Betten, Köpfe, Banner, Schild und Krug** werden im Spiel als 3D-Modell
  gezeichnet – für sie baut `npm run bilder` ein Bild aus ihrer Textur (Vorderseite bzw. von oben).
- Animierte Texturen (Magma, Meereslaterne …) zeigen nur ihr erstes Bild statt eines Streifens.
- Verzauberter goldener Apfel, Verzauberungsbuch, Erfahrungsfläschchen, Netherstern und
  Enderkristall glitzern wie im Spiel.
- Nach einem neuen `npm run bilder` lädt der Browser die neuen Bilder von selbst (kein Neustart nötig).

## Fenster und Menüs im Inventar (November 2026)

- **Offene Fenster im Dashboard**: Öffnet ein Account im Spiel ein Fenster – eine Kiste, einen
  Ofen oder ein Menü eines Plugins nach einem Befehl –, zeigt das Inventar-Widget dieses Fenster
  wie im Spiel: oben der Inhalt (passendes Raster für Kisten, Trichter, Werkbank, Ofen, Amboss …),
  darunter das eigene Inventar, dazu das Item, das gerade „an der Maus“ hängt.
- Fenstertitel, Item-Namen und **Beschreibungen (Lore)** in den Farben aus dem Spiel; Zeichen
  eigener Menü-Grafiken aus Ressourcenpaketen werden ausgeblendet.
- **Klicken**: mit der Maus direkt Links- und Rechtsklick; am Handy Item antippen und dann
  „Linksklick“, „Rechtsklick“ oder „Abbrechen“. Klick außerhalb („Wegwerfen“) mit Nachfrage.
- **Schließen** mit dem Knopf oder der Esc-Taste. Klicks und Schließen stehen im Protokoll;
  es darf, wer den Account steuern darf.

## Inventar: Verzauberungen, leere Hand, Essen (November 2026)

- **Verzauberungen** werden in allen Minecraft-Versionen erkannt (ab 1.20.5 standen sie nicht
  mehr da, wo sie vorher waren) – auch auf verzauberten Büchern; Anzeige wie im Spiel
  („Schärfe V“, „Reparatur“), beim Drüberfahren und in den Details, Flüche in Rot.
- **Leere Hand**: Klick auf einen leeren Platz der Schnellleiste nimmt ihn in die Hand;
  die Plätze sind nummeriert.
- **Essen und Trinken**: Knopf „Essen“/„Trinken“ bei essbaren Items (legt es in die Hand und
  isst es auf) und als Schnellknopf, wenn Essen in der Hand ist. Satt → verständliche Meldung
  (goldene Äpfel, Tränke, Milch gehen immer).
- **Rechtsklick gedrückt halten** benutzt das Item wie im Spiel (Essen, Trinken, Bogen spannen,
  Schild heben), Loslassen beendet es.

## Inventar und Bewegung (November 2026)

- **Steuerung in zwei Widgets**: „Bewegung“ und „Inventar“, beide immer für denselben Account.
- **Boot fahren**: Sitzt der Account im Boot, fährt W/S und lenkt A/D. Die Bootsfahrt wird wie
  im Spiel nachgerechnet (Wasser, Eis, Land; Halt an Blöcken; Korrekturen vom Server werden
  übernommen). Server mit strengem Anti-Cheat können das als Schummeln werten.
- **Inventar**: Rüstung, Zweithand, Inventar, Schnellleiste und Handwerksfeld mit Anzahl,
  Haltbarkeit, Verzauberung und eigenem Namen; verschieben (Klick oder Ziehen), stapeln,
  „In die Hand“, 1/alle droppen (mit Nachfrage bei Stapeln und besonderen Items), Rezeptliste
  zum Craften (3x3 mit Werkbank in Reichweite). Droppen und Craften stehen im Protokoll.
- **Echte Item-Bilder und deutsche Namen** optional mit `npm run bilder` (lädt sie mit
  EULA-Bestätigung direkt von Mojang nach `item-icons/`, bleibt lokal); sonst eigene Symbole.
- Behoben: „Drop“ in der alten Steuerung hat nie geantwortet (mineflayer arbeitet mit Promises).

## Chat in Farben, Statusleiste pro Server (November 2026)

- **Chat im Dashboard in den Farben wie in Minecraft**: Ränge, Namen und farbige Nachrichten
  (auch Hex-Farben und §-Codes von Plugins), fett/kursiv/unterstrichen. Sehr dunkle bzw. sehr
  helle Farben werden nur so weit angepasst, dass sie auf dem Chat-Hintergrund lesbar bleiben
  (auch im hellen Farbschema). Suche, Export, Discord-Chat und Erweiterungen bekommen weiter
  reinen Text.
- **Kopf des Dashboards**: „Hauptserver“ statt „Zielserver“; bei mehreren Servern eine Anzeige
  „online / gesamt“ pro Server und die Zahl der Accounts insgesamt.

## Mehrere Server (November 2026)

Ein Account kann jetzt **optional** zusätzlich auf weiteren Servern online sein. Wer das nicht
nutzt, merkt fast nichts: Alle Accounts laufen nach dem Update unverändert auf dem
Standardserver weiter, ohne Neueinrichtung und ohne neuen Microsoft-Login.

### Neu

- **Verwaltung → Server**: weitere Server anlegen, ändern, löschen (Owner und Admin) – Name,
  Kürzel für Discord, Adresse, Java- und/oder Bedrock-Port, Auto-Chat-Vorlage. Der
  Standardserver kommt weiter aus der `.env`.
- **Dashboard**: „+ Server“ beim Account, eine Zeile pro weiterem Server (Status, Start/Stop,
  Online-Zeit, ★, 🔔, eigener Auto-Chat, ✕), Chat-Umschalter pro Server, Steuerung über
  weitere Server.
- **Discord**: `Name@kürzel` bzw. `Name@alle` bei `!start`, `!stop`, `!mc`, `!primary`;
  `!add Name@kürzel` schickt einen bestehenden Account zusätzlich auf einen Server; `!list`
  zeigt die weiteren Server; Meldungen und Knöpfe nennen den Server.
- **Pro Verbindung**: Status, „schon mal drin“ (kein Auto-Chat beim allerersten Join),
  Auto-Chat, Glocke, Online-Zeit, Reconnect. **Pro Server**: Chat und Chat-Quelle,
  Kick-Sammelmeldungen, „Alle offline/online“, Bedrock-Pause, NetherNet/RakNet-Erkennung.
- **Microsoft-Login pro Account**: Code-Zähler und Pause gelten für alle Verbindungen eines
  Accounts; solange ein Code offen ist, warten die anderen Verbindungen (nie zwei Logins für
  denselben Login-Cache gleichzeitig). Die Warteschlange bleibt eine für alle Server.
- **Schalter** in der `.env`: `MULTI_SERVER_JAVA` (Standard an), `MULTI_SERVER_BEDROCK`
  (Standard aus), `MULTI_SERVER_BEDROCK_MAX` (Standard 2).
- **Tageszusammenfassung** mit eigenem Abschnitt pro weiterem Server.
- **Protokoll**: Server und Verbindungen anlegen/ändern/entfernen, alle Aktionen mit dem
  Server im Ziel (z.B. `NilsMovie@lobby`).
- **Erweiterungen**: Schnittstelle unverändert; neu sind ein optionaler Server bei
  `sendChatMessage(name, text, server)` und `isAccountOnline(name, server)`, `getServers()`
  und das Feld `server` bei `onChat` (kommt weiterhin nur vom Standardserver).
- **Tests**: `npm test` (21 Szenarien, nachgebaute Bots, nichts wird nach außen verbunden).

### Behoben

- **Server mit eigenem Ressourcenpaket** (Java): Accounts flogen nach wenigen Sekunden mit
  „An internal error occurred in your connection.“ raus, weil mineflayer das Paket während der
  Anmeldung nicht beantwortet hat. mineflayer ist jetzt auf 4.39 aktualisiert (beantwortet es
  dort selbst und schickt in dieser Phase keine Bewegungspakete mehr); kommt ein Paket später im
  Spiel, nimmt der Manager es an. Heruntergeladen wird nichts – ein AFK-Bot braucht keine
  Texturen. Nach dem Update ist `npm install` nötig.

- **Gestoppt bleibt gestoppt**: Accounts (und Verbindungen zu weiteren Servern), die vorher
  gestoppt waren – per Stop, `!stop`, „Alle stoppen“, „anderswo eingeloggt“ oder neu angelegt
  und noch nicht gestartet –, startet ein Neustart des Managers nicht mehr. Sie bleiben aus, bis
  jemand auf Start drückt. Gespeichert als `"stopped": true` in `accounts.json` bzw.
  `verbindungen.json` (ältere Versionen ignorieren das). Beim ersten Neustart nach dem Update
  starten noch alle, weil es den Merker vorher nicht gab.

- **Tageszusammenfassung übersteht Neustarts**: Die Online-Zeiten von heute stehen jede Minute
  in `statistik.json`; nach einem Neustart am selben Tag zählen sie weiter (die Zeit, in der der
  Manager aus war, zählt nicht). War der Manager um Mitternacht aus, wird die Zusammenfassung
  des Vortags beim Start nachgeholt. Ein Neustart kurz nach Mitternacht schickt sie auch nicht
  mehr doppelt.

### Behoben (schon vor dieser Version)

- Ein im Dashboard oder per `!stop` gestoppter Account zählte in der Online-Zeit weiter, bis er
  wieder gestartet wurde – die Tageszusammenfassung war für gestoppte Accounts zu hoch.

### Geändert

- **„Alle Accounts wieder online“ ist ruhiger**: Die Meldung kommt nur nach einem echten
  Ausfall (nach „Alle offline“, einem Massen-Kick, dem Start des Managers oder wenn ein
  Account länger als `DISCORD_ALL_ONLINE_AFTER_MIN` Minuten weg war, Standard 10). Ein
  einzelner Account, der kurz rausfliegt, löst keine Meldung mehr aus.
- **Kein fest eingebauter Server mehr**: Ohne `MC_SERVER_HOST` in der `.env` startet kein
  Account (Meldung in Log, Dashboard und Discord). In der `.env.example` steht weiter
  `clashsmp.de`.
- „Alle starten/stoppen“ und `!start all`/`!stop all` gelten für alle Server.
- Umbenennen geht nur, wenn der Account auf allen Servern gestoppt ist.
- `!list` markiert jetzt die tatsächliche Chat-Quelle (vorher immer den ersten Account).
- Die Seite „Benutzerverwaltung“ heißt jetzt „Verwaltung“.

### Dateien

- Neu (bleiben lokal, nie im Repository): `servers.json`, `verbindungen.json` (jeweils mit
  `.backup.json`) und einmalig `accounts.vor-mehrserver.json` – eine unveränderte Kopie der
  `accounts.json` vom ersten Start dieser Version.
- `accounts.json` behält ihr Format. Ältere Versionen ignorieren die neuen Dateien.

### Update

```bash
cd ~/afk-manager
grep MC_SERVER_HOST .env     # muss eine Adresse zeigen, z.B. MC_SERVER_HOST=clashsmp.de
git pull
npm install                  # nötig: neue mineflayer-Version
sudo systemctl restart afk-manager
```

Die Warnungen „EBADENGINE … required: { node: '>=24' }“ bei `npm install` (bedrock-protocol,
nethernet …) gab es schon vorher, sie sind harmlos.

### Zurück zur Version davor

```bash
cd ~/afk-manager
git log --oneline            # die Version vor "Mehrere Server" heraussuchen
git checkout <nummer>
npm install                  # passende Paketversionen dieser Version
sudo systemctl restart afk-manager
```

Die Accounts laufen dann wieder nur auf dem Standardserver, ohne neuen Login.
`servers.json` und `verbindungen.json` bleiben liegen und werden beim nächsten Update wieder
benutzt.
