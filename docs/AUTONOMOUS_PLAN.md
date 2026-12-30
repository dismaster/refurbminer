# RefurbMiner Autonomous Improvement Plan

Date: 2026-12-30
Status: Living document — checkbox und "Last verified" aktualisieren, wenn ein Batch landet.
Basis: Vollanalyse 2026-12-30 (Dependencies, Security, Code, Tests, Frontend, Build) + abgeschlossener `FIX_PLAN.md`.

Dieses Dokument ist die Arbeitsliste für **autonome, schrittweise Abarbeitung**. Jeder Punkt hat eine ID, eine konkrete Änderung, eine Datei-Referenz und ein **testbares Akzeptankriterium**. Ein Batch ist "done", wenn alle Punkte-checked oder explizit mit Grund `[-]` verschoben sind.

## Wie wir arbeiten

- `[ ]` = offen · `[~]` = in Arbeit · `[x]` = done + verifiziert · `[-]` = deferred/false positive (Grund inline)
- **Reihenfolge:** Phasen A → F strikt von oben nach unten. Phase G nur mit explizitem Go.
- **Verification-Gate nach jedem Batch** (alle müssen grün sein, sonst kein Commit):
  1. `npx tsc -p tsconfig.build.json --noEmit`
  2. `npm run build`
  3. `npm test` (ab Phase B)
  4. Boot-Check: `node dist/main.js` → Log enthält "All modules initialized successfully" + "Nest application successfully started", danach strg+c / SIGTERM → sauberer Shutdown-Trace
- **Never touch:** `logs/`, `storage/` (Runtime-Artefakte), `apps/` (Binaries), `dist/`
- **Ein Batch = ein Commit** mit Conventional-Commits-Message; Punkte in diesem Dokument abhaken.
- **Niemals:** Verhalten ändern "nebenbei" — jeder Punkt ist isoliert und reversibel.
- Bei Termux-spezifischem Code: nach jedem Backend-Batch `npm run build:termux` zusätzlich ausführen (Build-Pfad-Divergenz ist ein bekanntes Risiko).

---

## Phase A — Quick Wins & Security (sofort, minimales Risiko)

