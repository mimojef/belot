# Етап 10 — репетиция на четирите миграции на Домино върху изолирано копие на последното резервно копие

Статус: **команди, подготвени и коригирани на 29.12.2026; ИЗПЪЛНЕНИ от собственика на VPS на 29.12.2026 — успешно, резултатите са в раздел 5; собственикът одобри предпусковите проверки.** Изпълнява ги собственикът, всеки етап — след изричното „старт“. Процедурата е **изпълним скрипт по етапи** (`rehearse.sh`), а не ръчно поставяни блокове: всяка непремината проверка **прекратява** изпълнението с код 1, грешка в команда или в коя да е команда на pipeline (`set -Eeuo pipefail`) също, а изходът се показва и се пише в лог без филтри (`| grep -v` е махнат; предупрежденията на Node се изключват с `NODE_NO_WARNINGS=1`). Целта е да се провери върху **реални данни** на production (от резервното копие), че миграциите `20261226_001…004` (а) завършват без грешка и колко време отнемат, (б) не губят и не променят нито един стар ред, индекс или тригер, (в) са идемпотентни. Без merge, без deploy, без промяна на продуктовия код.

## 0. Гаранции и ограничения

- **Production базата не се отваря и не се променя.** Работи се само върху файл, разархивиран от резервното копие в `/var/tmp/domino-stage10`. Единствените пътища към production са низове (`--production-db` служи само за сравнение на пътя — скриптът отказва, ако `--copy` е равно на него или под `/var/www/belot-v2/`). Архивът в `/var/backups/pikabg-db` се чете, не се променя.
- **Само DB архивът.** `pikabg-restore` изисква и архива с качените файлове (`uploads`), който за миграциите е излишен (повече място и време), затова DB архивът се проверява със същите три проверки като в restore скрипта (`sha256sum -c`, `zstd -t`, `integrity_check` от репетицията) и се разархивира сам.
- **Диск I/O върху същия диск като production.** Разархивирането на 2,4 GB е най-голямата операция в целия Етап 10, затова записът е **ограничен на 40 MiB/s с `fsync` на всеки 32 MiB** (`throttle-write.mjs`), а останалото върви с `nice -n 19` и `ionice -c3`. `ionice` може да няма ефект при планировчик `none`/`mq-deadline` — затова ограничението на скоростта е основната защита.
- **Какво доказва и какво не.** Доказва поведението на миграциите върху данните от последното копие (до `:41`). Не доказва времето при реален рестарт под натоварване и не включва данни, записани след копието.
- **Как е проверена самата процедура (локално, НЕ на VPS):** върху синтетична база със схемата до `20261225` (181 таблици, 173 260 реда, 573 индекса/тригера), чист клонинг на `65cd78d5` и заместители на `zstd`/`ionice`/`env`/`pgrep` (Windows ги няма). **Успешен път:** всичките 7 етапа + `cleanup`. **Спиране при непремината проверка (изход 1, нищо не продължава):** старт в `:40` и извън `:47–:20`; нечист checkout; load1 3,5; PSI `full avg10` 7,0; **`pikabg-db-backup.service` `active`, `pikabg-ledger-backup.service` `activating`/`failed`, услуга `not-found` и липсващ `systemctl` — при `preflight` и `extract`, а за всяка от двете услуги в `active` и при всеки от `before`, `rehearse`, `compare`, `idempotent` (етапът спира и не се отбелязва като завършен; при двете `inactive` минава);** липсващ `.sha256`; копие с неверен размер и копие на възраст 12 555 s; вече съществуваща работна папка; етап без предходния; непознат етап; `cleanup` без `--yes`, с чужд път и върху папка без маркер. **Грешките в pipeline не се скриват:** `zstd -dc` с код 7 при цял изход и `node` с код 0 → СТОП с „код 7“; репетиция с код 2 през `tee` → СТОП; счупен `before.json` → СТОП. **Идемпотентност по съдържание:** промяна на един ред между първото и второто изпълнение при **същи броеве редове, същата схема и същите `server_migrations`** се хваща САМО от сравнението на отпечатъците (`FAIL campaign_unit_ledger … → …`). Освен това (от предишната проверка на инструментите): подправен ред, изтрит индекс, изтрито правило, неочаквана таблица, еднакви резултати при `iterate` и странициране, падане на `003` без временна папка и успешен повторен опит. Върху копие на реалната база са изпълнени на 29.12.2026 от собственика — раздел 5.

## 1. Какво правят миграциите (прочетено от файловете) и какво се проверява

| Миграция | Действие | Риск | Проверка |
|---|---|---|---|
| `001` | 7 нови таблици `domino_*`, индекси, тригери (`IF NOT EXISTS`) | няма върху стари данни | новите таблици са празни; няма други нови обекти |
| `002` | 2 колони в `profile_progress` (`ADD COLUMN … NOT NULL DEFAULT 0 CHECK`) | SQLite валидира `CHECK` върху съществуващите редове → един пълен проход през таблицата | броят/отпечатъкът на редовете по старите колони; нови колони точно 2 |
| `003` | `MANUAL_TRANSACTION`: `PRAGMA foreign_keys=OFF`, пренаписва `campaign_earn_rules` и `campaign_unit_ledger` (`CREATE _new` → `INSERT SELECT` → `DROP` → `RENAME`), нови индекси; +`campaigns.default_rule_domino`, +`campaign_archive_summary.units_from_domino` | `DROP TABLE` губи **всеки индекс/тригер, който миграцията не пресъздава**; при входящ FK би изтрил/каскадирал редове | отпечатък на всеки ред; индексите и тригерите преди = след; FK преди = след |
| `004` | пренаписва `campaign_credit_reconciliation_state` | същото като `003`, но без FK | същото |

**Идемпотентност.** Миграциите не са идемпотентни на ниво SQL (напр. `002` е гол `ALTER TABLE ADD COLUMN` — повторно изпълнение би дало „duplicate column“). Защитата е на ниво runner: файлът се изпълнява **в една транзакция заедно със записа си в `server_migrations`** (`003` — със собствени `BEGIN IMMEDIATE`/`COMMIT` и проверка, че сам се е записал), а вече записан файл се прескача. Затова идемпотентността се проверява като „второто пускане не променя нищо“: същата `schema_version`, същ хеш на схемата, същите броеве редове, **същите `applied_at`** на всички редове в `server_migrations` и **същото съдържание на всяка таблица** (отпечатък на всеки ред по всички колони, снет след първото и след второто изпълнение).

