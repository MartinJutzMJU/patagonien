# Marktanalyse Kostenteilungs-Apps für Reisen

Stand: 29.12.2026. Quellen sind öffentliche Webseiten, App-Store-Einträge und GitHub. Eigene technische Prüfungen sind als «Test 29.12.2026» gekennzeichnet. Was sich nicht belegen liess, ist als *unbestätigt* markiert. Preise sind regionale App-Store-Preise und können abweichen. Bewertungen stammen aus dem Apple App Store (Land in Klammern), Google Play wurde nicht ausgewertet.

## Kurzfazit

1. Die Grundfunktionen sind bei allen Tools fast gleich: Gruppe, Ausgabe mit Zahler und Begünstigten, ungleiche Anteile, mehrere Währungen und ein Ausgleichsvorschlag mit möglichst wenigen Überweisungen. Unterschiede gibt es bei Preis, Registrierung und Export.
2. Splitwise ist am bekanntesten, begrenzt aber die Gratisversion auf 4 neue Ausgaben pro Tag. Währungsumrechnung und Belegscan gibt es nur mit Pro. Splid, Tricount, Kittysplit und Spliit sind für Reisegruppen günstiger oder ganz gratis.
3. Die Ausgabe mit einem Ort zu verknüpfen (Ort, GPS, Karte), bietet keines der grossen Tools in seinen Store-Beschreibungen an. Das gibt es nur bei Nischen-Apps. Für eine Verknüpfung mit Kulinarik, Anreise und Ort braucht es also eine eigene Lösung.
4. Eine öffentliche API, die eine statische Webseite (GitHub Pages, ohne Server) direkt aus dem Browser nutzen kann, gibt es kaum. Settle Up (Firebase) ist der einzige brauchbare Kandidat, braucht aber eine Anmeldung und einen freigegebenen Live-Schlüssel. Splitwise blockiert Browser-Aufrufe von fremden Seiten (kein CORS, Test 29.12.2026) und erlaubt nur nichtkommerzielle Nutzung.
5. Empfehlung: Die Kostenteilung als eigene Funktion in die Webseite einbauen. Den Austausch über Dateien lösen: CSV/JSON ausgeben (später auch einlesen: Splitwise-, Spliit- und Cospend-Format). Wechselkurse kommen aus einer CORS-fähigen Quelle wie Frankfurter (EZB-Kurse).

## Vergleichstabelle

