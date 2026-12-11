// Фалшив Linux хост за тестовете: /proc и /sys в паметта + управляем часовник.

const fsError = (code, path) => Object.assign(new Error(`${code} ${path}`), { code })

export function createFakeVfs() {
  const files = new Map()
  const links = new Map()
  const denied = new Set()
  const reads = []

  return {
    reads,
    set: (path, content) => files.set(path, content),
    setLink: (path, target) => links.set(path, target),
    deny: (path) => denied.add(path),
    remove(prefix) {
      for (const map of [files, links]) {
        for (const key of [...map.keys()]) {
          if (key === prefix || key.startsWith(`${prefix}/`)) map.delete(key)
        }
      }
    },
    read(path) {
      reads.push(path)
      if (denied.has(path)) throw fsError('EACCES', path)
      if (!files.has(path)) throw fsError('ENOENT', path)
      return files.get(path)
    },
    list(dir) {
      const names = new Set()
      for (const key of [...files.keys(), ...links.keys()]) {
        if (key.startsWith(`${dir}/`)) names.add(key.slice(dir.length + 1).split('/')[0])
      }
      if (!names.size) throw fsError('ENOENT', dir)
      return [...names]
    },
    link(path) {
      if (!links.has(path)) throw fsError('ENOENT', path)
      return links.get(path)
    },
  }
}

export function createFakeClock(start = Date.parse('2026-12-11T08:40:00Z')) {
  let now = 1000
  return {
    now: () => now,
    wall: () => new Date(start + now - 1000),
    advance(ms) { now += ms },
  }
}

export function statLine({ pid, comm, state = 'S', ppid = 1, utime = 100, stime = 50, threads = 11, starttime = 5000, rss = 20000 }) {
  const rest = new Array(40).fill(0)
  rest[0] = state
  rest[1] = ppid
  rest[11] = utime
  rest[12] = stime
  rest[17] = threads
  rest[19] = starttime
  rest[21] = rss
  return `${pid} (${comm}) ${rest.join(' ')}\n`
}

export function addProcess(vfs, spec) {
  const { pid, comm, exe = '/usr/bin/node', cwd = '/', cgroup = '/system.slice/pm2-root.service', wchan = 'ep_poll', state = 'S' } = spec
  const stat = statLine({ ...spec, state })
  vfs.set(`/proc/${pid}/stat`, stat)
  vfs.set(`/proc/${pid}/comm`, `${comm}\n`)
  vfs.set(`/proc/${pid}/wchan`, wchan)
  vfs.set(`/proc/${pid}/stack`, `[<0>] ${wchan}+0x1/0x2\n[<0>] do_syscall_64+0x1/0x2\n`)
  vfs.set(`/proc/${pid}/io`, 'rchar: 1\nwchar: 1\nsyscr: 1\nsyscw: 1\nread_bytes: 4096\nwrite_bytes: 8192\n')
  vfs.set(`/proc/${pid}/cgroup`, `0::${cgroup}\n`)
  // Капан: колекторът не трябва да чете тези.
  vfs.set(`/proc/${pid}/cmdline`, 'node\0--secret=TOPSECRET\0')
  vfs.set(`/proc/${pid}/environ`, 'API_KEY=TOPSECRET\0')
  vfs.setLink(`/proc/${pid}/exe`, exe)
  vfs.setLink(`/proc/${pid}/cwd`, cwd)
  vfs.set(`/proc/${pid}/task/${pid}/stat`, stat)
  vfs.set(`/proc/${pid}/task/${pid}/wchan`, wchan)
  vfs.set(`/proc/${pid}/task/${pid}/stack`, `[<0>] ${wchan}+0x1/0x2\n`)
}

export function setMainThread(vfs, pid, state, wchan) {
  vfs.set(`/proc/${pid}/task/${pid}/stat`, statLine({ pid, comm: 'node', state }))
  vfs.set(`/proc/${pid}/task/${pid}/wchan`, wchan)
  vfs.set(`/proc/${pid}/task/${pid}/stack`, `[<0>] ${wchan}+0x40/0x90\n[<0>] ext4_sync_file+0x1/0x2\n`)
}

export const SERVER_CWD = '/var/www/belot-v2/server'
export const BACKUP_CGROUP = '/sys/fs/cgroup/system.slice/pikabg-db-backup.service'

export function startBackup(vfs) {
  addProcess(vfs, { pid: 4000, comm: 'sqlite3', exe: '/usr/bin/sqlite3', wchan: 'folio_wait_bit_common', state: 'D' })
  vfs.set(`${BACKUP_CGROUP}/cgroup.procs`, '4000\n')
  vfs.set(`${BACKUP_CGROUP}/io.max`, '8:0 rbps=max wbps=20971520 riops=max wiops=max\n')
  vfs.set(`${BACKUP_CGROUP}/io.pressure`, 'some avg10=1.00 avg60=0 avg300=0 total=1000\nfull avg10=0.50 avg60=0 avg300=0 total=500\n')
  vfs.set(`${BACKUP_CGROUP}/io.stat`, '8:0 rbytes=100 wbytes=200 rios=1 wios=2\n')
}

export function endBackup(vfs) {
  vfs.remove(BACKUP_CGROUP)
  vfs.remove('/proc/4000')
}