## 2. Предпоставки и критерии (ОДОБРЕНИ от собственика на 29.12.2026)

Скриптът **сам налага** (и спира с код 1): прозорец (старт `:47–:20`; останалите етапи не в `:38–:46`), **преди всеки натоварващ етап (`extract`, `before`, `rehearse`, `compare`, `idempotent`) — и двете автоматични услуги за резервно копие, `pikabg-db-backup.service` и `pikabg-ledger-backup.service`, са заредени и `inactive`** (`Type=oneshot`: между изпълненията са `inactive`, по време на копие — `activating`/`active`; `failed` също спира), точния SHA и чист checkout, 4-те миграции и `tsx` в checkout-а, `node:sqlite`, инструментите (синтаксис), свободно място, липса на стара работна папка, load1 ≤ 2,0, PSI `io` `full avg10` ≤ 5, възраст на копието ≤ 2 h, `.sha256`/размер/`sha256sum -c`/`zstd -t`, 0 FK нарушения „преди“. **Остава ръчно** (втори терминал): `elMax` над базата 147,3 ms и оплаквания. **Ограничение на проверката на услугите:** тя е в началото на етапа; `pikabg-ledger-backup` се задейства на всеки 5 минути (`*:0/5`) и може да стартира по време на по-дълъг етап (той е малка отделна задача — архивира регистъра на изтриванията и излиза с 0, ако няма промяна; въздействието му не е измерено). Ако етап спре с „услугата … е `activating`“, изчакайте няколко секунди и повторете САМО този етап.

| Условие | Приемливо | Стоп |
|---|---|---|
| Прозорец | старт между `:47` и `:20` (целият ход ≈ 15–25 min; да приключи преди `:38`) | в `:38–:46` |
| Услуги за резервно копие | `pikabg-db-backup.service` и `pikabg-ledger-backup.service` — `inactive` преди всеки натоварващ етап | коя да е `activating`/`active`/`failed`/незаредена |
| Резервно копие | `stamp` не по-стар от 2 h; има `.sha256` и манифест | липсва `.sha256` или манифест |
| Диск | свободно на `/var/tmp` ≥ 12 GB | под 12 GB |
| Влияние върху production (втори терминал) | PSI `io` `full avg10` ≤ 5; load1 ≤ 2,0; `elMax` ≤ 147,3 ms (най-високата база от 29.12) | `full avg10` > 5 за над 10 s, load1 > 2,0 или `elMax` над базата → `Ctrl+C`, `rm -rf` на работната папка |
| Репетицията | изход 0 и всички `PASS` | всяко `FAIL`: production НЕ се deploy-ва |
| Съдържание | `compare`: `OK` (всички `PASS`) | всяко `FAIL` |
| Идемпотентност | второто пускане: `0` приложени; `same`: `OK` | всяка разлика |
| Време за прилагане на четирите миграции (печата репетицията) | ≤ 10 s | 10–30 s условно (планиран прозорец); > 30 s — стоп и преразглеждане |

Бележка за FK: ако `foreign_key_check` на копието **преди** репетицията вече има нарушения (стари данни), вградената проверка на репетицията ще даде `FAIL`, без да е вина на миграциите. `compare` отчита това правилно (сравнява с „преди“: не трябва да има **нови** нарушения) и в `before.json` е записан броят „преди“.

## 3. Команди

Всичко се изпълнява като root в **нова обвивка**. Променливи не се задават ръчно — всички пътища са в началото на `rehearse.sh` (`REHEARSAL_*` променливи съществуват само за локални тестове и **не се задават на VPS**).

### Част А — инсталиране на инструментите (без натоварване; създава три малки файла в `/var/tmp/domino-5j/rehearsal-tools`, извън checkout-а и извън production)

```bash
T=/var/tmp/domino-5j/rehearsal-tools
mkdir -p "$T"
cat > "$T/throttle-write.mjs" <<'EOF'
// stdin → нов файл с ограничена скорост на запис (за да не пречи на fsync на production върху същия диск).
//   zstd -dc архив.zst | node throttle-write.mjs <изходен файл> [MiB/s=40]
// Отказва, ако файлът съществува (wx). На всеки 32 MiB прави fsync, така че „мръсните“ страници не се трупат.
import { openSync, writeSync, fsyncSync, closeSync } from 'node:fs'

const [out, mib = '40'] = process.argv.slice(2)
if (!out) { console.error('Употреба: node throttle-write.mjs <файл> [MiB/s]'); process.exit(2) }
const rate = Number(mib) * 1048576
if (!(rate > 0)) { console.error('невалидна скорост'); process.exit(2) }
const fd = openSync(out, 'wx', 0o600)
const t0 = Date.now()
let written = 0; let sinceSync = 0
for await (const chunk of process.stdin) {
  let off = 0
  while (off < chunk.length) off += writeSync(fd, chunk, off, chunk.length - off)
  written += chunk.length; sinceSync += chunk.length
  if (sinceSync >= 32 * 1048576) { fsyncSync(fd); sinceSync = 0 }
  const wait = t0 + (written / rate) * 1000 - Date.now()
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
}
fsyncSync(fd); closeSync(fd)
console.log(`записани ${(written / 1048576).toFixed(0)} MiB за ${((Date.now() - t0) / 1000).toFixed(1)} s (${(written / 1048576 / Math.max(0.001, (Date.now() - t0) / 1000)).toFixed(1)} MiB/s)`)
EOF
cat > "$T/domino-digest.mjs" <<'EOF'
// Етап 10, репетиция на миграциите на Домино — проверка на съдържанието (САМО ЧЕТЕНЕ; отваря само подадения файл с readOnly).
//   node domino-digest.mjs snapshot <db> <out.json> [--digest]     — факти за базата; с --digest и отпечатък на съдържанието на всяка таблица
//   node domino-digest.mjs compare  <db> <before.json> [after.json] — сравнява ТЕКУЩОТО състояние с „преди“ (трябва --digest); по желание записва пълна снимка (с отпечатъци по ВСИЧКИ колони)
//   node domino-digest.mjs same     <a.json> <b.json>               — две снимки С отпечатъци са еднакви (схема, броеве, server_migrations И съдържание на всяка таблица) → втората репетиция не е променила нищо
// Отпечатъкът е независим от реда: сума по модул 2^64 от SHA-256 на всеки ред (по колоните „преди“) → не зависи от rowid след пренареждане на таблица.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const [mode, a, b, c] = process.argv.slice(2)
const WITH_DIGEST = process.argv.includes('--digest')
const MASK = (1n << 64n) - 1n
const EXPECT = {
  addedColumns: {
    profile_progress: ['domino_completed_games_count', 'domino_won_games_count'],
    campaigns: ['default_rule_domino'],
    campaign_archive_summary: ['units_from_domino'],
  },
  newTablePrefix: 'domino_',
  newMigrations: [
    '20261226_001_create_domino_store.sql',
    '20261226_002_add_domino_profile_stats_counters.sql',
    '20261226_003_campaigns_domino.sql',
    '20261226_004_campaigns_domino_reconciliation_cursor.sql',
  ],
}
const q = (name) => `"${String(name).replaceAll('"', '""')}"`
const fails = []
const pass = (m) => console.log(`  PASS  ${m}`)
const fail = (m) => { fails.push(m); console.error(`  FAIL  ${m}`) }
const finish = () => { console.log(fails.length === 0 ? '\nOK' : `\nПРОВАЛ (${fails.length})`); process.exit(fails.length === 0 ? 0 : 1) }