| Tool | Anbieter / Land | Plattformen | Preis | Registrierung | Mehrwährung | Ungleiche Aufteilung | Ausgleich minimal | Beleg | Kategorien | Ort/GPS | Offline | Export | API | App Store |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Splid | Einzelentwickler, München (DE) | iOS, Android | gratis; Plus einmalig €3.99, «2 Gruppen» €2.99 | nein | ja, 150+ Währungen, automatisch | ja (mehrere Zahler, ungleiche Anteile) | ja | *unbestätigt* | *unbestätigt* | nein (nicht erwähnt) | ja | PDF; Excel kostenpflichtig | keine gefunden | 4.9 (DE, ca. 41 000) |
| Splitwise | Splitwise Inc., Providence (US) | iOS, Android, Web | gratis mit 4 Ausgaben/Tag und Werbung; Pro z. B. $4.99/Mt., $39.99/Jahr (US) | ja | erfassen ja, umrechnen nur Pro | ja (Anteile, Standard-Split Pro) | ja | Scan und Positionen nur Pro | ja (Diagramme Pro) | nicht als Funktion; Datenschutzlabel nennt «Location» | *unbestätigt* | CSV je Gruppe gratis; JSON-Backup nur Pro | REST v3 (OAuth/API-Key), nichtkommerziell | 4.0 (US, ca. 31 000) |
| Tricount | Tricount SA (BE), gehört bunq (NL) | iOS, Android | gratis, ohne Werbung, ohne Limits | Testen ohne Konto möglich; Konto führt zu bunq | ja, mit Umrechnung | ja | ja | Fotos, OCR-Scan (Drittquelle) | *unbestätigt* | nein (nicht erwähnt) | ja | CSV/PDF entfernt, nur über Support | keine; Import einer Splitwise-Gruppe | 4.9 (US, ca. 8000) |
| Settle Up | Step Up Labs, Inc. (Land *unbestätigt*) | iOS, Android, Web | gratis; Premium $3.99/Mt., $19.99/Jahr, Gruppe $39.99/Jahr, lebenslang $149.99 (US) | ja (Konto) | ja, Tageskurse | ja (Gewichte) | ja | nur Premium | eigene Kategorien Premium | nein (nicht erwähnt) | ja, mit Sync | CSV; Excel Premium | öffentliche API (Firebase), Live-Key nach Prüfung | 4.8 (US, ca. 1800) |
| Spliit | Open Source (MIT), Montréal (CA) | Web/PWA, selbst hostbar | gratis, Spenden | nein | ja (Originalbetrag und Kurs je Ausgabe) | ja (gleich, Anteile, Prozent, Betrag) | ja | Upload; Scan optional mit OpenAI | ja | nein (kein Feld im Datenmodell) | *unbestätigt* | CSV und JSON | kein öffentliches API; Export-Endpunkte ohne CORS | – (Web) |
| Kittysplit | Kittysplit UG, Berlin (DE) | Web, iOS, Android (seit 2025) | gratis bis 9 Personen; Super Kitty ca. €3 einmalig pro Gruppe | optional | nur mit Super Kitty, Tageskurs (swop.cx) | ja (Standardanteile Super Kitty) | ja | nur Super Kitty | *unbestätigt* | nein | *unbestätigt* | Excel (XLSX) laut Hilfe, CSV laut Werbeseite | keine erwähnt | 5.0 (US, 122) |
| Splitser (ehemals WieBetaaltWat) | Splitser B.V. (NL) | iOS, Android, Web | gratis; Premium €1.99/€9.99, werbefrei €2.99 | ja (*unbestätigt*) | ja, 150+ Währungen | ja (Betrag oder Anteil) | ja | *unbestätigt* | *unbestätigt* | nein | *unbestätigt* | CSV/PDF nur Premium | keine gefunden | 4.7 (NL, ca. 63 000) |
| Cospend (Nextcloud) | Open Source (AGPL-3.0), Nextcloud-App | Web (Nextcloud), Android-Clients | gratis, eigener Server nötig | Nextcloud-Konto oder Freigabelink | ja | ja (Gewichte) | ja | *unbestätigt* | ja | *unbestätigt* | *unbestätigt* | CSV (IHateMoney/Splitwise-kompatibel) | REST, als OpenAPI dokumentiert | – |
| SplitPro | Open Source (MIT), selbst hostbar | Web/PWA | gratis | ja (Magic Link, Google, OIDC) | ja, mit Umrechnung | ja (gleich, Prozent, Anteil, genau, Anpassung) | *unbestätigt* | Anhänge | *unbestätigt* | *unbestätigt* | *unbestätigt* | *unbestätigt* | `docs/API.md` (Inhalt nicht geprüft) | – |

## Steckbriefe

### Splid
- **Anbieter:** Einzelentwickler in München, seit 2015 [1][2].
- **Plattformen:** iOS und Android, keine Web-Version [2][3]. Kittysplit nennt das als Unterschied, Quelle ist ein Konkurrent.
- **Preis:** Kern gratis. In-App-Käufe «Splid Plus» €3.99 und «2 Gruppen» €2.99 (DE). Excel-Export kostenpflichtig [1].
- **Funktionen:** Gruppen online teilen ohne Anmeldung, funktioniert offline, über 150 Währungen mit automatischer Umrechnung, mehrere Zahler und ungleiche Anteile, minimale Rückzahlungswege, Gesamtübersicht, Zusammenfassung als PDF oder Excel [1].
- **Datenschutz:** Laut App-Store-Label sind Analysedaten (Geräte-ID, Interaktion, Absturzdaten) und Inhalte (Fotos, Finanzinfos) mit der Person verknüpft. Ob getrackt wird, steht nicht da [1]. Backend auf AWS/Heroku, Region *unbestätigt* [2]. Die Datenschutzerklärung war nicht abrufbar (404 unter /datenschutz).
- **Bewertung:** 4.9 bei ca. 41 000 Bewertungen (App Store DE) [1].

