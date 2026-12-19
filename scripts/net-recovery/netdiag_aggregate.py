#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Агрегатор на телеметрията `[net-diag]` на net-recovery — еквивалент на jq заявката от docs/net-recovery/RUNBOOK.md §3.2.
Само стандартната библиотека на Python 3.6+ (без jq и без други зависимости). Само ЧЕТЕ: stdin или файл; нищо не пише и не пипа production.

Употреба (на VPS, read-only):
    tail -n 2000000 "$PM2OUT" | python3 netdiag_aggregate.py            # JSON масив, групиран по build x layout x флагове
    tail -n 2000000 "$PM2OUT" | python3 netdiag_aggregate.py --check    # + проверка по PLAN §4, G2, т. 3 (в stderr; код 1 при разминаване)
    python3 netdiag_aggregate.py --selftest                              # вградени синтетични данни с предварително изчислени очаквания

Правила (същите като в jq):
  * само редове, започващи с `[net-diag] `, чието тяло е JSON обект;
  * обобщаващите редове при лимита на обема ({"at":…,"suppressed":N,"windowMs":…}) се пропускат (иначе дават група с build=null);
  * пропускат се и редове без `build`;
  * групиране по (build, layout, сортираните имена на флаговете, свързани със ","), групите са подредени по този ключ;
  * visH_* = сума на видимите секунди / 3600; *_per100h = reloadAuto / visH * 100, или null при visH = 0.