if (mode === 'same') {
  const x = JSON.parse(readFileSync(a, 'utf8')); const y = JSON.parse(readFileSync(b, 'utf8'))
  const eq = (m, l, r) => (JSON.stringify(l) === JSON.stringify(r) ? pass(m) : fail(`${m}: ${JSON.stringify(l)} ≠ ${JSON.stringify(r)}`))
  eq('schema_version е същата', x.schemaVersion, y.schemaVersion)
  eq('sqlite_master (схема, индекси, тригери) е еднакъв', x.schemaHash, y.schemaHash)
  eq('броят редове на всички таблици е същият', x.counts, y.counts)
  eq('server_migrations (имена И applied_at) е същата — нищо не е приложено повторно', x.migrations, y.migrations)
  eq('foreign_key_check: същият брой нарушения', x.fkViolations, y.fkViolations)
  const noDigest = [x, y].some((snap) => !snap.tables || !Object.values(snap.tables).every((t) => typeof t.digest === 'string'))
  if (noDigest) fail('снимките са без отпечатък на съдържанието (снимката „след второто“ трябва да е с --digest)')
  else {
    const names = new Set([...Object.keys(x.tables), ...Object.keys(y.tables)])
    const diff = []
    for (const t of names) {
      const l = x.tables[t]; const r = y.tables[t]
      if (!l || !r) diff.push(`${t}: липсва в ${l ? 'втората' : 'първата'} снимка`)
      else if (l.rows !== r.rows || l.digest !== r.digest || JSON.stringify(l.columns) !== JSON.stringify(r.columns)) diff.push(`${t}: ${l.rows} реда/${l.digest} → ${r.rows}/${r.digest}`)
    }
    diff.length === 0
      ? pass(`съдържанието на всички ${names.size} таблици е БАЙТ-ЗА-БАЙТ същото след първото и след второто изпълнение (брой + отпечатък на всеки ред по ВСИЧКИ колони)`)
      : diff.forEach((m) => fail(m))
  }
  finish()
}
if (!['snapshot', 'compare'].includes(mode) || !a || !b) { console.error('Употреба: виж заглавието на файла'); process.exit(2) }

const db = new DatabaseSync(a, { readOnly: true })
db.exec('PRAGMA busy_timeout = 5000;')
const tableNames = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name)
const structure = (t) => ({
  columns: db.prepare(`PRAGMA table_info(${q(t)})`).all().map((x) => ({ name: x.name, type: x.type, notnull: x.notnull, dflt: x.dflt_value, pk: x.pk })),
  fks: db.prepare(`PRAGMA foreign_key_list(${q(t)})`).all().map((f) => `${f.from}->${f.table}.${f.to}:${f.on_update}/${f.on_delete}`).sort(),
  indexes: db.prepare(`PRAGMA index_list(${q(t)})`).all().map((i) => {
    const cols = db.prepare(`PRAGMA index_info(${q(i.name)})`).all().map((x) => x.name).join(',')
    return `${i.origin === 'c' ? i.name : 'auto'}|u${i.unique}|${i.origin}|${cols}`
  }).sort(),
})
const schemaObjects = () => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
const hasRowid = (t) => { try { db.prepare(`SELECT rowid FROM ${q(t)} LIMIT 0`).all(); return true } catch { return false } }