### Splitwise
- **Anbieter:** Splitwise Inc., Providence, RI (USA). EU-Vertreter über Prighter [4].
- **Preis:** Gratis-Nutzer können bis zu 4 Ausgaben pro Tag erfassen [5]. Pro z. B. $4.99/Monat oder $39.99/Jahr, je nach Land unterschiedlich [6]. Die Splitwise Card umgeht das Limit [5].
- **Pro-Funktionen:** unbegrenzte Ausgaben, Transaktionsimport (nur einzelne Länder), Suche, Währungsumrechnung, Belegscan mit Positionen, Kategorien-Diagramme, Standard-Split, werbefrei [5][7].
- **Export:** CSV je Gruppe oder Freund auf Web und Mobile («Export as spreadsheet»). Vollständiges JSON-Backup nur mit Pro im Web [8].
- **API:** REST v3 mit OAuth oder API-Key; Endpunkte `get_expenses` und `create_expense` mit `paid_share`/`owed_share` [9]. Bedingungen: nicht kommerziell, keine Apps, die Splitwise nachbauen, Pro kann verlangt werden, Rate-Limits ohne Ankündigung änderbar [9].
- **Datenschutz:** Verarbeitung in den USA und anderen Ländern. Rechtsgrundlagen nach DSGVO genannt. Werbenetzwerke und Analyse-Anbieter erwähnt, aber nicht namentlich. Stand 30.11.2026 [4]. Das App-Store-Label nennt unter anderem Standort, Kontaktdaten und Nutzungsdaten, kein Tracking deklariert [6].
- **Bewertung:** 4.0 bei ca. 31 000 Bewertungen (US) [6].

### Tricount (bunq)
- **Anbieter:** Tricount SA, gegründet in Belgien. Übernahme durch bunq (Amsterdam) 2022 angekündigt, damals ca. 5.4 Mio. Nutzer [10][11].
- **Preis:** «Free. No ads. No limits.» [12]. Premium wurde mit der neuen App eingestellt [13].
- **Funktionen:** mehrere Währungen, offline, Zahlungsanforderungen, Ausgabenfotos, bunq-Zahlungen als Ausgaben übernehmen (ab v12.1.0, Sept. 2025), Import einer Splitwise-Gruppe [12][14]. OCR-Belegscan nennt nur eine Drittquelle [11].
- **Export:** CSV/PDF-Export und der persönliche Modus wurden entfernt. Statistiken sind angekündigt. Daten gibt es nur noch über den Support [13][14].
- **Registrierung:** Testen ohne Anmeldung ist möglich [12]. Bei der Registrierung bekommen neue Nutzer automatisch ein bunq-Konto [15].
- **Datenschutz:** Laut App-Store-Label können Kennungen zum Tracking über fremde Apps und Webseiten verwendet werden. Kontaktdaten werden auch für Werbung genutzt [14]. Hosting auf AWS, Region *unbestätigt* [11].
- **Bewertung:** 4.9 bei ca. 8000 Bewertungen (US) [14].

### Settle Up
- **Anbieter:** Step Up Labs, Inc. Sitzland nicht angegeben, *unbestätigt* [16][17].
- **Plattformen:** Android, iOS, Web (settleup.app) [16].
- **Preis (US):** Premium $3.99/Monat oder $19.99/Jahr. Gruppen-Premium $39.99/Jahr oder lebenslang $149.99. Zeitpässe von $5.99 (1 Woche) bis $29.99 (2 Monate) [18].
- **Funktionen:** viele Währungen mit Tageskursen, Gewichte, offline mit späterem Sync, CSV-Export. Premium bringt Excel-Export, Belegfotos und eigene Kategorien [18].
- **API:** Firebase Realtime Database über Firebase-SDK oder REST. Anmeldung als Settle-Up-Nutzer über Firebase Auth. Eine Sandbox ist frei, der Live-Schlüssel kommt erst nach Antrag und Prüfung. «We don't allow unbounded access via a public API.» [19]
- **Datenschutz:** Laut App-Store-Label werden Kennungen zum Tracking verwendet. Kontaktdaten werden auch für Werbung genutzt [18].
- **Bewertung:** 4.8 bei ca. 1800 Bewertungen (US) [18].

