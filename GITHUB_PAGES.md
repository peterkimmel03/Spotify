# SpotyJam ohne Website-Anmeldung auf GitHub Pages

Die GitHub-Pages-Adresse dieses Projekts ist:

`https://peterkimmel03.github.io/Spotify/`

GitHub Pages veröffentlicht den Inhalt des Repository-Ordners `main` direkt. Die Anmeldung lässt sich über einen einzigen Schalter in `supabase-config.js` ein- oder ausschalten:

```js
authRequired: false
```

- `false`: Die Website startet ohne SpotyJam-E-Mail-Anmeldung.
- `true`: Die Supabase-Anmeldung ist eingeschaltet. Das ist der Standard, wenn die Zeile fehlt.

## Anmeldung auf GitHub Pages ausschalten

1. Öffne im Repository `peterkimmel03/Spotify` die Datei `supabase-config.js`.
2. Klicke auf das Stiftsymbol **Edit this file**.
3. Setze `authRequired` in `window.SPOTYJAM_SUPABASE_CONFIG` auf `false`. Achte darauf, dass nach dem vorherigen `anonKey`-Eintrag ein Komma steht:

   ```js
   window.SPOTYJAM_SUPABASE_CONFIG = {
     url: 'DEINE-BISHERIGE-SUPABASE-PROJECT-URL',
     anonKey: 'DEIN-BISHERIGER-PUBLISHABLE-ODER-ANON-KEY',
     authRequired: false
   };
   ```

   Die bereits vorhandene URL und den Schlüssel unverändert lassen. Keine Secret- oder Service-Role-Keys eintragen.
4. Klicke **Commit changes**. GitHub Pages veröffentlicht die Änderung automatisch. Warte kurz und öffne danach die Adresse oben neu. Falls noch die alte Version erscheint, lade mit `Strg+F5` neu.

Zum Wiedereinschalten der Anmeldung ändere `false` wieder zu `true` und committe die Änderung.

## Spotify-Fehler „redirect_uri stimmt nicht überein“

SpotyJam sendet beim Spotify-Login diese Redirect URI:

`https://peterkimmel03.github.io/Spotify/index.html`

Diese Adresse muss **du als Besitzer der Spotify-App** in genau der Spotify Developer App eintragen, deren Client ID in SpotyJam verwendet wird (`6820409f71914127b9b4137c3c555e6c`). Dein Freund muss keine eigene Redirect URI in seinem Spotify-Konto eintragen.

1. Öffne [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) und wähle deine SpotyJam-App mit der oben genannten Client ID.
2. Öffne **Settings** und gehe zum Feld **Redirect URIs**.
3. Füge exakt `https://peterkimmel03.github.io/Spotify/index.html` hinzu und klicke **Save**.
4. Lass andere Redirect URIs, die du noch verwendest, stehen. Die neue GitHub-Pages-Adresse kommt als zusätzlicher Eintrag hinzu.
5. Lade `https://peterkimmel03.github.io/Spotify/` neu und verbinde Spotify erneut.

Der Eintrag muss exakt übereinstimmen: HTTPS, Groß-/Kleinschreibung und `/Spotify/index.html`. Kein abschließender Slash, keine Query-Parameter und nicht nur die Domain oder `/Spotify/`. Die GitHub-Pages-Unterpfad-Weiterleitung ist bereits im aktuellen App-Code berücksichtigt.

## Was der anmeldefreie Modus bedeutet

- Die App speichert Playlists und Einstellungen im Browser des jeweiligen Besuchers. Diese lokalen Daten werden nicht automatisch zwischen Geräten oder Personen geteilt.
- Die Anmeldung ist die Voraussetzung für die gemeinsame Supabase-Bibliothek und den Cloud-Speicher eigener Audiodateien. Beim Ausschalten der Anmeldung wird Supabase nicht verwendet.
- Die vorhandenen Spotify-Playlistdaten sind weiterhin in der App enthalten. Spotify-Verbindung und Wiedergabe sind davon unabhängig.
- Ein älterer oder unvollständiger, im Browser gespeicherter Stand der Spotify-Playlist wird beim Laden auf den aktuellen Katalog mit 161 Titeln aktualisiert.
- Die Website selbst ist öffentlich. Jeder, der den Link kennt, kann sie öffnen und seine eigene lokale Bibliothek verwenden.

Die GitHub-Pages-Website verwendet die Dateien im Repository-Hauptordner. Die separate `public/supabase-config.js` für Firebase Hosting wird durch diese Einstellung nicht geändert.