// Редовните системни файлове с растящи броячи според step.
export function refreshCounters(vfs, step) {
  const cpu = [100 + step * 3, 0, 50 + step, 1000 + step * 95, step % 7, 0, 1, 0, 0, 0]
  vfs.set('/proc/stat', [
    `cpu  ${cpu.join(' ')}`,
    ...[0, 1, 2, 3].map((i) => `cpu${i} ${cpu.map((v) => Math.floor(v / 4) + i).join(' ')}`),
    `ctxt ${100000 + step * 913}`, 'procs_running 2', 'procs_blocked 0',
  ].join('\n'))
  const psi = (base) => `some avg10=0.10 avg60=0.05 avg300=0.01 total=${base + step * 137}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=${base + step * 41}\n`
  vfs.set('/proc/pressure/io', psi(5000))
  vfs.set('/proc/pressure/cpu', psi(7000))
  vfs.set('/proc/pressure/memory', psi(10))
  vfs.set('/proc/meminfo', `MemTotal: 8000000 kB\nMemAvailable: ${5000000 + (step % 977) * 31} kB\nCached: ${2000000 + step} kB\nDirty: ${(step * 53) % 4000} kB\nWriteback: ${(step * 11) % 300} kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n`)
  vfs.set('/proc/vmstat', `pswpin 0\npswpout 0\npgmajfault ${step % 13}\nnr_dirtied ${step * 17}\nnr_written ${step * 16}\n`)
  const disk = (major, minor, name, k) => `${major} ${minor} ${name} ${step * k} 0 ${step * k * 8} ${step * 2} ${step * k * 3} 0 ${step * k * 24} ${step * 5} 0 ${step * 4} ${step * 7} 0 0 0 0 ${step} ${step * 2}`
  vfs.set('/proc/diskstats', [disk(8, 0, 'sda', 2), disk(8, 16, 'sdb', 1), disk(253, 0, 'dm-0', 3), disk(7, 0, 'loop0', 1)].join('\n'))
  vfs.set('/proc/1/net/snmp', `Tcp: CurrEstab OutSegs RetransSegs EstabResets OutRsts\nTcp: ${200 + (step % 9)} ${step * 400} ${step} 0 0\n`)
  vfs.set('/proc/1/net/netstat', 'TcpExt: ListenOverflows ListenDrops TCPTimeouts\nTcpExt: 0 0 0\n')
}

// /proc/self изгледът в правилно изолирана услуга.
export function sandboxStatus({ uid = 61184, caps = '0000000000280004', noNewPrivs = 1, seccomp = 2 } = {}) {
  return `Name:\tnode\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nCapEff:\t${caps}\nCapBnd:\t${caps}\nNoNewPrivs:\t${noNewPrivs}\nSeccomp:\t${seccomp}\n`
}

export const SANDBOX_MOUNTS = [
  '20 1 253:0 / / ro,relatime - ext4 /dev/mapper/vg-root rw',
  '21 20 0:5 / /proc/sys ro,relatime - proc proc rw',
  '22 20 0:25 / /sys/fs/cgroup ro,relatime - cgroup2 cgroup2 rw',
  '23 20 253:0 /var/lib/private/pikabg-diag /var/lib/private/pikabg-diag rw,relatime - ext4 /dev/mapper/vg-root rw',
].join('\n')

export const LOOPBACK_ONLY = 'Inter-|   Receive\n face |bytes\n    lo: 0 0\n'

export function createFakeHost() {
  const vfs = createFakeVfs()
  refreshCounters(vfs, 0)
  vfs.set('/proc/sys/kernel/osrelease', '6.8.0-test\n')
  for (const key of ['dirty_ratio', 'dirty_background_ratio', 'dirty_bytes', 'dirty_background_bytes', 'dirty_expire_centisecs', 'dirty_writeback_centisecs']) {
    vfs.set(`/proc/sys/vm/${key}`, '1\n')
  }
  vfs.set('/proc/1/mounts', '/dev/mapper/vg-root / ext4 rw,relatime 0 0\n')
  vfs.set('/sys/block/sda/queue/scheduler', '[none] mq-deadline\n')
  vfs.set('/proc/self/status', sandboxStatus())
  vfs.set('/proc/self/mountinfo', SANDBOX_MOUNTS)
  vfs.set('/proc/self/net/dev', LOOPBACK_ONLY)
  vfs.set('/proc/self/io', 'read_bytes: 0\nwrite_bytes: 4096\n')
  vfs.set('/proc/self/cgroup', '0::/system.slice/pikabg-diag.service\n')
  vfs.set('/sys/fs/cgroup/system.slice/pikabg-diag.service/memory.stat', 'anon 30000000\nfile 1000000\n')
  vfs.set('/sys/fs/cgroup/system.slice/pikabg-diag.service/cpu.stat', 'usage_usec 1\nnr_throttled 0\nthrottled_usec 0\n')
  vfs.set('/sys/fs/cgroup/system.slice/pm2-root.service/io.pressure', 'some avg10=0 avg60=0 avg300=0 total=10\nfull avg10=0 avg60=0 avg300=0 total=5\n')
  vfs.set('/sys/fs/cgroup/system.slice/pm2-root.service/cpu.stat', 'usage_usec 5\n')

  addProcess(vfs, { pid: 800, comm: 'PM2 v5.4.2: God', ppid: 1, cwd: '/root' })
  addProcess(vfs, { pid: 900, comm: 'npm start', ppid: 800, cwd: SERVER_CWD })
  addProcess(vfs, { pid: 950, comm: 'sh', exe: '/usr/bin/dash', ppid: 900, cwd: SERVER_CWD })
  addProcess(vfs, { pid: 1000, comm: 'node', ppid: 950, cwd: SERVER_CWD, starttime: 6000 })
  addProcess(vfs, { pid: 300, comm: 'jbd2/dm-0-8', exe: '', ppid: 2, wchan: 'kjournald2' })
  return vfs
}

export function createFakeMonitoredFs(sizes = {}) {
  return {
    stat: async (path) => ({ size: sizes[path] ?? 4096 }),
    readdir: async () => ['belot-v2-20261211T084100Z.sqlite.attempt.1', 'unrelated.txt'],
    statfs: async () => ({ bavail: 10_000_000, bsize: 4096 }),
  }
}
