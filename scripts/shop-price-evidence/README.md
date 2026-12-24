# Доказателства за цените в магазина (само за четене)

Цел: преди активиране на „Празнични оферти“ да се види какви са цените на пакетите жълтици, VIP и комбинираните пакети, кога са пипани за последно и по какви цени е купувано през последните 30 дни. **Нищо не се пише в базата. Историята на цените НЕ се попълва автоматично** — резултатът е само доказателство за човешка преценка.

Файлове:
- `price-evidence.sql` — 5 секции (`-- @@ име`): `0_sanity`, `1_current`, `2_paid_prices_30d`, `3_per_product_summary`, `4_offered_prices_30d`. Работи върху сегашната production схема (не ползва колони от промоциите).
- `run-readonly-sql.mjs` — пуска SQL-а през `node:sqlite` с `readOnly: true` и `PRAGMA query_only` (не трябва `sqlite3`).

## Как се пуска на VPS

Пътят на базата по скриптовете за backup: `/var/www/belot-v2/server/database/data/belot-v2.sqlite` (провери го: `ls -l`).

**Препоръчано — върху копие на последния backup (нулево влияние върху живата база, без WAL/lock въпроси; данните са до 1 ч стари):**
```bash
f=$(ls -t /var/backups/pikabg-db/belot-v2-*.sqlite.zst | head -1); echo "$f"
mkdir -p /tmp/price-evidence && zstd -dc "$f" > /tmp/price-evidence/snapshot.sqlite
cd /var/www/belot-v2 && node scripts/shop-price-evidence/run-readonly-sql.mjs /tmp/price-evidence/snapshot.sqlite
rm -rf /tmp/price-evidence          # няма лични данни в изхода, но копието е цяла база
```

**Върху живата база (само четене; без копие):**
```bash
cd /var/www/belot-v2 && node scripts/shop-price-evidence/run-readonly-sql.mjs server/database/data/belot-v2.sqlite
# или с sqlite3, ако е инсталиран:
sqlite3 -readonly -header -column server/database/data/belot-v2.sqlite < scripts/shop-price-evidence/price-evidence.sql
```
Не ползвай `immutable=1` върху жива WAL база (игнорира WAL и дава остарели данни). Без `sudo`/писане във `database/`.

Резултат като JSON за прикачване: добави `--json > evidence.json`.

## Как се чете резултатът
- `0_sanity` — `shop_promotion_migrations_applied` трябва да е `0` преди deploy-а (нищо от промоциите още го няма).
- `1_current` — текуща цена, жълтици/VIP дни, `updated_at` (UTC). Колоната `not_written_for_30d_indication_only` е **само индикация**: `yes` означава, че редът не е записван над 30 дни (виж по-долу какво доказва и какво не). VIP цените са в `admin_settings`; ред без запис = важи стойността от кода (789/3989/6989, статус `default-in-code`).
- `2_paid_prices_30d` — всички различни цени, по които е **платено** през последните 30 дни (по продукт и съдържание), с брой и първа/последна дата.
- `3_per_product_summary` — за всеки продукт текуща цена + `updated_at` срещу платените цени; `evidence_of_change = YES` = има покупка по цена/съдържание, различни от текущите, т.е. **доказана** смяна в прозореца. `no` НЕ доказва липса на смяна (липсата на покупки не е доказателство).
- `4_offered_prices_30d` — цените на всички **започнати** покупки (вкл. pending/canceled/failed): какво е виждал купувачът.

## Дали всички административни промени на цените обновяват `updated_at` (проверка по кода)

| Път за запис | Къде | `updated_at` |
|---|---|---|
| Админ запис на пакет жълтици (цена, жълтици, статус…) | `coinPackageStore.ts` `upsertPackageStatement` (`INSERT … ON CONFLICT(package_key) DO UPDATE`) | ✔ `updated_at = CURRENT_TIMESTAMP` |
| Смяна на статус / видимост в лобито / „топ оферта“ | `coinPackageStore.ts` (3 `UPDATE`-а) | ✔ (обновяват и при непромяна на цената → само по-консервативно) |
| Админ запис на комбиниран пакет | `shopBundlePackageStore.ts` `upsertPackageStatement` | ✔ |
| Смяна на статус на комбиниран пакет | `shopBundlePackageStore.ts` `updateStatusStatement` | ✔ |
| VIP цени (30/180/365) | `adminSettingsStore.ts` `upsertSettingStatement` (единственият път; `index.ts` не пише цени директно) | ✔ per ключ |
| Изтриване на пакет | `deletePackageStatement` | — реда го няма; нов пакет получава нов ред с нов `updated_at` и собствена (кратка) история |

Други писачи в `admin_settings` (`belotVisualOverrideStore`, `missionStore`, `profileDeletionHistoryGuard`) пипат само неценово-ключове (визуални настройки, дата на мисиите, брояч), не `vip_price_*`.

**Празнини (поради които `updated_at` е индикация, не доказателство):**
1. Ръчен SQL / скрипт / миграция може да промени цена без да пипне `updated_at` (в `server/src` и `scripts/` няма такъв за цените; старите миграции `20260517_001/002` правят `DELETE`+`INSERT`, т.е. нов ред с `updated_at` по подразбиране).
2. Ако цената е сменена и върната между две проверки, `updated_at` ще е по-нов, но стойността — същата (консервативно: ще изглежда „променена“).
3. `updated_at` пази само ПОСЛЕДНАТА промяна — никога не казва какво е било преди нея.
4. Изтрит и създаден наново пакет не носи история.
5. Не се записва кой и защо е променил цената (няма одит на цени).

Заключение: **всички пътища на приложението обновяват `updated_at`**; това обаче доказва само „тази цена е в сила поне от `updated_at`“, и то при допускането, че няма ръчни записи извън приложението.

## Проверка на архивните бази

Виж **[ARCHIVE-PROOF.md](ARCHIVE-PROOF.md)** — целева проверка за 21-те продукта с минимално теглене (`price-history-proof.mjs` + `fetch-probe.sh`), с реалната политика за съхранение: ≤ 24 ч всички, 24 ч–14 д най-новата във всеки **6-часов** интервал, 14–90 д най-новата за деня (по-ранното ми твърдение „почасово за 14 дни“ беше грешно и е поправено там).