function* rowsOf(t, cols, where) {
  const sel = cols.map(q).join(',')
  const cond = where ? ` WHERE ${where}` : ''
  const probe = db.prepare(`SELECT ${sel} FROM ${q(t)}${cond}`)
  if (typeof probe.iterate === 'function' && process.env.DIGEST_NO_ITERATE !== '1') { yield* probe.iterate(); return }
  if (!hasRowid(t)) { yield* probe.all(); return }               // WITHOUT ROWID: малки таблици — без странициране
  const page = db.prepare(`SELECT rowid AS __r, ${sel} FROM ${q(t)} WHERE rowid > ?${where ? ` AND (${where})` : ''} ORDER BY rowid LIMIT 5000`)
  let last = -9223372036854775808
  for (;;) {
    const chunk = page.all(last)
    if (chunk.length === 0) return
    for (const r of chunk) yield r
    last = chunk[chunk.length - 1].__r
  }
}
const ser = (v) => (v === null ? 'N' : typeof v === 'bigint' ? `i${v}` : typeof v === 'number' ? `n${v}` : typeof v === 'string' ? `s${v.length}:${v}` : `b${Buffer.from(v).toString('base64')}`)
function digestOf(t, cols, where) {
  let n = 0; let sum = 0n
  for (const row of rowsOf(t, cols, where)) {
    n += 1
    const h = createHash('sha256').update(cols.map((col) => ser(row[col])).join('\u001f')).digest()
    sum = (sum + h.readBigUInt64BE(0)) & MASK
  }
  return { rows: n, digest: sum.toString(16).padStart(16, '0') }
}
const countOf = (t, where) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${q(t)}${where ? ` WHERE ${where}` : ''}`).get().n)
const migrationsOf = () => (tableNames().includes('server_migrations') ? db.prepare('SELECT filename, applied_at FROM server_migrations ORDER BY filename').all().map((r) => [r.filename, r.applied_at]) : [])
function facts(withFk) {
  const counts = {}
  for (const t of tableNames()) counts[t] = countOf(t)
  return {
    takenAt: new Date().toISOString(),
    schemaVersion: Number(db.prepare('PRAGMA schema_version').get().schema_version),
    schemaHash: createHash('sha256').update(JSON.stringify(schemaObjects())).digest('hex'),
    counts,
    migrations: migrationsOf(),
    fkViolations: withFk ? db.prepare('PRAGMA foreign_key_check').all().length : null,
  }
}
const t0 = Date.now()

if (mode === 'snapshot') {
  const out = { ...facts(true), objects: schemaObjects().map((o) => `${o.type}|${o.name}|${o.tbl_name}`), tables: {} }
  for (const t of tableNames()) {
    const cols = structure(t)
    out.tables[t] = { ...cols, ...(WITH_DIGEST ? digestOf(t, cols.columns.map((x) => x.name)) : { rows: out.counts[t] }) }
  }
  writeFileSync(b, JSON.stringify(out))
  console.log(`снимка: ${Object.keys(out.tables).length} таблици, ${Object.values(out.counts).reduce((s, n) => s + n, 0)} реда, FK нарушения=${out.fkViolations}, digest=${WITH_DIGEST ? 'да' : 'не'}, ${((Date.now() - t0) / 1000).toFixed(1)} s → ${b}`)
  process.exit(0)
}

// ── compare ──
const before = JSON.parse(readFileSync(b, 'utf8'))
if (!Object.values(before.tables).every((t) => typeof t.digest === 'string')) { console.error('before.json е без --digest'); process.exit(2) }
console.log(`Сравнение на ${a} с „преди“ (${before.takenAt}); ${Object.keys(before.tables).length} таблици\n`)
const afterTables = tableNames()
const missing = Object.keys(before.tables).filter((t) => !afterTables.includes(t))
missing.length === 0 ? pass('нито една досегашна таблица не липсва') : fail(`липсват таблици: ${missing.join(', ')}`)
const newTables = afterTables.filter((t) => !(t in before.tables))
const badNew = newTables.filter((t) => !t.startsWith(EXPECT.newTablePrefix))
badNew.length === 0 ? pass(`нови таблици: ${newTables.length} (всички „${EXPECT.newTablePrefix}*“)`) : fail(`неочаквани нови таблици: ${badNew.join(', ')}`)
const nonEmpty = newTables.filter((t) => countOf(t) !== 0)
nonEmpty.length === 0 ? pass('новите таблици на Домино са празни (миграциите не засяват данни)') : fail(`непразни нови таблици: ${nonEmpty.join(', ')}`)

let dataOk = 0
const reuse = {}
const dataBad = []; const structBad = []
for (const [t, was] of Object.entries(before.tables)) {
  if (!afterTables.includes(t)) continue
  const now = structure(t)
  const wantExtra = EXPECT.addedColumns[t] ?? []
  const head = now.columns.slice(0, was.columns.length)
  const extra = now.columns.slice(was.columns.length).map((x) => x.name)
  if (JSON.stringify(head) !== JSON.stringify(was.columns)) structBad.push(`${t}: старите колони са променени`)
  if (JSON.stringify(extra) !== JSON.stringify(wantExtra)) structBad.push(`${t}: нови колони [${extra.join(',')}], очаквани [${wantExtra.join(',')}]`)
  if (JSON.stringify(now.fks) !== JSON.stringify(was.fks)) structBad.push(`${t}: външните ключове са различни`)
  if (JSON.stringify(now.indexes) !== JSON.stringify(was.indexes)) structBad.push(`${t}: индексите са различни (преди ${was.indexes.length}, сега ${now.indexes.length})`)
  const where = t === 'server_migrations' ? "filename < '20261226_'" : undefined
  const got = digestOf(t, was.columns.map((x) => x.name), where)
  if (!where && extra.length === 0) reuse[t] = got
  if (got.rows === was.rows && got.digest === was.digest) dataOk += 1
  else dataBad.push(`${t}: ${was.rows} реда/${was.digest} → ${got.rows}/${got.digest}`)
}
structBad.length === 0 ? pass('структурата на всички досегашни таблици е точно очакваната (колони, външни ключове, индекси; единствено 4-те добавяния)') : structBad.forEach((m) => fail(m))
dataBad.length === 0 ? pass(`съдържанието на всички ${dataOk} досегашни таблици е БАЙТ-ЗА-БАЙТ същото по старите колони (брой + отпечатък на всеки ред)`) : dataBad.forEach((m) => fail(m))

const now = facts(true)
const wasObjects = new Set(before.objects)
const nowObjects = new Set(schemaObjects().map((o) => `${o.type}|${o.name}|${o.tbl_name}`))
const lostObjects = [...wasObjects].filter((o) => !nowObjects.has(o))
lostObjects.length === 0 ? pass(`индексите, тригерите и изгледите са запазени (${wasObjects.size})`) : fail(`изгубени обекти: ${lostObjects.join('; ')}`)
const extraObjects = [...nowObjects].filter((o) => !wasObjects.has(o) && !o.split('|')[2].startsWith(EXPECT.newTablePrefix))
extraObjects.length === 0 ? pass('няма неочаквани нови обекти извън таблиците на Домино') : fail(`неочаквани нови обекти: ${extraObjects.join('; ')}`)

const names = now.migrations.map((m) => m[0])
const added = names.filter((n) => !before.migrations.some((m) => m[0] === n))
JSON.stringify(added) === JSON.stringify(EXPECT.newMigrations) && now.migrations.length === before.migrations.length + 4
  ? pass('server_migrations: точно четирите нови реда на Домино; старите редове (вкл. applied_at) са същите')
  : fail(`server_migrations: добавени [${added.join(', ')}]`)
const oldRowsSame = JSON.stringify(now.migrations.filter((m) => m[0] < '20261226_')) === JSON.stringify(before.migrations)
oldRowsSame ? pass('старите редове на server_migrations са непроменени') : fail('старите редове на server_migrations са променени')
now.fkViolations <= (before.fkViolations ?? 0) ? pass(`foreign_key_check: ${now.fkViolations} нарушения (преди: ${before.fkViolations}) — не са добавени нови`) : fail(`foreign_key_check: ${now.fkViolations} > преди ${before.fkViolations}`)
if (c) {
  const out = { ...now, objects: [...nowObjects], tables: {} }
  for (const t of afterTables) {
    const st = structure(t)
    out.tables[t] = { ...st, ...(reuse[t] ?? digestOf(t, st.columns.map((col) => col.name))) }
  }
  writeFileSync(c, JSON.stringify(out))
}
console.log(`\n${((Date.now() - t0) / 1000).toFixed(1)} s`)
finish()
EOF
cat > "$T/rehearse.sh" <<'EOF'
#!/usr/bin/env bash
# Етап 10 — репетиция на миграциите на Домино (20261226_001…004) върху ИЗОЛИРАНО копие на последното резервно копие.
# Употреба:  bash rehearse.sh <етап>
#   етапи по ред: preflight → extract → before → rehearse → compare → idempotent → finish ; след преглед на логовете: cleanup --yes
# Правила: всяка непремината проверка ПРЕКРАТЯВА изпълнението с код 1 (die → exit 1); грешка в команда (set -e) или в КОЯТО И ДА Е
# команда на pipeline (pipefail) също прекратява; изходът на командите се показва и се пише в лог (никакъв `| grep -v`).
# Преди ВСЕКИ натоварващ етап и двете автоматични услуги за резервно копие (pikabg-db-backup.service и pikabg-ledger-backup.service) трябва да са inactive.
# Production базата никога не се отваря: $DB е само низ, подаден на репетицията за сравнение на пътя.
set -Eeuo pipefail
umask 077
export NODE_NO_WARNINGS=1

STAGE=${1:-}
BK=${REHEARSAL_BK:-/var/backups/pikabg-db}
W=${REHEARSAL_W:-/var/tmp/domino-stage10}
CK=${REHEARSAL_CK:-/var/tmp/domino-5j/repo}
T=${REHEARSAL_T:-/var/tmp/domino-5j/rehearsal-tools}
DB=${REHEARSAL_PRODUCTION_DB:-/var/www/belot-v2/server/database/data/belot-v2.sqlite}
PSI_FILE=${REHEARSAL_PSI_FILE:-/proc/pressure/io}
LOADAVG_FILE=${REHEARSAL_LOADAVG_FILE:-/proc/loadavg}
MIN_FREE_GB=${REHEARSAL_MIN_FREE_GB:-12}
SHA=65cd78d5d295d2a368adf7be230fe51af8468766
BACKUP_UNITS="pikabg-db-backup.service pikabg-ledger-backup.service"
RATE_MIB=40
MAX_AGE_S=7200

die()  { echo "СТОП: $*" >&2; exit 1; }
warn() { echo "ВНИМАНИЕ: $*" >&2; }
info() { echo "[$(date +%T)] $*"; }
trap 'rc=$?; echo "СТОП: неочаквана грешка (код $rc) на ред $LINENO: $BASH_COMMAND" >&2' ERR

lowprio() { nice -n 19 ionice -c3 "$@"; }
need_cmds() { local c; for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "липсва команда: $c"; done; }
mark() { : > "$W/.done-$1"; }
need() { [ -e "$W/.done-$1" ] || die "първо изпълни етап '$1' (bash $0 $1)"; }

# Показва изхода, пише го в лог и ПРЕКРАТЯВА при ненулев код на коя да е команда в pipeline-а (pipefail).
run_logged() {
  local log=$1 rc=0
  shift
  "$@" 2>&1 | tee "$log" || rc=$?
  [ "$rc" -eq 0 ] || die "завърши с код $rc: $* (виж $log)"
}

minute() { echo $((10#${REHEARSAL_MINUTE:-$(date +%M)})); }
window_guard() {   # без аргумент: не в прозореца на копието :38–:46; „start“: старт само между :47 и :20
  local m
  m=$(minute)
  if [ "${1:-}" = start ]; then
    if (( m >= 21 && m <= 46 )); then die "старт само между :47 и :20 (сега :$m) — ходът е ≈ 15–25 min и трябва да приключи преди :38"; fi
  else
    if (( m >= 38 && m <= 46 )); then die "прозорец на резервното копие (:38–:46, сега :$m) — изчакай до :47 и повтори САМО този етап (завършените не се повтарят)"; fi
  fi
}
psi_value() { awk -v k="$1" -v f="$2" '$1 == k { for (i = 2; i <= NF; i++) { split($i, a, "="); if (a[1] == f) print a[2] } }' "$PSI_FILE"; }
load_guard() {
  local l1 v s
  l1=$(awk '{ print $1 }' "$LOADAVG_FILE")
  awk -v l="$l1" 'BEGIN { exit !(l <= 2.0) }' || die "натоварване load1=$l1 > 2,0"
  if [ -r "$PSI_FILE" ]; then
    v=$(psi_value full avg10)
    s=$(psi_value some avg10)
    [ -n "$v" ] || die "не мога да прочета PSI full avg10 от $PSI_FILE"
    awk -v v="$v" 'BEGIN { exit !(v <= 5.0) }' || die "PSI io full avg10=$v > 5"
    info "load1=$l1  PSI io: full avg10=$v  some avg10=$s"
  else
    warn "няма $PSI_FILE — PSI не е проверен"
  fi
}

# И двете автоматични услуги за резервно копие трябва да са заредени и inactive (oneshot: между изпълненията са inactive; по време на копие — activating/active).
backup_guard() {
  local u load active
  for u in $BACKUP_UNITS; do
    load=$(systemctl show -p LoadState --value "$u")
    [ "$load" = loaded ] || die "услугата $u не е заредена (LoadState=$load) — не мога да потвърдя, че не върви"
    active=$(systemctl show -p ActiveState --value "$u")
    [ "$active" = inactive ] || die "услугата $u е '$active' (трябва inactive) — изчакай края на копието и повтори САМО този етап"
    info "$u: inactive"
  done
}
heavy_guard() { window_guard; load_guard; backup_guard; }

# Най-новото ПЪЛНО копие = най-новият манифест (пише се последен, след всички проверки на pikabg-db-backup).
select_backup() {
  local manifest info stamp name bytes ep age
  manifest=$(find "$BK" -maxdepth 1 -type f -name 'belot-v2-*.manifest.json' | sort | tail -n 1)
  [ -n "$manifest" ] || die "няма манифест в $BK"
  info=$(node -e '
    const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    if (!m.stamp || !m.db_archive || !m.db_archive_bytes) throw new Error("непълен манифест")
    console.log([m.stamp, m.db_archive, m.db_archive_bytes].join(" "))' "$manifest")
  read -r stamp name bytes <<<"$info"
  [[ "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || die "невалиден stamp: $stamp"
  [[ "$name" =~ ^belot-v2-[0-9]{8}T[0-9]{6}Z\.sqlite\.zst$ ]] || die "невалидно име на архив: $name"
  [ -f "$BK/$name" ] || die "липсва архив $BK/$name"
  [ -f "$BK/$name.sha256" ] || die "липсва $name.sha256 — непълно копие"
  [ "$(stat -c %s "$BK/$name")" = "$bytes" ] || die "размерът на архива не съвпада с манифеста ($bytes B)"
  ep=$(date -u -d "${stamp:0:4}-${stamp:4:2}-${stamp:6:2} ${stamp:9:2}:${stamp:11:2}:${stamp:13:2}" +%s)
  age=$(( $(date -u +%s) - ep ))
  (( age >= 0 && age <= MAX_AGE_S )) || die "копието е на възраст ${age} s (допустимо до ${MAX_AGE_S} s)"
  M_FILE=$manifest; M_STAMP=$stamp; M_NAME=$name; M_ARCH="$BK/$name"; M_BYTES=$bytes; M_AGE=$age
}
verify_archive() {
  info "sha256sum -c …"
  ( cd "$BK" && lowprio sha256sum -c "$M_NAME.sha256" ) || die "sha256 на архива не съвпада"
  info "zstd -t …"
  lowprio zstd -t "$M_ARCH" || die "zstd -t: архивът е повреден"
}
journal_check() {   # допълнителна проверка (решава манифестът)
  local last=""
  if command -v journalctl >/dev/null 2>&1; then
    last=$(journalctl -u pikabg-db-backup -n 300 --no-pager 2>/dev/null | grep -E '\[backup\] SUCCESS' | tail -n 1 || true)
  fi
  if [ -n "$last" ]; then info "последен SUCCESS в журнала: $last"; else warn "не намерих ред „[backup] SUCCESS“ в журнала на pikabg-db-backup (допълнителна проверка; решава манифестът)"; fi
}

stage_preflight() {
  window_guard start
  need_cmds git node zstd sha256sum nice ionice find sort tail awk df stat date tee cp systemctl
  [ "$(git -C "$CK" rev-parse HEAD)" = "$SHA" ] || die "checkout $CK не е на $SHA"
  [ -z "$(git -C "$CK" status --short)" ] || die "checkout $CK не е чист"
  local n avail
  n=$(find "$CK/server/database/migrations" -maxdepth 1 -name '20261226_00*.sql' | wc -l)
  [ "$n" -eq 4 ] || die "очаквах 4 миграции на Домино в checkout-а, намерени: $n"
  [ -f "$CK/server/scripts/dominoStage10MigrationRehearsal.ts" ] || die "липсва скриптът на репетицията в checkout-а"
  [ -f "$CK/server/node_modules/tsx/package.json" ] || die "липсва tsx в $CK/server/node_modules (npm ci в checkout-а)"
  node -e "require('node:sqlite')" || die "node:sqlite не е наличен в този Node"
  [ -f "$T/throttle-write.mjs" ] && [ -f "$T/domino-digest.mjs" ] || die "липсват инструментите в $T"
  node --check "$T/throttle-write.mjs" || die "синтактична грешка в throttle-write.mjs"
  node --check "$T/domino-digest.mjs" || die "синтактична грешка в domino-digest.mjs"
  avail=$(df -BG --output=avail "$(dirname "$W")" | tail -n 1 | tr -dc 0-9)
  [ -n "$avail" ] || die "не мога да определя свободното място"
  if (( avail < MIN_FREE_GB )); then die "свободно място ${avail} GB < ${MIN_FREE_GB} GB"; fi
  [ ! -e "$W" ] || die "$W вече съществува (стара репетиция? след преглед: bash $0 cleanup --yes)"
  load_guard
  backup_guard
  select_backup
  info "копие: stamp=$M_STAMP  възраст=${M_AGE} s  архив=$M_ARCH ($M_BYTES B)  свободно=${avail} GB"
  verify_archive
  journal_check
}

stage_extract() {
  stage_preflight
  heavy_guard   # непосредствено преди записа: прозорец, натоварване и двете услуги за копие
  mkdir -p "$W"
  : > "$W/.rehearsal-workdir"
  if [ -e "$CK/server/database/data" ]; then : > "$W/.ck-data-existed"; fi   # за контрола в 'finish'
  echo "$M_STAMP $M_NAME" > "$W/selected.txt"
  info "разархивиране на $M_NAME със ${RATE_MIB} MiB/s (fsync на всеки 32 MiB) …"
  run_logged "$W/extract.log" extract_cmd
  local size
  size=$(stat -c %s "$W/copy.sqlite")
  (( size >= M_BYTES )) || die "разархивираният файл ($size B) е по-малък от архива ($M_BYTES B)"
  info "copy.sqlite = $size B"
  if [ -r "$PSI_FILE" ]; then info "PSI io след записа: $(tr '\n' ' ' < "$PSI_FILE")"; fi
  mark extract
}
extract_cmd() { lowprio zstd -dc "$M_ARCH" | node "$T/throttle-write.mjs" "$W/copy.sqlite" "$RATE_MIB"; }

stage_before() {
  need extract; heavy_guard
  run_logged "$W/before.log" lowprio node "$T/domino-digest.mjs" snapshot "$W/copy.sqlite" "$W/before.json" --digest
  local fk
  fk=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).fkViolations)' "$W/before.json")
  [ "$fk" = 0 ] || die "копието има $fk нарушения на външни ключове ПРЕДИ миграциите (резервните копия се валидират с 0) — не продължавай; кажи на собственика"
  mark before
}

rehearsal_cmd() {
  cd "$CK/server" && lowprio env -i PATH="$PATH" HOME="${HOME:-/root}" TMPDIR="$W" NODE_NO_WARNINGS=1 NODE_ENV=measure \
    node --import tsx scripts/dominoStage10MigrationRehearsal.ts --copy="$W/copy.sqlite" --production-db="$DB"
}
stage_rehearse() {
  need before; heavy_guard
  run_logged "$W/rehearsal-1.log" rehearsal_cmd
  grep -q 'РЕПЕТИЦИЯТА МИНА' "$W/rehearsal-1.log" || die "в изхода няма „РЕПЕТИЦИЯТА МИНА“ (виж $W/rehearsal-1.log)"
  grep -q 'чакат: 4' "$W/rehearsal-1.log" || die "очаквах „чакат: 4“ при първото пускане — копието не е в състоянието преди Домино (виж $W/rehearsal-1.log)"
  mark rehearse
}

stage_compare() {
  need rehearse; heavy_guard
  run_logged "$W/compare.log" lowprio node "$T/domino-digest.mjs" compare "$W/copy.sqlite" "$W/before.json" "$W/after1.json"
  mark compare
}

stage_idempotent() {
  need compare; heavy_guard
  run_logged "$W/rehearsal-2.log" rehearsal_cmd
  grep -q 'РЕПЕТИЦИЯТА МИНА' "$W/rehearsal-2.log" || die "в изхода на второто пускане няма „РЕПЕТИЦИЯТА МИНА“"
  grep -q 'нищо не чака' "$W/rehearsal-2.log" || die "второто пускане е намерило чакащи миграции"
  grep -q 'повторното пускане не прилага нищо' "$W/rehearsal-2.log" || die "второто пускане не потвърждава „не прилага нищо“"
  run_logged "$W/after2.log" lowprio node "$T/domino-digest.mjs" snapshot "$W/copy.sqlite" "$W/after2.json" --digest
  run_logged "$W/same.log" node "$T/domino-digest.mjs" same "$W/after1.json" "$W/after2.json"
  mark idempotent
}

stage_finish() {
  need idempotent
  need_cmds pgrep git cp
  [ -z "$(git -C "$CK" status --short)" ] || die "checkout-ът $CK е променен по време на репетицията"
  if [ ! -e "$W/.ck-data-existed" ] && [ -e "$CK/server/database/data" ]; then die "по време на репетицията в checkout-а е създадена папка database/data"; fi
  if pgrep -af 'dominoStage10MigrationRehearsal|domino-digest|throttle-write' >/dev/null; then die "има останали процеси на репетицията"; fi
  local r
  r="$(dirname "$T")/rehearsal-results-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$r"
  cp "$W"/selected.txt "$W"/extract.log "$W"/before.log "$W"/rehearsal-1.log "$W"/compare.log "$W"/rehearsal-2.log "$W"/after2.log "$W"/same.log \
     "$W"/before.json "$W"/after1.json "$W"/after2.json "$r"/
  ls -l "$r"
  if [ -r "$PSI_FILE" ]; then info "PSI io: $(tr '\n' ' ' < "$PSI_FILE")"; fi
  df -h "$(dirname "$W")"
  mark finish
  echo "Резултатите са в $r. След преглед на логовете: bash $0 cleanup --yes"
}

stage_cleanup() {
  [[ "$W" == */domino-stage10 ]] || die "неочакван път на работната папка: $W"
  [ -d "$W" ] || die "няма $W"
  [ -e "$W/.rehearsal-workdir" ] || die "$W не е създадена от тази процедура"
  [ "${2:-}" = --yes ] || die "изтриване на $W (≈ 2,4 GB): добави --yes — само след преглед на логовете и етап 'finish'"
  if [ ! -e "$W/.done-finish" ] && [ "${3:-}" != --force ]; then die "етап 'finish' не е завършен — резултатите не са запазени; добави --force, за да изтриеш въпреки това"; fi
  rm -rf -- "$W"
  info "изтрита е $W"
  df -h "$(dirname "$W")"
}

case "$STAGE" in
  preflight)  stage_preflight ;;
  extract)    stage_extract ;;
  before)     stage_before ;;
  rehearse)   stage_rehearse ;;
  compare)    stage_compare ;;
  idempotent) stage_idempotent ;;
  finish)     stage_finish ;;
  cleanup)    stage_cleanup "$@" ;;
  *)          die "употреба: bash $0 {preflight|extract|before|rehearse|compare|idempotent|finish|cleanup --yes}" ;;
esac
info "ЕТАП '$STAGE' — ОК"
EOF
node --check "$T/throttle-write.mjs" && node --check "$T/domino-digest.mjs" && bash -n "$T/rehearse.sh" && echo "инструментите са синтактично цели" || echo "СТОП: синтактична грешка — не продължавай"
```

