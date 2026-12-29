# patagonien

Interaktive Karte «Im Wilden Süden 2026»: 4.626 km Patagonien und Feuerland auf drei BMW GS.

- Freier Zugang: https://martinjutzmju.github.io/patagonien/ (nur ansehen)
- Admin: https://martinjutzmju.github.io/patagonien/admin.html (Passwort)

## Aufbau

| Datei | Inhalt |
|---|---|
| `index.html` | Motor: Karte, Etappen, Storys, Galerie, Spiel, Reisepass (ohne Reiseinhalte) |
| `trip/trip.js` | Reise: Konfiguration `TRIP` (Titel, Repo, Personen, Kartenausschnitt, Funktionen) und alle Inhalte (Etappen, Route, Storys, Seen, Gletscher …) |
| `engine.txt` | Liste der Motor-Dateien, die andere Reisen übernehmen |
| `admin.html` | Einstieg in den Admin-Bereich, leitet auf `./?admin` |
| `admin/admin.js` | Admin: Anmeldung, Fotos hochladen, Löschanträge, Kosten; nur im Admin-Modus geladen |
| `img/` | Fotos und `img/manifest.json` (Titel, Region, Standort, Favorit, verdeckt) |
| `data/admin.enc.json` | Kosten und GitHub-Token, verschlüsselt |

## Motor und weitere Reisen

Dieses Repo ist der Motor für alle Reise-Seiten. `index.html`, `admin.html` und `admin/admin.js` (Liste in `engine.txt`) enthalten keine Reiseinhalte; alles, was zu Patagonien gehört, steht in `trip/trip.js`, `img/` und `data/`.

Weitere Reisen nutzen denselben Motor:

- **frankreich** (https://martinjutzmju.github.io/frankreich/): eigenes `trip/trip.js`, eigene Fotos, eigener Admin. Eine GitHub Action dort (`.github/workflows/motor-sync.yml`) holt alle 15 Minuten die Motor-Dateien aus diesem Repo und veröffentlicht sie.

Verbesserungen am Motor daher immer hier machen; in den anderen Repos werden die Motor-Dateien überschrieben. Neue Funktionen, die nur eine Reise braucht, über `TRIP.features` oder über Daten in `trip/trip.js` schalten, damit die anderen Reisen weiterlaufen. Fehlt einer Reise eine Datenart (z. B. Gletscher), definiert ihr `trip/trip.js` die Konstante leer.

## Admin-Bereich

Nur der Admin kann Fotos hochladen, kuratieren und die Kosten sehen. Der freie Zugang hat keine Bedienelemente zum Ändern.

GitHub Pages ist statisch und das Repo öffentlich. Deshalb liegen die Kosten und der GitHub-Token nur verschlüsselt im Repo (AES-256-GCM, Schlüssel aus dem Passwort per PBKDF2-SHA256 mit 600 000 Runden). Ohne Passwort lässt sich nichts lesen und nichts schreiben. Wer die Datei kopiert, kann das Passwort nur durch Raten finden. Darum ein langes Passwort wählen (mindestens 12 Zeichen, besser eine Passphrase).

**Ersteinrichtung** (einmal): `admin.html` öffnen, Passwort festlegen und einen GitHub-Token einfügen:

1. GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token.
2. Repository access: Only select repositories → `patagonien`.
3. Permissions → Repository → Contents: Read and write. Sonst nichts.
4. Ablaufdatum setzen. Läuft der Token ab, im Admin unter 🔐 einen neuen eintragen.

**Fotos:** 📷 Fotos verwalten → «+ Fotos wählen» → im Kuratier-Modus Titel, Region und «verdeckt» setzen → «⬆ Veröffentlichen». Die Fotos werden auf 2400 px verkleinert und neu kodiert (ohne EXIF- und GPS-Daten) und mit dem Manifest als ein Commit auf `main` geschrieben. Öffentlich sichtbar nach etwa 1–2 Minuten. Aufnahmedatum und GPS werden vorher aus dem JPEG gelesen: Das Foto kommt so zum richtigen Tag und Ort; veröffentlicht werden nur Datum, Uhrzeit und die auf rund 100 m gerundete Position. Zugang aus der Fotogalerie und der Einzelansicht über «🔐 Admin-Zugang».

**Löschantrag:** In der Einzelansicht eines Fotos 🗑 (oder im Kuratier-Modus) → Name und Grund → «Löschantrag stellen». Anträge liegen verschlüsselt im Bündel und sind öffentlich nicht sichtbar. Unter 🗑 Löschanträge im Foto-Studio: «Ablehnen» oder «Foto löschen». Löschen entfernt Foto, Vorschaubild, Manifest-Eintrag und Antrag als ein Commit.

**Restaurants und Stationen:** Im Admin bei jedem Tag unter «🍽️ Essen & Stationen» → «+ Vorschlag». Art wählen: Mittagessen, Abendessen, Café, Bar, Divebar (z. B. «Chez Mike») oder Station. Dazu Name, Ort, Zeit, Position, Link, Notiz und Status (Vorschlag, reserviert, besucht, verworfen). «📍 Suchen» sucht die Position über OpenStreetMap; ein Google-Maps-Link oder «Breite, Länge» geht auch. Gespeichert wird öffentlich in `data/lokale.json` als ein Commit. Die Vorschläge erscheinen beim Tag, als Pins im Filter «Kulinarik» und in einer Story mit `showLokale: true`. Bearbeiten und Entfernen über den Eintrag.

**Kosten und Kostenteilung:** 💰 Kosten öffnet eine schlichte Kostenteilung nach dem Muster gängiger Apps. «Übersicht» zeigt den Saldo jeder Person (grün bekommt Geld, rot schuldet) und «Abrechnen» mit möglichst wenigen Zahlungen («Bezahlt» bucht die Zahlung); «mehr» öffnet Zusammenfassung, Gesamtkosten (Summe, pro Person, pro km, pro Tag, nach Tag), Personen, Wechselkurse (mit «Kurse der EZB holen») und Daten (Export CSV/JSON, Import aus Splid). «Ausgaben» listet alles nach Datum. «+» erfasst eine neue Ausgabe (Titel, Betrag, Währung, Von, Für: gleich, nach Anteilen oder nach Beträgen, Datum; unter «mehr» Kategorie, Tag, Lokal, Hotel, Anreise, Ort und Position), eine Zahlung oder eine Person. «Gemeinsame Kasse» als Zahler zählt zu den Kosten, nicht zum Ausgleich. **Währungen:** Unter «mehr» → «Abrechnung» die Abrechnungswährung wählen (Standard CHF, `TRIP.abrechnung`); Salden, Summen, Zahlungen und Exporte laufen in dieser Währung. Jede Ausgabe kann eine andere Währung haben: Die Auswahl zeigt zuerst die Währungen dieser Reise (nach Anzahl Ausgaben), dann die häufigsten (EUR, USD, GBP, CHF, JPY, CAD, AUD, CNY), dann alle übrigen EZB-Währungen; Währungen ohne EZB-Kurs (z. B. CLP, ARS) mit eigenem Kurs. Beim Öffnen holt das Tool einmal je Sitzung die Tageskurse der EZB; der Kurs wird bei der Ausgabe festgehalten und lässt sich dort überschreiben, spätere Kurse verschieben alte Salden nicht. Ausgaben aus einem Lokal, einem Tag, einem Hotel oder einem Abschnitt der Anreise werden vorbelegt und erscheinen dort; im Admin zeigt der Filter «Kosten» sie auf der Karte. Jede Änderung wird nach einer kurzen Pause automatisch verschlüsselt gespeichert (`data/admin.enc.json`, Commit über den GitHub-Token).

**Import aus Splid:** In Splid «Zusammenfassung» als Excel exportieren, im Admin unter 💰 → «mehr» → «Import aus Splid» wählen. Die Datei wird nur im Browser gelesen und nicht hochgeladen; übernommen wird sie verschlüsselt ins Bündel. Pro Ausgabe kommt der Kurs aus den CHF-Spalten der Datei, darum stimmen Salden und Summe genau mit Splid überein. Namen werden auf die Mitreisenden mit gleichem Vornamen abgebildet, die Kategorie aus dem Titel geschätzt, der Tag aus dem Datum. Ein erneuter Import ersetzt den vorherigen. Hintergrund: [Marktanalyse Kostenteilungs-Apps](docs/Marktanalyse_Kostenteilung.md). **Import Kostenliste (CSV):** 💰 → «mehr» → «Import Kostenliste (CSV)» mit den Spalten Kategorie, Position, Anbieter / Ort, Zeitraum / Datum, Beleg / Referenz, Betrag, Währung, Personen, Status, Bemerkungen. In der Vorschau wählen, wem persönliche Kosten gehören (Personen = 1) und wer gemeinsame bezahlt hat, und pro Zeile «nur …» oder «alle». Abgewählt sind Zeilen «zu prüfen», «Guthaben», «erlassen», «nicht belegt», Beträge ≤ 0 und mögliche Doppelungen mit bestehenden Ausgaben (gleiches Stichwort, ±3 Tage; der vorhandene Eintrag wird angezeigt). Hotels werden über den Namen mit dem Aufenthalt verknüpft, Flüge mit dem ersten Flug im Reiter Anreise. Beleg und Bemerkung bleiben als Notiz verschlüsselt; ein erneuter Import ersetzt den vorherigen.

**Anreise** (nur Reisen mit `TRIP.features.anreise`): Reiter «Anreise» mit Abschnitten für Zug, Flug, Bus, Fähre oder Mietauto (Hinreise, unterwegs, Rückreise), öffentlich in `data/anreise.json`. Der freie Zugang zeigt nur die eingetragenen Abschnitte mit Zeiten, Nummer, Anbieter, Status und Notiz, ohne Buchungslinks. Im Admin «+ Abschnitt» bzw. ✎; pro Abschnitt eine Auswahl der Buchungsseiten: Zug SBB, TGV Lyria, SNCF Connect, Deutsche Bahn, Trainline, Omio; Flug SWISS, Edelweiss, Google Flights, Skyscanner, Kayak, LATAM, Omio; Bus FlixBus; Fähre Direct Ferries; Mietauto Rentalcars, Sixt, Europcar, Hertz, Google Maps. Mit ↗ markierte Seiten öffnen die Suche mit Orten und Datum (Skyscanner und Kayak brauchen die Flughafencodes), die übrigen ihre Startseite. Die gewählte Seite wird beim Abschnitt gespeichert; der Buchungslink bleibt im Admin. «💰 Kosten» verknüpft die Ausgabe mit dem Abschnitt. Auf der Karte erscheint die Anreise in eigenem Stil in Violett: Flüge als gestrichelte Bögen (lange Strecken auf dem Grosskreis, Zwischenhalte über `via`), Zug als Schiene mit Schwellen, Bus gepunktet, Fähre gestrichelt, Mietauto als Pin; Pins an Abfahrt und Ankunft, das Verkehrsmittel in der Mitte, ein Klick öffnet den Abschnitt. Der Filter «Anreise» zoomt auf alle Abschnitte. Die Orte (`vonCoords`, `nachCoords`) sucht der Admin beim Speichern über OpenStreetMap, Flüge über den IATA-Code.

**Hotels** (nur Reisen mit `TRIP.features.hotels`): Suchen, Buchen und Rahmenbedingungen nur im Admin. Dort listet der Reiter «Hotels» alle Übernachtungen aus den Etappen («Übernachtung in X»), gleiche Orte hintereinander als ein Aufenthalt. Die Rahmenbedingungen (Erwachsene, Zimmer oder Einzelzimmer, Frühstück, Sterne, Mindestbewertung, kostenlos stornierbar, Parkplatz, Art, Preis bis) gehen mit Ort und Daten als Link an Booking.com und werden mit «Als Standard speichern» festgehalten. Pro Aufenthalt trägt der Admin Hotel, Link, Status (offen, Option, gebucht) und Notiz ein (`data/hotels.json`, ohne Preise). Der freie Zugang zeigt alle Übernachtungsorte ohne Bearbeitung und ohne Buchungssuche; wo noch kein Hotel festgelegt ist, stehen Ort, Daten und «Nicht gebucht». Die Booking-Filtercodes (`nflt`) sind nicht offiziell dokumentiert und können sich ändern. Die Hotel-Karte zeigt öffentlich Bilder, Name, Sterne, Art, Adresse, Ausstattung, Beschreibung und Links (Webseite, «Bilder & Bewertungen auf Booking», Karte, Telefon). Bilder: festgelegte Fotos aus der Galerie oder eigene Uploads (`img/hotels/`, ohne GPS-Daten), sonst automatisch eure Fotos bis 150 m vom Hotel während des Aufenthalts. Im Editor füllt «🔎 OSM» Adresse, Webseite, Telefon, Sterne und Position aus OpenStreetMap (© OpenStreetMap-Mitwirkende, ODbL; Quelle wird angezeigt). Bilder und Texte von Booking oder Hotel-Webseiten werden nicht kopiert (Urheberrecht); dafür gibt es die Links.

**Reise planen (KI, nur Admin):** Der Filter «🧭 Planung» öffnet den Planer. Unter «1 · Wunsch» die Reise beschreiben: Reiseart (Rundreise, One-Way, Sternfahrt), Verkehrsmittel (Motorrad, Auto, Wohnmobil, Velo, E-Bike, zu Fuss, Zug & ÖV), Start und Ziel, Beginn, Tage, km pro Tag, Tempo, Personen, Ziele und Regionen, Aktivitäten, Attraktionen, Unterkunft und weitere Wünsche. «✨ Vorschlag erstellen» schickt den Wunsch an Claude (Modell Claude Opus 5.5, strukturierte Antwort mit Tagen, Tageszielen, Zwischenzielen und Koordinaten); dafür braucht es einen eigenen API-Schlüssel aus der Claude Console, der verschlüsselt im Admin-Bündel liegt und nur vom eigenen Browser direkt an die Claude-API geht (etwa 0.20–1 USD pro Vorschlag). Unter «2 · Vorschlag» lässt sich jeder Tag bearbeiten: Titel und Notiz, Zwischenziele per Suche (🔎) oder Klick auf die Karte (📍) hinzufügen, verschieben (↑ ↓) und entfernen, Tagesziel ändern, Tage einfügen oder entfernen, Start ändern. Ein neues Zwischenziel kommt dorthin, wo der Umweg am kleinsten ist. Nach jeder Änderung rechnet der Planer die betroffenen Tagesrouten neu (OSRM auf routing.openstreetmap.de, © OpenStreetMap-Mitwirkende; Motorrad und Wohnmobil mit dem Autoprofil, Zug & ÖV als Luftlinie). Auf der Karte erscheint jeder Tag in eigener Farbe mit nummeriertem Tagesziel, nur im Filter «Planung»; «Zurück» und «Weiter» blättern durch die Tage, «⇩ GPX» exportiert Wegpunkte und Routen. Der Plan bleibt verschlüsselt im Bündel und erscheint nicht öffentlich.

Passwort vergessen: Die Kosten sind dann nicht mehr lesbar. `data/admin.enc.json` löschen und neu einrichten.

## Route

Der Strassenverlauf je Etappe ist in `index.html` (`ROUTE_GEOMETRY`) fest gespeichert, einmal berechnet mit OSRM auf OpenStreetMap-Daten. Jede Etappe ist in Abschnitte nach Belag geteilt (Asphalt, Ripio, Fähre), der Belag stammt aus dem OSM-Tag `surface` der befahrenen Wege (Stand 12.2026). Der Ripio-Anteil je Etappe (`ripioPct`) ist daraus gerechnet. Die Etappen laufen von Hotel zu Hotel nach dem Roadbook, ergänzt um die Foto-GPS-Punkte (Los Alerces an Tag 3, Puerto Cisnes an Tag 5, Tag 7 statt Ruhetag bis Patagonia Acres). Tag 17 ist der Big Loop Cerro Castillo – Y-150 – Lago Pehoé – Y-290 – Puerto Natales. Kartenkacheln: Esri Canvas, ohne API-Key.

## Fremde Bilder und Daten

- `img/signs/CL_*.svg`, `img/signs/AR_*.svg`: offizielle Warnzeichen Chiles und Argentiniens, gemeinfrei, von Wikimedia Commons.
- `img/signs/Guanako_Payunia_Matito.jpg`: Foto von Matito, [CC BY-SA 2.0](https://creativecommons.org/licenses/by-sa/2.0/), [Quelle](https://commons.wikimedia.org/wiki/File:This_be_guanaco_country.jpg).
- `img/signs/Guanako_Payunia_marssipa.jpg`: Foto von marssipa, [CC BY-SA 2.0](https://creativecommons.org/licenses/by-sa/2.0/), [Quelle](https://commons.wikimedia.org/wiki/File:Payunia_-_IMG_1584.jpg).
- Eisausdehnung in Storyline 14: PATICE (Davies et al. 2020), [CC BY-NC 3.0](https://creativecommons.org/licenses/by-nc/3.0/), [Datensatz](https://data.mendeley.com/datasets/rjnw46vbdw/2), vereinfacht.
- Umrisse von Seen, Parks und Gletschern: © OpenStreetMap-Mitwirkende, [ODbL](https://opendatacommons.org/licenses/odbl/).