"""
import io
import json
import sys

PREFIX = '[net-diag] '
COUNTERS = ('lb_reloadAuto', 'lb_softOk', 'lb_retryClick', 'lb_retryOk', 'lu_reloadAuto', 'lu_softOk',
            'unresolved', 'watchdog', 'wakeSuspect', 'liveAbandon')


def nz(value):
    """jq `// 0`: null/false -> 0."""
    return 0 if value is None or value is False else value


def pick(obj, *path):
    """Безопасно `.a.b`: липсващо или не-обект по пътя -> None."""
    current = obj
    for key in path:
        if not isinstance(current, dict):
            return None
        current = current.get(key)
    return current


def tidy(number):
    """Като jq: цяло число без ".0"."""
    if isinstance(number, float) and number.is_integer():
        return int(number)
    return number


def parse_lines(lines):
    rows = []
    stats = {'lines': 0, 'net_diag': 0, 'malformed': 0, 'suppressed': 0, 'no_build': 0}
    for raw in lines:
        stats['lines'] += 1
        if not raw.startswith(PREFIX):
            continue
        stats['net_diag'] += 1
        try:
            obj = json.loads(raw[len(PREFIX):])
        except ValueError:
            stats['malformed'] += 1
            continue
        if not isinstance(obj, dict):
            stats['malformed'] += 1
            continue
        if obj.get('suppressed') is not None:
            stats['suppressed'] += 1
            continue
        if obj.get('build') is None:
            stats['no_build'] += 1
            continue
        rows.append(obj)
    return rows, stats


def group_key(row):
    flags = row.get('f')
    names = sorted(str(name) for name in flags) if isinstance(flags, list) else []
    return (row.get('build'), row.get('layout'), ','.join(names))


def sort_key(key):
    # jq: null < низове; ключовете са (build, layout, флагове)
    return tuple((0, '') if part is None else (1, str(part)) for part in key)


def aggregate(rows):
    groups = {}
    for row in rows:
        groups.setdefault(group_key(row), []).append(row)
    result = []
    for key in sorted(groups, key=sort_key):
        members = groups[key]
        item = {'build': key[0], 'layout': key[1], 'flags': key[2], 'pages': len(members),
                'visH_lb': tidy(sum(nz(pick(r, 'vis', 'lb')) for r in members) / 3600),
                'visH_lu': tidy(sum(nz(pick(r, 'vis', 'lu')) for r in members) / 3600)}
        for name in COUNTERS:
            item[name] = tidy(sum(nz(pick(r, 'c', name)) for r in members))
        for prefix in ('lb', 'lu'):
            hours = item['visH_' + prefix]
            item[prefix + '_reloadAuto_per100h'] = tidy(item[prefix + '_reloadAuto'] / hours * 100) if hours > 0 else None
        result.append(item)
    return result


def check(rows, groups, stats):
    """PLAN §4, G2, т. 3: няма група с build=null; броят страници съвпада с броя редове `[net-diag]` с build."""
    pages = sum(item['pages'] for item in groups)
    problems = []
    if any(item['build'] is None for item in groups):
        problems.append('има група с build=null')
    if pages != len(rows):
        problems.append('сумата на pages (%d) != редовете с build (%d)' % (pages, len(rows)))
    expected = stats['net_diag'] - stats['malformed'] - stats['suppressed'] - stats['no_build']
    if expected != len(rows):
        problems.append('редовете [net-diag] без обобщаващи/повредени/без build (%d) != обработените (%d)' % (expected, len(rows)))
    sys.stderr.write('[check] редове общо=%d [net-diag]=%d с build=%d обобщаващи(suppressed)=%d без build=%d повредени=%d групи=%d страници=%d\n' % (
        stats['lines'], stats['net_diag'], len(rows), stats['suppressed'], stats['no_build'], stats['malformed'], len(groups), pages))
    for problem in problems:
        sys.stderr.write('[check] ГРЕШКА: %s\n' % problem)
    sys.stderr.write('[check] %s\n' % ('OK' if not problems else 'НЕУСПЕХ'))
    return not problems


SELFTEST_LINES = [
    'някакъв друг ред от журнала',
    '[net-diag] {"v":1,"at":1,"build":"aaaa1111","layout":"m","standalone":0,"vis":{"lb":3600,"lu":1800,"ot":0},"f":[],"c":{"lb_outage":2,"lb_softOk":1,"lb_reloadAuto":1},"h":[0,1,0,0,0,0]}',
    '[net-diag] {"v":1,"at":2,"build":"aaaa1111","layout":"m","standalone":0,"vis":{"lb":1800,"lu":0,"ot":10},"f":[],"c":{"lb_reloadAuto":1,"lb_retryClick":2,"lb_retryOk":1},"h":[0,0,0,0,0,0]}',
    '[net-diag] {"v":1,"at":3,"build":"aaaa1111","layout":"m","standalone":0,"vis":{"lb":7200,"lu":3600,"ot":0},"f":["telemetry","ludoCtx"],"c":{"lb_softOk":5,"lu_softOk":3,"watchdog":1},"h":[0,0,0,0,0,0]}',
    '[net-diag] {"v":1,"at":4,"build":"aaaa1111","layout":"m","standalone":1,"vis":{"lb":0,"lu":3600,"ot":0},"f":["ludoCtx","telemetry"],"c":{"lu_reloadAuto":1,"wakeSuspect":2,"liveAbandon":1,"unresolved":1},"h":[0,0,0,0,0,0]}',
    '[net-diag] {"v":1,"at":5,"build":"bbbb2222","layout":"d","standalone":0,"vis":{"lb":0,"lu":0,"ot":100},"f":[],"c":{},"h":[0,0,0,0,0,0]}',
    '[net-diag] {"at":6,"suppressed":3,"windowMs":60000}',
    '[net-diag] {"v":1,"at":7,"layout":"m","vis":{"lb":10,"lu":0,"ot":0},"f":[],"c":{}}',
    '[net-diag] {това не е json',
    '[net-diag] [1,2,3]',
]


def selftest():
    rows, stats = parse_lines(SELFTEST_LINES)
    groups = aggregate(rows)
    expected_stats = {'lines': 10, 'net_diag': 9, 'malformed': 2, 'suppressed': 1, 'no_build': 1}
    assert stats == expected_stats, (stats, expected_stats)
    assert len(rows) == 5 and [g['pages'] for g in groups] == [2, 2, 1], [g['pages'] for g in groups]
    a, b, c = groups
    # Очакванията са изчислени на ръка, независимо от кода по-горе.
    assert (a['build'], a['layout'], a['flags']) == ('aaaa1111', 'm', ''), a
    assert a['visH_lb'] == 1.5 and a['visH_lu'] == 0.5, a
    assert (a['lb_reloadAuto'], a['lb_softOk'], a['lb_retryClick'], a['lb_retryOk'], a['lu_reloadAuto']) == (2, 1, 2, 1, 0), a
    assert abs(a['lb_reloadAuto_per100h'] - 2 / 1.5 * 100) < 1e-9 and a['lu_reloadAuto_per100h'] == 0, a
    assert (b['build'], b['layout'], b['flags']) == ('aaaa1111', 'm', 'ludoCtx,telemetry'), b  # флаговете са сортирани; и двата реда в една група
    assert b['visH_lb'] == 2 and b['visH_lu'] == 2, b
    assert (b['lb_softOk'], b['lu_softOk'], b['lu_reloadAuto'], b['watchdog'], b['wakeSuspect'], b['liveAbandon'], b['unresolved']) == (5, 3, 1, 1, 2, 1, 1), b
    assert b['lb_reloadAuto_per100h'] == 0 and b['lu_reloadAuto_per100h'] == 50, b
    assert (c['build'], c['layout']) == ('bbbb2222', 'd') and c['visH_lb'] == 0 and c['lb_reloadAuto_per100h'] is None and c['lu_reloadAuto_per100h'] is None, c
    assert all(item['build'] is not None for item in groups)
    assert check(rows, groups, stats), 'check трябва да е OK'
    # групи, подредени по (build, layout, флагове) и без нито една с build=null
    assert [(g['build'], g['flags']) for g in groups] == [('aaaa1111', ''), ('aaaa1111', 'ludoCtx,telemetry'), ('bbbb2222', '')]
    sys.stderr.write('selftest: OK (3 групи, 5 страници; пропуснати: 1 обобщаващ, 1 без build, 2 повредени)\n')


def utf8_streams():
    """Съобщенията са на български: при локал без UTF-8 (LANG=C, Python 3.6) обикновеният print би хвърлил UnicodeEncodeError."""
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True)
    sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace', line_buffering=True)


def main(argv):
    utf8_streams()
    if '--selftest' in argv:
        selftest()
        sys.stdout.flush()
        sys.stderr.flush()
        return 0
    paths = [arg for arg in argv if not arg.startswith('--')]
    if paths:
        with open(paths[0], encoding='utf-8', errors='replace') as handle:
            lines = [line.rstrip('\r\n') for line in handle]
    else:
        # pm2 журналът може да съдържа не-UTF-8 байтове — четем двоично и заместваме, вместо да се провалим
        lines = [line.decode('utf-8', 'replace').rstrip('\r\n') for line in sys.stdin.buffer]
    rows, stats = parse_lines(lines)
    groups = aggregate(rows)
    sys.stdout.write(json.dumps(groups, ensure_ascii=False, indent=2) + '\n')
    if '--check' in argv and not check(rows, groups, stats):
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