### Етапи (всеки — след изричното „старт“; всеки спира с код 1 при проблем и пише `СТОП: …`)

| Етап | Команда | Какво прави | Тежест |
|---|---|---|---|
| 1 | `bash "$T/rehearse.sh" preflight` | всички проверки от раздел 2 (само четене; нищо не създава); избира най-новия манифест; `sha256sum -c` и `zstd -t` на архива | ниска (чете компресирания файл) |
| 2 | `bash "$T/rehearse.sh" extract` | повтаря `preflight`, после разархивира **само DB архива** в `/var/tmp/domino-stage10/copy.sqlite` със 40 MiB/s и `fsync` на 32 MiB | **единствената тежка стъпка**, ≈ 1–2 min |
| 3 | `bash "$T/rehearse.sh" before` | „преди“: отпечатък на съдържанието на всяка таблица (`before.json`); спира, ако копието вече има FK нарушения | ниска, ≈ 1–4 min |
| 4 | `bash "$T/rehearse.sh" rehearse` | репетицията през същия runner като сървъра; изисква „чакат: 4“ и „РЕПЕТИЦИЯТА МИНА“ | ниска |
| 5 | `bash "$T/rehearse.sh" compare` | съдържанието след миграциите спрямо „преди“; записва пълна снимка с отпечатъци `after1.json` | ниска |
| 6 | `bash "$T/rehearse.sh" idempotent` | второ пускане (изисква „нищо не чака“ и „повторното пускане не прилага нищо“), нова пълна снимка `after2.json` и `same after1 after2`: схема, броеве, `server_migrations` **и съдържание на всяка таблица** | ниска |
| 7 | `bash "$T/rehearse.sh" finish` | контрол (checkout чист, няма `database/data`, няма останали процеси), копира логовете и `*.json` в `/var/tmp/domino-5j/rehearsal-results-<UTC>` | незначителна |
| — | `bash "$T/rehearse.sh" cleanup --yes` | изтрива `/var/tmp/domino-stage10` (≈ 2,4 GB) — **само след преглед на логовете**; отказва без `--yes`, при чужд път, без маркер на процедурата, или ако `finish` не е завършен (`--force`) | незначителна |