### Spliit
- **Anbieter:** Open Source (MIT), entstanden in Montréal. Hosting über Spenden finanziert (Open Collective) [20][21][22].
- **Preis:** gratis, keine Werbung, keine Bezahlversion [21][22].
- **Funktionen:** Aufteilung gleich, nach Anteilen, Prozent oder Betrag (`SplitMode` EVENLY/BY_SHARES/BY_PERCENTAGE/BY_AMOUNT). Pro Ausgabe werden Originalbetrag, Originalwährung und Kurs gespeichert. Dazu Kategorien, Notizen, wiederkehrende Ausgaben, Rückzahlungen, Belegbilder, optional Belegscan mit OpenAI, Suche, Statistik, Aktivitätsprotokoll, PWA [20][23].
- **Registrierung:** keine («No account. No limitation.») [21].
- **Ort:** Das Datenmodell der Ausgabe hat kein Ortsfeld. Die Seite sperrt sogar die Geolocation (`Permissions-Policy: geolocation=()`) [23][24].
- **Export:** CSV und JSON über `/groups/{id}/expenses/export/csv|json` [23]. Der Import aus Splitwise steht weiter nur auf der Roadmap (#22) [20][25].
- **Selbst hosten:** Next.js + PostgreSQL, Docker oder Vercel [20].

### Kittysplit
- **Anbieter:** Kittysplit UG, Berlin. Daten laut eigener Werbeseite auf EU-Servern [26][27].
- **Preis:** Gruppen bis 9 Personen gratis. Super Kitty ca. €3 einmalig pro Gruppe ($2.99 im App Store), eine Person zahlt für alle [26][27].
- **Funktionen:** Web, seit 2025 auch iOS und Android mit gleichem Funktionsumfang. Registrierung optional. Mehrwährung nur mit Super Kitty, mit Tageskurs von swop.cx, Aktualisierung alle 12 Stunden. Dazu Nur-Lese-Link und Standardanteile [28]. Belege nur mit Super Kitty [26].
- **Export:** Die Hilfe nennt Excel (XLSX), die Werbeseite nennt CSV gratis. Die Angaben widersprechen sich [26][28].
- **Datenschutz:** Laut App-Store-Label nur Nutzungs- und Diagnosedaten, nicht mit der Person verknüpft, kein Tracking [27].
- **Bewertung:** 5.0 bei 122 Bewertungen (US) [27].

### Splitser (ehemals WieBetaaltWat)
- **Anbieter:** Splitser B.V., Niederlande [29][30]. Die Zugehörigkeit zu Tikkie/ABN AMRO nennt nur eine Drittquelle, *unbestätigt*.
- **Preis:** Kern gratis. Premium €1.99 bzw. €9.99, werbefrei €2.99 (NL). Zahlungen in der App über iDEAL, Wero oder Bancontact kosten €0.35 pro Transaktion [29][30].
- **Funktionen:** 150+ Währungen, ungleiche Aufteilung nach Betrag oder Anteil, wiederkehrende Ausgaben, Erinnerungen. Mit Premium Export als CSV/PDF [29][30].
- **Datenschutz:** Laut App-Store-Label werden Nutzungsdaten zum Tracking verwendet, dazu Werbung und Analyse. Hosting auf AWS [29][30].
- **Bewertung:** 4.7 bei ca. 63 000 Bewertungen (NL) [29].

### Cospend (Nextcloud)
- **Typ:** Open-Source-App für Nextcloud (AGPL-3.0), inspiriert von IHateMoney [31].
- **Funktionen:** eigene Währungen pro Projekt, Gewichte (Gewicht 0 steht für eine Gemeinschaftskasse), Ausgleichsplan mit Rückzahlungsbuchungen, Kategorien, Freigabelinks mit optionalem Passwort, Android-Clients (MoneyBuster, Cowspent) [31].
- **Import/Export:** CSV, kompatibel mit IHateMoney- und Splitwise-Exporten [31].
- **API:** private und öffentliche API, als OpenAPI dokumentiert [31]. Ob sie aus dem Browser erreichbar ist (CORS), hängt von der Nextcloud-Instanz ab, *unbestätigt*.

### SplitPro
- **Typ:** Open-Source-Alternative zu Splitwise (MIT), selbst hostbar, gehostete Instanz unter splitpro.app [32].
- **Funktionen:** Aufteilung gleich, Prozent, Anteil, genau, mit Anpassungen. Mehrwährung mit Umrechnung, Anhänge, PWA. Anmeldung per Magic Link, Google oder OIDC [32].
- **Import:** aus Splitwise nur Freunde und Gruppen, noch keine Ausgaben [32]. API-Dokumentation in `docs/API.md`, Inhalt nicht geprüft [32].

### Randnotiz: Ort und GPS
Ausgaben mit Ort, GPS oder Karte bieten nur Nischen-Apps wie SplitterUp, Cashinator und WalleTrip an [33]. Bei Splid, Splitwise, Tricount, Settle Up, Spliit, Kittysplit und Splitser wird die Funktion in Beschreibung und Dokumentation nicht erwähnt.

## Funktionen, die eine eigene Lösung braucht

Anforderungsliste, abgeleitet aus den gemeinsamen Funktionen von Splid & Co. Muss = M, Soll = S, Kann = K. Spalte «Reise-Seite»: Stand der Umsetzung im Admin-Bereich dieser Seiten (29.12.2026).

| Nr. | Anforderung | Prio | Vorbild | Reise-Seite |
|---|---|---|---|---|
| A1 | Reise/Gruppe mit Teilnehmenden anlegen, ohne Registrierung, nur mit Namen | M | Splid, Spliit, Kittysplit | ✓ Mitreisende im Kostenbereich |
| A2 | Ausgabe erfassen: Titel, Betrag, Währung, Datum, Zahler (auch mehrere), Begünstigte | M | alle | ✓ (ein Zahler pro Ausgabe) |
| A3 | Aufteilung gleich, nach Anteilen/Gewichten, nach Prozent oder als fester Betrag | M | Spliit, Settle Up, SplitPro | ✓ gleich, Anteile, Beträge |
| A4 | Mehrwährung: Originalbetrag, Originalwährung und Kurs pro Ausgabe speichern, Gruppenwährung z. B. CHF | M | Spliit, Kittysplit, Settle Up | ✓ Kurs pro Währung, EZB-Kurse auf Knopfdruck; Kurs pro Ausgabe noch offen |
| A5 | Saldo pro Person und Ausgleichsvorschlag mit möglichst wenigen Überweisungen | M | alle | ✓ |
| A6 | Rückzahlung als eigene Buchung erfassen (erledigt markieren) | M | Spliit, Cospend | ✓ «✓ Bezahlt» |
| A7 | Kategorien (z. B. Kulinarik, Anreise, Unterkunft, Eintritte, Diverses) | M | Spliit, Cospend, Settle Up | ✓ je Reise in `trip/trip.js` |
| A8 | Verknüpfung der Ausgabe mit einem Objekt der Webseite (Restaurant, Reiseetappe wie TGV Zürich–Paris, Hotel) | M | in keinem Tool vorhanden | ✓ Lokal, Tag, Hotel |
| A9 | Ort der Ausgabe (Ortsname, Koordinaten, übernommen aus dem verknüpften Objekt) und Kartenansicht | S | nur Nischen-Apps | ✓ Filter «Kosten» auf der Karte |
| A10 | Notiz und Beleg (Foto/Link). Bei einer statischen Seite nur lokal oder als Link | S | Splid, Spliit | offen |
| A11 | Export CSV und JSON (ganze Reise) | M | Spliit, Splitwise, Cospend | ✓ |
| A12 | Import CSV/JSON (eigenes Format, dazu Splitwise-, Spliit- und Cospend-Export) | S | Cospend, Tricount (Splitwise) | offen |
| A13 | Offline nutzbar, Daten lokal im Browser (localStorage/IndexedDB) | M | Splid, Settle Up, Tricount | teilweise: Erfassen offline, Speichern braucht Netz |
| A14 | Teilen ohne Server: Datei- oder Link-Austausch | S | Splid/Kittysplit (Link-Prinzip) | über das verschlüsselte Bündel im Repo |
| A15 | Auswertung: Summe pro Kategorie, pro Person, pro Ort/Tag | S | Splitwise Pro, Tricount | ✓ |
| A16 | Suche und Filter, Änderungsprotokoll | K | Spliit, Splitwise Pro | Protokoll über die Git-Historie |
| A17 | Wiederkehrende Ausgaben | K | Spliit, Splitser | offen |
| A18 | Kein Limit, keine Werbung, kein Tracking | M | Spliit, Tricount | ✓ |

## Integration

Frage: Wie kann eine statische Webseite (GitHub Pages, ohne eigenen Server) Ausgaben übernehmen oder übergeben?

| Tool | Schnittstelle | Direkt aus dem Browser? | Weg für eine statische Seite |
|---|---|---|---|
| Splitwise | REST v3, OAuth/API-Key [9]; CSV-Export je Gruppe [8] | Nein. Der Preflight von `secure.splitwise.com/api/v3.0` liefert keine `Access-Control-Allow-Origin`-Header (Test 29.12.2026). Ein API-Key im Seitencode wäre öffentlich. Dazu kommen die Bedingungen «nicht kommerziell» und «kein Nachbau» [9] | CSV-Export hochladen und in der Seite einlesen. Eine Gegenrichtung (Ausgaben schreiben) bräuchte einen Proxy oder Server |
| Settle Up | Firebase RTDB + Firebase Auth, Sandbox und Live [19]; CSV-Export [18] | Ja, vermutlich: Firebase-JS-SDK im Browser ist möglich (abgeleitet aus der Doku, nicht ausdrücklich bestätigt). Der Live-Schlüssel braucht eine Prüfung durch den Anbieter [19] | Als einziger Kandidat für eine echte Live-Integration. Jede Person meldet sich bei Settle Up an. Sonst CSV hochladen |
| Spliit | Export-Endpunkte CSV/JSON pro Gruppe; kein öffentliches API [20][23] | Nein. Die Export-Routen setzen keine CORS-Header, und `X-Frame-Options: DENY` verhindert das Einbetten per iframe (Quellcode [23][24], Test 29.12.2026). Bei einer eigenen Instanz liessen sich CORS-Header ergänzen | JSON-Export herunterladen und in die Seite laden. Das JSON enthält Teilnehmende, Anteile, Kurs und Kategorie und lässt sich gut abbilden |
| Cospend | REST/OpenAPI, Freigabelinks; CSV-Import/-Export [31] | Hängt von der CORS-Konfiguration der Nextcloud ab, *unbestätigt* | CSV-Austausch. Eine Live-API braucht eine eigene Nextcloud |
| SplitPro | API laut `docs/API.md` [32] | *unbestätigt* | nur mit eigener Instanz sinnvoll |
| Splid | keine öffentliche API gefunden; PDF gratis, Excel kostenpflichtig [1] | Nein | Excel manuell einlesen oder Daten von Hand übertragen. Kein Import in Splid |
| Tricount | keine API; Export entfernt [13]; nur Import aus Splitwise [12] | Nein | ungeeignet für eine Integration |
| Kittysplit | keine API erwähnt; Excel/CSV-Export [26][28] | Nein | Export einlesen |
| Splitser | keine API gefunden; CSV/PDF nur Premium [29] | Nein | Premium-CSV einlesen |

**Wechselkurse für die eigene Lösung:** Die Frankfurter-API (EZB-Referenzkurse) antwortet mit `Access-Control-Allow-Origin: *` und liefert historische Tageskurse, z. B. `https://api.frankfurter.dev/v1/2026-06-15?from=EUR&to=CHF` → 0.9212 (Test 29.12.2026). Damit lässt sie sich direkt aus einer GitHub-Pages-Seite abfragen. CLP und ARS führt die EZB nicht; diese Kurse bleiben von Hand.

**Umgesetzt:** Eigene Kostenteilung im Admin-Bereich (verschlüsselt im Repo). Austauschformat JSON nach dem Muster des Spliit-Exports (Teilnehmende, Ausgaben mit `paidBy`, `paidFor`, `splitMode`, `originalAmount`, `originalCurrency`, `conversionRate`, Kategorie), ergänzt um `ort` (Name, Koordinaten) und `bezug` (Etappe, Lokal, Hotel). Offen: Import von Splitwise- und Spliit-Exporten; eine Live-Anbindung an Settle Up nur als Option, weil sie Konten und eine Anbieterfreigabe braucht.

## Quellen

1. Splid im App Store (DE): https://apps.apple.com/de/app/id991473495
2. European Alternatives, Splid: https://european-alternatives.eu/product/splid
3. Kittysplit, «A Splid alternative» (Konkurrent): https://www.kittysplit.com/en/splid-alternative
4. Splitwise, Privacy Policy (Stand 30.11.2026): https://www.splitwise.com/privacy
5. Splitwise Hilfe, «What is Splitwise Pro?»: https://kb.splitwise.com/pro/what-is-splitwise-pro
6. Splitwise im App Store (US): https://apps.apple.com/us/app/splitwise/id458023433
7. Splitwise Pro: https://www.splitwise.com/pro
8. Splitwise Hilfe, Datenexport: https://kb.splitwise.com/account-issues/how-do-i-export-my-splitwise-data
9. Splitwise API-Dokumentation und Bedingungen: https://dev.splitwise.com/
10. TechCrunch, bunq übernimmt Tricount (03.05.2022): https://techcrunch.com/2022/05/03/bunq-to-acquire-group-expenses-app-tricount/
11. European Alternatives, Tricount: https://european-alternatives.eu/product/tricount
12. Tricount Webseite: https://www.tricount.com/
13. Tricount Hilfe, Ende von Premium: https://help.tricount.com/articles/what-happened-with-tricount-premium
14. Tricount im App Store (US): https://apps.apple.com/us/app/tricount/id349866256
15. Tricount Hilfe, Kreditkarte und bunq-Konto: https://help.tricount.com/articles/who-can-sign-up-for-a-free-credit-card-and-how
16. Settle Up Webseite: https://settleup.io/
17. Step Up Labs: https://stepuplabs.io/
18. Settle Up im App Store (US): https://apps.apple.com/us/app/settle-up-group-expenses/id737534985
19. Settle Up API: https://api.settleup.io/
20. Spliit auf GitHub (README): https://github.com/spliit-app/spliit
21. Spliit Webseite: https://spliit.app/
22. Spliit bei Open Collective: https://opencollective.com/spliit
23. Spliit-Quellcode: Export-Route und `prisma/schema.prisma`: https://github.com/spliit-app/spliit/tree/main/src/app/groups/%5BgroupId%5D/expenses/export
24. Spliit-Quellcode `next.config.mjs` (Sicherheits-Header): https://github.com/spliit-app/spliit/blob/main/next.config.mjs
25. Spliit Issue #22, Import aus Splitwise: https://github.com/spliit-app/spliit/issues/22
26. Kittysplit, «A Splid alternative» (Preise, Sitz, Export): https://www.kittysplit.com/en/splid-alternative
27. Kittysplit im App Store: https://apps.apple.com/app/id6742316700
28. Kittysplit Hilfe: https://www.kittysplit.com/en/help
29. Splitser im App Store (NL): https://apps.apple.com/nl/app/wiebetaaltwat/id1154059529?l=en
30. European Alternatives, Splitser: https://european-alternatives.eu/product/splitser
31. Cospend auf GitHub: https://github.com/julien-nc/cospend-nc
32. SplitPro auf GitHub: https://github.com/oss-apps/split-pro
33. Beispiele für Ortsfunktionen: SplitterUp https://apps.apple.com/app/id6756684367, Cashinator https://apps.apple.com/app/id1380338176, WalleTrip https://apps.apple.com/gh/app/walletrip/id6759269061
34. Frankfurter-Wechselkurs-API (EZB): https://api.frankfurter.dev/v1/

### Noch offen
- Splitwise-Limit: Die offizielle Hilfe nennt 4 pro Tag [5]. Ältere Nutzerberichte nennen 3 oder 5, diese Werte sind veraltet oder *unbestätigt*.
- Nicht belegt: Sitzland von Settle Up, Serverregionen von Splid, Tricount und Splitser, Offline-Fähigkeit von Spliit, Kittysplit und Splitser, Inhalt der SplitPro-API.
- Gewertet wurde nur der Apple App Store, Google Play nicht.