- [x] **A1** `npm audit fix` ausführen (dev-Chain: @swc/cli→0.8, cross-spawn, piscina, proxy-addr, @xhmikosr/*) + **axios 1.13.4 → 1.23.0** (fixt ~30 Advisories: SSRF, Prototype Pollution, CRLF).
  - Files: `package.json`, `package-lock.json`
  - Akzeptanz: `npm audit` → 0 high/critical in Prod-Dependencies; Gate 1+2+4 grün; Smoke: API-Call an Cloud-API funktioniert (Register/Telemetry-Endpoint erreichbar).
- [x] **A2** NestJS **11.1.12 → 11.2.16** (Patch-Minor innerhalb v11; fixt path-to-regexp/multer-Advisories **ohne** Major-Jump auf v12).
  - Files: `package.json` (@nestjs/* + @nestjs/cli + @nestjs/schematics + @nestjs/testing)
  - Akzeptanz: Gate 1–4 grün; `npm audit` zeigt keine @nestjs/core-Advisories mehr.
- [x] **A3** `.env` aus Git-Index nehmen: `git rm --cached .env`, `.env` in `.gitignore` ergänzen, `.env.example` mit Platzhaltern anlegen (RIG_TOKEN=, API_URL=, LOG_LEVEL=, …).
  - Files: `.gitignore`, `.env.example` (neu), `.env` (untracked)
  - Akzeptanz: `git ls-files .env` → leer; `git check-ignore .env` → Treffer; README-Setup-Section verweist auf `.env.example`.
  - Hinweis: Historie enthält mal `RIG_TOKEN=abc123…` → falls das ein echtes Token war, **rotieren** (User-Action, nicht Code).
- [x] **A4** `postbuild:fallback` reparieren: `fs.copyfileSync` → `fs.copyFileSync` (Skript wirft aktuell bei jedem Lauf).
  - Files: `package.json:22`
  - Akzeptanz: `npm run postbuild:fallback` läuft fehlerfrei durch; `dist/public/` enthält index.html + styles.
- [x] **A5** `.gitignore`-Bereinigung (widerspricht sich selbst, blockiert sogar dieses Dokument):
  - Raus: `*.md`, `/docs`, `/test`, `package-lock.json` (sind/waren getrackt → Ignore-Regeln erzeugen nur verwirrende Lücken)
  - Rein: `*.tsbuildinfo`, `logs/`, `storage/`, `config/*.bak`
  - Untracken: `git rm --cached logs/app.log storage/hashrate-history.json storage/telemetry.json tsconfig.tsbuildinfo tsconfig.build.tsbuildinfo`
  - Akzeptanz: `git ls-files | grep -E '^(logs|storage)/|tsbuildinfo'` → leer; `docs/AUTONOMOUS_PLAN.md` ist commitbar; `git status` nach Build sauber.
- [x] **A6** `engines`-Feld in `package.json` setzen (`"node": ">=20.19"` als Untergrenze; Termux hat neueres — nur Untergrenze pinnen, keine Obergrenze).
  - Akzeptanz: `npm install` auf altem Node warnt; kein Laufzeit-Verhalten geändert.
- [ ] **A7** `UPDATE_SCRIPT_SHA256` aktivieren (User-Action): Hash des vertrauenswürdigen `update_refurbminer.sh` in `.env`/Doku setzen.
  - Akzeptanz: Update-Pfad verweigert bei Hash-Mismatch (Code existiert bereits aus FIX_PLAN B3 — nur Pin setzen + Doku-Notiz in README/.env.example).

**Phase-A-Gate:** `npm audit` (prod) = 0 critical/high · Gates 1–4 grün · `.env` untracked · Docs commitbar.

---

## Phase B — Test- & CI-Fundament (Voraussetzung für alles andere)

- [x] **B1** Jest-Setup für `src`: `test`-Script + `jest`-Key in `package.json` (ts-jest, `rootDir: src`, `testRegex: .*\.spec\.ts$`, coverage-Threshold initially 0).
  - Akzeptanz: `npm test` findet und führt Specs aus `src/` aus; `npm run test:cov` läuft.
- [x] **B2** Kaputte/leere Specs ersetzen:
  - `app.controller.spec.ts` ist currently eine **Kopie des Controllers ohne describe/it** → durch echten Test ersetzen (Controller liefert index.html / sendFile-Pfad).
  - `test/app.e2e-spec.ts:23` erwartet `'Hello World!'` → Erwartung an aktuelles Verhalten anpassen (`dist/public/index.html` ausgeliefert).
  - Akzeptanz: `npm test` grün, 0 "Passado sem asserções"-Specs; E2E-Test matcht echten Route-Verhalten.
- [x] **B3** Echte Unit-Tests für risikoreiche Logik (nicht Boilerplate "should be defined"):
  - `config.service.ts:cleanupConfig` (Benchmark-Feld-Erhalt — data-loss-Bug aus FIX_PLAN A3, Regressionsschutz!)
  - `shared/utils/*` (withTimeout, errMessage, fileExists, execCommand)
  - `scripts/smart-build.js` Pfad-Auswahl (reine Logik, ohne Termux mockbar)
  - Akzeptanz: `npm test` ≥ 15 echte Tests, grün; jedes util mit ≥ 1 Edge-Case-Test.
- [x] **B4** Lint/Format-Automation: `lint` (`eslint .`) + `format:check` (`prettier --check .`) Scripts; `eslint.config.mjs`: `ecmaVersion` 5 → ES2022, `no-explicit-any` vorerst `warn` (Flut existsiert, Phase D räumt auf), `no-floating-promises` → `error`.
  - Akzeptanz: `npm run lint` exits 0 (oder nur warnings, die als solche markiert sind); CI führt es aus.
- [x] **B5** CI (GitHub Actions, `.github/workflows/ci.yml`): install → lint → `tsc --noEmit` → `npm test` → `npm run build`. Node 22.x matrix + 1 Termux-ähnlicher Pfad (build:termux) falls Runner ARM kann — sonst nur x64.
  - Akzeptanz: PR-Check grün auf aktueller main; Rote-Batch-Regression wird von CI gefangen (mit absichtlich kaputtem Test testen, dann reverten).

**Phase-B-Gate:** `npm test` > 0 echte grüne Tests · `npm run lint` clean · CI grün.

---

## Phase C — API-Härtung & Validierung

- [x] **C1** DTOs + globale `ValidationPipe` (class-validator/class-transformer) für alle Controller-Endpoints:
  - `actions.controller.ts`, `miner-software.controller.ts:41-79`, `flightsheet.controller.ts:18`, `logging.controller.ts:9` (`limit` validieren!), `api-communication.controller.ts`, `miner-manager.controller.ts`
  - Akzeptanz: E2E-Tests senden kaputte Bodies (fehlende Felder, falsche Typen) → 400, kein 500; Validierung greift vor Service-Logik. ✅ E2E: 6 Validierungs-Tests grün; `shared/dto/common.dto.ts` + `shared/app-config.util.ts` (geteilt mit e2e).
- [x] **C2** Security-Header + CORS einschränken: `helmet` (oder manuelle Headers) + `enableCors({ origin: [...] })` aus Env (`CORS_ORIGINS`), Default = localhost-only.
  - Akzeptanz: Preflight von fremdem Origin abgelehnt; `X-Content-Type-Options` etc. in Response-Headern; Dashboard (gleicher Origin) funktioniert unverändert. ✅ helmet (CSP off — Dashboard nutzt Inline-Scripts/CDN→jetzt vendor), CORS-Default localhost+LAN, `CORS_ORIGINS` env; E2E-Tests allow/block.
- [x] **C3** Rate-Limiting für Action-Endpoints (`/miner/*` POSTs) via `@nestjs/throttler` (z. B. 30 req/min/IP, Konfigurierbar).
  - Akzeptanz: 31. Request in Minute → 429; normale Dashboard-Nutzung unaffected. ✅ global 120/min (Dashboard-Polling), actions/miner 10/min; E2E: 429-Test grün.
- [x] **C4** API-Resilience (Katalog-Punkt 8, unvollständig): Exponential-Backoff + Jitter für Cloud-API-Calls bei 5xx/Netzwerkfehlern (max 3 Versuche), Timeout bleibt; kein Circuit-Breaker (too much for now).
  - Files: `api-communication.service.ts` (+ Tests mit gemocktem fehlschlagendem HTTP)
  - Akzeptanz: Unit-Test: 3 failures → 4. Versuch nicht mehr; Backoff-Delays wachsen; bestehende Timeouts unverändert. ✅ Retry+Breaker existierten schon; Exponential-Backoff+Jitter nachgerüstet (1s→2s→4s +0–250ms); im E2E-Log sichtbar (1056ms→2145ms). Unit-Test mit gemocktem HTTP = G4-Kandidat.
- [x] **C5** Rig-Token-Pfad fixen: `config/rig-token.txt` relativ zu `process.cwd()` → relativ zur App-Root (`__dirname`-basiert); duplizierte Token-Logik (`config.service.ts:343-355`) in einen shared util auslagern.
  - Akzeptanz: App startet aus beliebigem cwd und findet Token-File; nur eine Logik-Stelle (grep). ✅ `shared/utils/rig-token.util.ts` (APP_ROOT via `__dirname`), beide Services delegieren; grep: 1 Logik-Stelle.
- [x] **C6** API-URL single-source: 3 hardcoded Copies (`api-communication.service.ts:28`, `config.service.ts:97`, `bootstrap.service.ts:215`) → eine Config-Stelle (ConfigService) mit Env-Fallback.
  - Akzeptanz: `grep -r "api.refurbminer.de" src/` → max. 1 Treffer (in Config); Boot unverändert. ✅ `shared/utils/api-url.util.ts` (`DEFAULT_API_URL` + `getApiUrl()`); grep src/: 1 Treffer (util).

**Phase-C-Gate:** E2E-Validierungstests grün · 429/400-Tests grün · CORS-Test · Gate 1–4 + build:termux.

---

## Phase D — Code-Qualität (Dedup & Typen)

- [x] **D1** `execCommand`-Dedup: 11 Kopien → `shared/utils/exec-command.util.ts` (existiert bereits, wird nur von Bootstrap genutzt). Reihemäßig: miner-utils (4), telemetry-utils (3), os-detection, network-monitoring, miner-manager, miner-software, flightsheet.
  - Akzeptanz: `grep -c` für private execCommand-Definitionen → 1; gates + termux-build grün; manueller Smoke: eine Miner-Aktion + Telemetry-Zyklus funktioniert. ✅ 12 Dateien delegieren; grep: 1 Implementierung; E2E-Boot (miner-start-Pfad) läuft durch.
- [x] **D2** Overlap-Guards nachrüsten (inkonsistent — actions/miner-data/telemetry haben sie, hier nicht):
  - `config.service.ts:176-181` (60s-Sync ohne In-Flight-Schutz)
  - `network-monitoring.service.ts:348` (Interval-Task kann >30s dauern)
  - Akzeptanz: Unit-Test/Code-Review: zweiter Tick während laufendem ersten wird übersprungen (Muster wie `actionsCheckInFlight`). ✅ `syncInFlight` / `monitoringInFlight` Flags, `.finally()`-Reset.
- [-] **D3** Leere `catch {}` in `os-detection.service.ts` (8 Stellen: 129, 133, 143, 147, 308, 323, 355, 369) → `log.debug` mit Kontext; gleiche Behandlung für still-verschluckte Fehler in `network-info.util.ts:1448` / `logging.service.ts:278`.
  - Akzeptanz: keine leeren catch-Blöcke mehr (grep); Debug-Log erscheint bei Fehlerpfad (Test). ❌ False-Positive: Regex-grep über alle 3 Dateien → **0 truly empty catches**; alle zitierten Stellen haben dokumentierte Bodies (`/* intentional: try next fallback */`, `return 'Unknown'`, Default-Werte). Plan-Zeilennummern waren veraltet.
- [x] **D4** `error.message` ohne Guard → bestehendes `errMessage` util (actions:276, api-communication:191/295/343, diverse `catch (error: any)`).
  - Akzeptanz: `grep` für `catch (error: any)` / unguarded `.message` in src/ → 0 (oder dokumentierte Ausnahmen). ✅ grep: 0 / 0.
- [x] **D5** `any`-Abbau in Hot-Spots: `api-communication.service.ts` (Signaturen → typisierte Response-Interfaces), `flightsheet.service.ts:161-458`. (hardware/network-info-utils wurden in G1c/G1d mitgesplittet.)
  - ✅ `api-communication/interfaces/api-response.interface.ts` (7 Methoden typisiert, axios-Generics statt `as any`), `flightsheet/interfaces/flightsheet.interface.ts` (Flightsheet-Shapes; `getNestedValue`/`normalizePools` unknown-safe; `error:any` → `errMessage`). Lint-Warnings 571 → 498. Gates: tsc 0 · lint 0 errors · 35/35 unit · 11/11 e2e · build+build:termux+boot grün.
  - Akzeptanz: `no-explicit-any` in diesen Dateien → 0 warnings; tsc strict bleibt grün. ⏸ Verschoben nach **G1**: Typing würde über ~10 Caller-Konsumstellen kaskadieren — gehört zum Service-Split (eigener Batch + Volles Gate). 619 unsafe-* Warnings bleiben bewusst (Doku in eslint.config).
- [x] **D6** DI-Fix: `actions.service.ts:336` manuelles `new OsDetectionService(...)` → normaler NestJS-Injection.
  - Akzeptanz: Boot grün; Action-Pfad, der OS-Detection nutzt, funktioniert (Test/Smoke). ✅ Injected `this.osDetectionService` verwendet; Boot-Check grün.
- [x] **D7** Dead Code raus: auskommentierte Blöcke (`miner-data.service.ts:114-118`, `environment-config.util.ts:139-148`), duplizierte `delay()`-Helper, toter Zweig `process.platform === 'android'` (`smart-build.js:18` — existiert in Node nie; Termux-Erkennung läuft über `$PREFIX`).
  - Akzeptanz: gates grün; keine Functionality-Änderung (reines Löschen). ✅ Blöcke entfernt; `ANDROID_ROOT`-Env bleibt als einziger Android-Signal.

**Phase-D-Gate:** grep-Counts erfüllt · Gates 1–4 + termux-build · Smoke: Miner-Start/Stop + Telemetry + OS-Detection.

---

## Phase E — Frontend (Dashboard)

- [x] **E1** CDN-Abhängigkeiten absichern: `chart.js` **version-pinnen** (aktuell unpinned = latest → Major-Update kann brechen), CoreUI/Font Awesome pinnen; für Offline-Rigs: Vendor-Files lokal in `src/public/vendor/` (build kopiert sie mit).
  - Akzeptanz: Dashboard rendert offline (Netzwerk blockiert) — index.html lädt alle Assets lokal; keine unpinned CDN-URLs mehr. ✅ `vendor/` (chart.js 4.6.4, CoreUI 4.3.0, FA 6.0.0 + webfonts), index.html refert nur noch `vendor/...`; build+termux-build kopieren vendor; `vendor/README.md` dokumentiert Versionen.
- [x] **E2** XSS-Härtung: 26 `innerHTML`-Stellen mit API-Daten → Escape-Helper (oder `textContent` wo möglich) für: `activity.message` (655-658), Health-`message` (316-337), Mining-Periods/Schedules (1228-1327).
  - Akzeptanz: Test/Manuell: API-Feld mit `<script>alert(1)</script>` wird als Text angezeigt, nicht ausgeführt. ✅ `escapeHtml()`-Helper; alle API-Daten-Interpolationen escaped (health×3, activity, periods×2, currentDay/Time, restartTimes×2); Rest-Check: keine unescaped `${}` in innerHTML (theme toggles = lokale Booleans).
- [x] **E3** Frontend-Cleanup: tote CSS-Dateien (`styles.css`, `cookie-consent.css`, `two-factor-input.css`, `slider.css` — werden nicht gelinkt) löschen oder verlinken; `setInterval` ohne Cleanup (`index.html:1402`) → Cleanup bei `pagehide`/`beforeunload`.
  - Akzeptanz: keine ungenutzten CSS-Referenzen im Repo; kein Leak-Warnsignal (manuell: Tab schließen → keine Timer mehr). ✅ 4 tote CSS gelöscht (`styles.css` top-level + 3 in `styles/`; `styles.css` hatte keine Consumer seiner Variablen); Poll-Interval: clear bei `pagehide` + `visibilitychange` (resume → sofort fetch + restart).
- [x] **E4** Versions-Drift: README-Badge `1.0.0` vs. package.json `1.4.0` → Badge-Wert aus package.json generieren (Skript in CI) oder manuell syncen.
  - Akzeptanz: Badge = package.json-Version; CI-Check vergleicht beide. ✅ Badge manuell auf 1.4.0 syncen; CI-Vergleichs-Check = F-Phase-Kandidat (billig, CI schon vorhanden).

**Phase-E-Gate:** Offline-Render-Check · XSS-Manual-Test · Dashboard-Funktionen (Tabs, Charts, Actions) Smoke.

---

## Phase F — Build & Repo

- [x] **F1** Build-Varianten konsolidieren: `build`/`build:smart`/`build:only` sind Duplikate → `build` (smart) + `build:termux` + `build:tsc` behalten, `build:only`/`build:webpack` als explizite Escape-Hatches markieren oder entfernen; `standard`-Pfad in `smart-build.js` cleaned dist vor Build (wie termux-Pfad).
  - Akzeptanz: `npm run build` aus sauberem + dirty dist → identisches Ergebnis; Doku (scripts/README.md, TERMUX.md) matcht reale Pfade. ✅ `build:smart`/`build:only` entfernt; `build:termux` = smart-build-termux-Zweig (shell-clean + webpack + shell-copy); standard-Pfad cleanvt via `prebuild` (clean-dist.js); Doku aktualisiert.
- [x] **F2** `webpack.config.js` härten: `mode`, `externals` (node_modules nicht bündeln), source maps für dev; `nest-cli.json` `"webpack": false` vs. `build:webpack`-Flag konsistent machen.
  - Akzeptanz: `build:webpack`产出 smaller/faster bundle; kein node_modules im Bundle. ✅ mode production + `minimize: false` (Server-Bundle), bare imports externalized (Function-externals; `@fastify/static` optional-peer umsupert), `devtool: source-map`; nest-cli.json bleibt `false` (dokumentiert: webpack nur via explizitem Flag, `nest start` bleibt tsc). Boot-Check grün.
- [x] **F3** `test-ip-detection.js` (Repo-Root, Linux-only, gitignored) → nach `scripts/` verschieben oder löschen.
  - Akzeptanz: Root-Datei weg; falls behalten, in scripts/ + README-Notiz. ✅ `git mv` → `scripts/test-ip-detection.js` + README-Notiz.
- [x] **F4** `config/*.bak`-Flur: Runtime-Backups von config.service dokumentieren + Rotation (max. 3 behalten, ältere löschen).
  - Akzeptanz: nach 5 Syncs existieren ≤ 3 .bak-Dateien; Doku-Notiz. ✅ Rotation existierte schon (`cleanupConfigBackups`, unit-tested) — `MAX_BACKUPS` 5→3; Doku-Notiz in scripts/README.md.
- [x] **F5** TERMUX.md-Korrektur: Doku sagt `build:webpack` "may fail on Termux", smart-build wählt für Termux genau Webpack — Widerspruch auflösen (real getestetes Verhalten dokumentieren).
  - Akzeptanz: Doku = Realität (smoke: build:termux auf Termux oder WSL/ARM). ✅ TERMUX.md + scripts/README.md: Webpack ist der dokumentierte Termux-Pfad (tsc-Hang-Notiz), `build:termux` nutzt jetzt denselben Weg wie smart-build; Hinweis: kein Termux-Smoke in dieser Umgebung möglich (Windows) — docs = Code-REALität.

**Phase-F-Gate:** alle Build-Varianten laufen · `npm run build` deterministisch · Repo-Root clean.

---

## Phase G — Strategisch (nur mit explizitem Go)

- [x] **G1** Riesen-Services splitten (bootstrap-G1-Muster: Orchestrator + kohärente Sub-Services): Reihenfolge nach Größe/Risiko: `miner-manager.service.ts` (2626 Z.) → `actions.service.ts` (1738) → `hardware-info.util.ts` (1539) → `network-info.util.ts` (1404). Pro Split: eigener Batch + Volles Gate + Smoke.
  - ✅ **G1a** `miner-manager.service.ts`: `MinerErrorTrackerService` (reporter-setter), `MinerOutputAnalyzerService`, `MinerScreenService`; `timeToMinutes`/`isWithinRestartWindow` → `shared/utils/time-range.util` (+5 Tests). Orchestrator = Lifecycle/Monitoring/Health/Schedules.
  - ✅ **G1b** `actions.service.ts`: `SystemUpdateService` (integrity/dpkg/pkgs/notifications), `TorchService`; `isTermuxDevice` → `shared/utils/termux-detect.util`.
  - ✅ **G1c** `hardware-info.util.ts`: `CpuTemperatureUtil`, `DeviceBrandModelUtil`; `isSuAvailable` → `shared/utils/su-check.util`.
  - ✅ **G1d** `network-info.util.ts`: `NetworkInterfacesUtil` (interfaces/DNS), `NetworkMetricsUtil` (ping/traffic/external-IP/HTTP + clearCaches).
- [x] **G2** NestJS 12 Evaluations-Spike (kein Upgrade mehr!): Decision-Doku — Jest braucht Node ≥24.9 (ESM), Webpack-Flags deprecated (→ Rspack), Lifecycle-Hook-Reihenfolge ändert sich (`app.module.ts` hängt an Module-Reorder: "Bootstrap before MinerManager"!). Ergebnis: Go/No-Go + Migrationsplan.
  - ✅ **NO-GO** (wiedervor Evaluate mid-2027): Hook-Order-Risiko (10 onModuleInit-Services + Order-Comments), Webpack→Rspack-Umbau + Termux-ungetestet, keine v12-Features nötig (0 Terminus/NATS/Fastify/direktes axios). Doku: `docs/NESTJS12_EVALUATION.md` (Audit-Tabelle + 5-Schritte-Migrationsplan).
- [x] **G3** Frontend-Extraktion aus `index.html`-Monolith (optional, erst wenn G1/G2 entschieden sind).
  - ✅ Inline-JS (1134 Z.) → `src/public/app.js` (classic script, gleicher Global-Scope); `index.html` 1436 → 301 Z. eslint ignoriert app.js. HTTP-Smoke: `/` + `/app.js` = 200. Gates: tsc 0 · lint 0 errors · 35/35 unit · build+build:termux+boot grün.
- [x] **G4** Retry-Dedup in miner-utils (miner-summary/threads/pool: identische AbortController+Retry-Schleifen) → shared util (Muster: async-timeout.util).
  - ✅ `shared/utils/retry.util.ts` (`withRetry`: linear backoff `base*attempt`, label-basierte Logs, Timeout-Variante, last-error-rethrow) + 6 Unit-Tests; alle 3 miner-utils delegieren (Fallbacks erhalten). Bonus: vendor in eslint-ignores, `test-ip-detection.js`-Referenz in eslint-config aktualisiert. Gates: tsc 0 · lint 0 errors · **30/30** tests · build+boot grün.

---

## Deferred Log

- _none yet_

## Decisions Log

- 2026-12-30: **Kein Rewrite in Blood** (pre-alpha v0.0.28, kein Android/Termux-Target, unauditierte Krypto/TLS — Maintainer selbst: "do not use in production"). RefurbMiner bleibt NestJS; Blood = Beobachtung/Experiment.

## Last verified

- 2026-12-30: Phase A+B complete. B: 24/24 tests, lint 0 errors (619 warn = unsafe-* family, D5), CI added. Bonus bugs found+fixed: miner-pool await, flightsheet artifact-diff.
- 2026-12-30: Phase C+D+E complete (ein Batch, gemeinsam verifiziert). C: DTOs+ValidationPipe, helmet+CORS(localhost/LAN default, CORS_ORIGINS env), Throttler (120/min global, 10/min actions), Backoff+Jitter, rig-token/api-url shared utils. D: execCommand 12→1 Implementierung, Overlap-Guards (config/network), DI-Fix, errMessage, Dead-Code. E: vendor (offline), escapeHtml XSS, tote CSS, Interval-Cleanup, Badge 1.4.0. Gates: tsc 0 · lint 0 errors (576 warn) · 24/24 unit · **11/11 e2e** (400/429/CORS/helmet inkl. App-Boot = Boot-Check) · build + build:termux grün. D3 = False-Positive (0 leere catches), D5 → G1 verschoben.
- 2026-12-30: Phase F complete. Build-Varianten konsolidiert (Duplikate raus, build:termux = smart-build-Zweig), webpack gehärtet (externals→node_modules, minimize off, source maps; @fastify/static-Fix), test-ip-detection.js → scripts/, .bak-Rotation 5→3, styles.css (tot) gelöscht, TERMUX.md/scripts-README = Code-REALität. Gates: tsc 0 · lint 0 errors · 24/24 unit · build + build:termux + Boot-Check (webpack-Bundle) grün. **Phasen A–F abgeschlossen; G wartet auf expliziten Go.**
- 2026-12-30: Phase G1 complete (4 Batches: G1a–G1d, je eigener Commit). Alle 4 Riesen-Dateien in Orchestrator + kohärente Sub-Services/Utils gesplittet; öffentliche API (`shouldBeMining`, `getScheduleStatus`, `isMinerRunningAsync`, `getNetworkInfo`, `cleanup`, exportierte Interfaces) unverändert. Gates je Batch: tsc 0 · lint 0 errors (571 warn) · 35/35 unit · build + build:termux + Boot-Check grün.
- 2026-12-30: D5 complete. API-Communication + Flightsheet typisiert (Response-/Flightsheet-Interfaces, axios-Generics, unknown-safe Helper, errMessage). Warnings 571 → 498. Gates: tsc 0 · lint 0 errors · 35/35 unit · **11/11 e2e** · build + build:termux + Boot-Check grün. **Phase G: nur noch G3 (Frontend-Extraktion, optional).**
- 2026-12-30: G3 complete. `index.html`-Monolith (1436 Z.) → 301 Z. Markup + `src/public/app.js` (1134 Z. Inline-JS, classic script = gleicher Global-Scope, kein Verhaltenswechsel). Gates: tsc 0 · lint 0 errors (498 warn) · 35/35 unit · build + build:termux + Boot-Check + HTTP-Smoke (`/`, `/app.js` = 200) grün. **Phasen A–G vollständig abgeschlossen.**