Ако етап спре с `СТОП`, **не го заобикаляйте**: отстранете причината и повторете САМО този етап (завършените етапи не се повтарят; `extract` не се повтаря върху съществуваща папка — първо `cleanup --yes --force`). Спиране по прозореца `:38–:46` е нормално — продължете след `:47`.

Втори терминал по време на етапи 2–6 (спрете с `Ctrl+C` в първия терминал при `elMax` над 147,3 ms или оплаквания; `full avg10` над 5 скриптът налага сам преди всеки етап):

```bash
watch -n 2 'cat /proc/loadavg; echo; cat /proc/pressure/io; echo; cat /proc/pressure/cpu'
```

Очаквано: етап 4 — „чакат: 4“, всички `PASS`, **времето за прилагане** (добавя се към рестарта при deploy); етап 5 — всички `PASS` и `OK` (нито една таблица не липсва; точно 7 нови таблици `domino_*`, празни; структурата на старите таблици е същата освен четирите очаквани нови колони; съдържанието на всички стари таблици е същото по старите колони; индексите и тригерите са запазени; `server_migrations` има точно четирите нови реда; няма нови FK нарушения); етап 6 — `same` → `OK`.

Ако `003` даде „unable to open database file“: SQLite не е намерил записваема временна папка (пренаписването на таблици използва временни файлове) — скриптът задава `TMPDIR=/var/tmp/domino-stage10`; проверете, че папката е записваема. Повторният опит е безопасен: регистърът пази вече приложените `001`/`002`, а паднала миграция се връща изцяло назад.

След края — корелация по минути с `[perf-minute]` (както след `analysis`): `elMax`/`snapW` в минутите на разархивирането и на репетицията спрямо базата 60,8–147,3 ms.

## 4. Инструментите (за справка)

- `rehearse.sh` — етапният скрипт (`set -Eeuo pipefail`; `die` → `exit 1`; `run_logged` показва изхода, пише лога и спира при ненулев код на коя да е команда в pipeline-а).
- `throttle-write.mjs` — записва stdin в нов файл (`wx`) с ограничена скорост и `fsync` на всеки 32 MiB.
- `domino-digest.mjs` — **само четене** (`readOnly`): `snapshot` (факти + по желание отпечатък на съдържанието), `compare` (текущо състояние срещу „преди“, с очакванията за точно тези четири миграции; записва пълна снимка „след“), `same` (две снимки с отпечатъци са еднакви — схема, броеве, `server_migrations` и съдържание на всяка таблица). Отпечатъкът е независим от реда на редовете (сума по модул 2^64 от SHA-256 на всеки ред), затова не се влияе от пренареждането на таблиците при `003`/`004`.
- `dominoStage10MigrationRehearsal.ts` — вече е в checkout-а на `65cd78d5`; вика същия `ensureServerDatabaseReady` като сървъра.

Пълният текст на трите инструмента е в блоковете `cat > … <<'EOF'` на Част А.

## 5. Резултати от изпълнението на VPS (29.12.2026, изпълнено от собственика; одобрено от него като част от предпусковите проверки)

Всички етапи (`preflight` → `extract` → `before` → `rehearse` → `compare` → `idempotent` → `finish` → `cleanup`) са минали успешно, без `СТОП`. Резервно копие: **`20261229T114100Z`** (часовото копие на `:41`). Checkout: `65cd78d5`; production остава на `64cb6dce`.

| Показател | Резултат | Критерий (одобрен) | Оценка |
|---|---|---|---|
| Прилагане на `20261226_001…004` (печата репетицията) | **1,12 s** | ≤ 10 s | приемливо (≈ 9× запас) |
| Стари таблици | **181**, всички запазени | нито една не липсва, структурата е същата освен 4-те очаквани колони | `PASS` |
| Записи в старите таблици | **3 395 059**, съдържанието по старите колони е същото (отпечатък на всеки ред) | без разлика | `PASS` |
| Структурни обекти (индекси, тригери, изгледи) | **573**, всички запазени, няма неочаквани нови | без загуба | `PASS` |
| Нови таблици | **7** (`domino_*`), празни | само `domino_*`, празни | `PASS` |
| `integrity_check` | OK | OK | `PASS` |
| Нарушения на външни ключове | **0** (и „преди“, и „след“) | не по-вече от „преди“ | `PASS` |
| `compare` (миграциите спрямо „преди“) | всички проверки `PASS` | — | `PASS` |
| `idempotent` (второ пускане + `same`) | всички проверки `PASS`: нищо не е приложено повторно; схема, броеве, `server_migrations` (вкл. `applied_at`) и съдържанието на всяка таблица са същите | — | `PASS` |
| `finish` и `cleanup` | OK; работната папка е изтрита | — | `PASS` |
| След края | свободно място **28 GB**; PSI `io` **0** | — | без остатъци |

**Какво означава.** Върху реални данни от последното резервно копие четирите миграции завършват без грешка, не губят и не променят нито един стар ред, индекс или тригер, не добавят данни, оставят базата цяла (`integrity_check`, 0 FK нарушения) и са идемпотентни. Опасенията от раздел 1 — `DROP TABLE` при `003`/`004` да загуби индекси или да каскадира редове, и пълният проход на `CHECK` при `002` — не се потвърдиха.

**Ограничения на извода (честно):**
1. Данните са до `:41` на копието; при реалния deploy ще има по-нови.
2. Копието е току-що записано и четено — вероятно топъл кеш; при реалния рестарт базата може да е „студена“ и миграциите — малко по-бавни (1,12 s е ориентир, не гаранция).
3. Репетицията е върху изолирано копие. При реалния deploy сървърът е спрян по време на миграциите (`pm2 stop` → `pm2 restart`), така че конкурентни писатели няма; това не е измервано.
4. **Не са докладвани:** обща продължителност и време на `extract`; PSI/`elMax`/`snapW` в минутите на репетицията (корелация по минути с `[perf-minute]`).
5. Не е правена репетиция на самия Smart Deploy и на `pm2 restart` — те се случват за първи път при реалния deploy (виж плана в `docs/domino-stage10-runbook.md`, раздел 5).
