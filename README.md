# MicroTerm NOCTIS

Fork of [MicroTerm Enhanced](https://github.com/nicholas-1vbw/microterm-for-minis), itself a fork of [MicroTerm for Minis](https://github.com/xwl2256-commits/microterm-for-minis). The provider version follows upstream. Fork revisions are Git commits, not upstream releases. This branch has one installer, one manifest and one emulator. The asset source is the root of `enhanced`; the upstream loader resolves `files.json` and `files/` there.

This fork installs as a separate computer provider (`local.minis.microterm-noctis`), so it does not replace or interfere with an existing MicroTerm Enhanced computer. Its emulator files and boot image come from `R0GUEEE/microterm-for-minis`; the kernel and TinyARM Wasm remain the pinned upstream ones.

**Existing Enhanced users:** back up your files and import the URL below into the existing provider. Do not delete your computer. The disk ID is preserved. The first start needs a connection to populate the external Worker cache. The two old default URLs migrate at runtime; custom mirrors must serve this fork's files. For an update with the same version number, re-import the installer if its file changed, then run the computer test to refresh `files.json` and its assets. If the installer is unchanged, the computer test alone is enough. A different Wasm build cold boots rather than resuming an incompatible snapshot.

Run Alpine Linux (arm64) locally in [Minis](https://github.com/OpenMinis/OpenMinis) on iPhone. This independent computer provider adapts the browser workers from [MicroTerm](https://trylle.com/xlab/microterm) and the [TinyARM](https://trylle.com/xlab/tinyarm) emulator by xlab. It is not an official release of either project. No remote machine is required.

## Enhanced features

- WASI deadline scheduling and a guarded SMP monotonic clock, including under JIT collection. Run `mt-clock` as a standalone chat command to inspect the mode.
- ARM SMCCC virtual TRNG backed by Web Crypto via WASI. `mt-rng` reports per-Worker counters, not generated data. This is a host CSPRNG, not a certified physical TRNG. Linux can use its built-in `smccc_trng` driver. The kernel and guest PID 1 are unchanged.
- Cold boot fills separate `/chosen/rng-seed` and `/chosen/kaslr-seed` values in guest RAM with Web Crypto. Generation failures abort the boot. No seeds are stored in the build.
- Snapshot restore rotates the VM Generation ID before starting the virtual CPUs. Before accepting new commands, the provider waits for the VMGenID IRQ to complete with successful host reads and a new Linux 7.4 reseed notification on HVC0. Missing confirmation (including when console notices are suppressed) rejects that resume. The next launch may cold boot. This does not freeze tasks already running inside the snapshot, or force application-private generators to reseed. Test before using with a different kernel.

### Reclaiming disk space

- Linux DISCARD requests now reach the persistent OPFS data disk. Deleting files makes space reusable in Linux; the backing files shrink when TRIM runs. The guest's existing periodic TRIM can do this while the VM is running. To request it immediately on the bundled Alpine system, run `fstrim -v /proc/1/root/run/data` as root; this targets the ext4 data mount, not the overlay at `/`.
- TRIM removes fully discarded extent files and truncates discarded tails. It leaves free ranges in the middle of a file alone. The virtual capacity, 8 MiB extent format and existing disks are unchanged. This is not a reset and does not clear snapshots or caches.
- `fstrim` reports what Linux submitted, not how many bytes OPFS or iOS reclaimed. Snapshots are counted separately from the data disk. There is no new button in Minis Settings.

## Control commands

These run as chat commands on the computer and are handled by the provider before the guest shell, so they work even when the machine is idle:

- `mt-help` — list the control commands.
- `mt-status` — JSON report with provider identity, cores, memory, disk size, JIT step, boot timing, entropy counters, active jobs, last checkpoint and guest resource figures when recent. `mt-status --text` prints a short summary.
- `mt-log [lines]` — last boot and console messages (default 40, maximum 400).
- `mt-diag` — full JSON diagnostic bundle (provider identity, settings, cached file list, machine status, last 200 log lines). Setup commands are redacted.
- `mt-disk [--text]` — OPFS capacity, extent count, allocated bytes, write generation and guest disk usage. `mt-disk --text` prints a summary.
- `mt-trim` — run `fstrim -v /proc/1/root/run/data` and report how many bytes OPFS actually reclaimed.
- `mt-backup [name.tar.gz]` — save the persistent data disk (`/run/data`, excluding the phone's workspace folder) as a gzip tar archive in the chat's `workspace`, with a companion `.sha256` checksum. Needs Phone Files write access.
- `mt-backups [lines]` — list backup archives in the chat workspace.
- `mt-restore <name.tar.gz> confirm [--no-check] [--attachments]` — verify the `.sha256` checksum (when present) and extract the archive back onto `/run/data`. `--attachments` reads from the chat's `attachments` folder instead. Overwrites guest data; `confirm` is required.
- `mt-report` — write a Markdown diagnostic report (settings, agent info, recent events and boot log) to the chat's `workspace`.
- `mt-checkpoint` — sync the guest and save the machine state now, instead of waiting for the idle suspend. Refuses while commands are running.
- `mt-suspend` — save and close the page now, freeing the emulator's memory; the next command resumes from the snapshot (with VMGenID reseed confirmation).
- `mt-reboot` — purge the cached snapshot and cold boot from the existing disk on the next command. Unlike `mt-reset confirm`, installed packages and files are kept.
- `mt-snapinfo [--text]` — last snapshot and checkpoint size/time, resume and reseed state, phone file state.
- `mt-events [lines] [--json]` — recent machine events (boot, snapshot, suspend, checkpoint, reboot, reset, trim, reseed); also included in `mt-diag`.
- `mt-reset confirm [--no-backup]` — wipe the ext4 disk and cached VM snapshot and close the page; the next command cold boots a fresh Alpine system. By default a timestamped backup (with checksum) is saved to the chat workspace first; if that backup fails, the disk is not wiped. Requires `confirm` and deletes installed packages and files.
- `mt-packages [pkg...]` — list installed packages, or install validated Alpine packages with `apk add --no-cache`.
- `mt-provision [--status]` — re-apply the provisioning settings on an existing disk, or report what is configured.
- `mt-mirror [URL|--reset] [--update]` — show or replace `/etc/apk/repositories` on an existing disk; `--reset` derives it from the settings, `--update` refreshes the apk index.
- `mt-tail [lines]` — follow the guest kernel log (`/dev/kmsg`), default 20 lines; stop the command to end it.
- `mt-info [--json]` — OS, kernel, architecture, hostname, uptime, installed package count and data disk usage; `--json` returns the native agent report.
- `mt-ps [limit] [--json]` — processes sorted by RSS from the guest agent (default 25, max 100).
- `mt-services [status|start NAME|stop NAME|restart NAME|--json]` — list OpenRC services, show runlevels, control one service, or return a native JSON report.
- `mt-quota [path] [--json]` — largest directories under a path (default `/run/data`), or a native JSON report.
- `mt-net [host|--json]` — addresses, routes, resolver and nftables rules, an optional HTTPS `curl -I` probe, or a native JSON report.
- `mt-rng` and `mt-clock` — upstream Enhanced entropy counters and clock/VMGenID reseed events.

Unknown `mt-*` names pass through to the guest as normal shell commands.

## Guest agent and native reports

The boot image's Go agent now speaks protocol version 5 and answers five structured requests without starting a shell: `info` (OS release, kernel, hostname, uptime, memory, disk, DNS, process and run counts), `ps` (processes sorted by RSS, from `/proc`), `services` (OpenRC `/etc/init.d`, `/etc/runlevels`, `/run/openrc/started`), `net` (interfaces, addresses, `/proc/net/route`, DNS) and `diskusage` (top-level file sizes under a path). The page wraps them in `mtAgentInfo()`, `mtAgentPs(limit)`, `mtAgentServices()`, `mtAgentNet()` and `mtAgentDiskUsage(path, limit)`.

- `mt-info --json` prints the native info report; plain `mt-info` stays a shell summary compatible with older boot images.
- `mt-ps [limit] [--json]` prints the process table (default 25, max 100) or JSON.
- `mt-services --json`, `mt-net --json` and `mt-quota [path] --json` use the native reports; their plain forms stay shell commands.
- `mt-diag` includes the native `agentInfo`, `agentServices` and `agentNet` reports when available.

Because the boot ISO is only downloaded for a fresh disk, an existing computer keeps its earlier agent until `mt-reset confirm` (which deletes installed state so the next start downloads the new boot image). The new ISO was rebuilt with `xorriso` from the extracted original tree plus the freshly compiled `linux/arm64` agent, and its five gzip chunks and `files.json` checksums were regenerated.

## Emulator tuning

The **Memory (GB)** setting now actually controls the guest's RAM: an earlier condition in `microterm-worker.js` compared the granted shared Wasm memory in MiB against a page count, so both 0.5 and 1 GiB settings gave the guest 512 MiB while 1 GiB still reserved 1.5 GiB of Wasm memory. Allocation now tries only caps at or below the requested size, falling back to smaller ones under memory pressure, and clamps guest RAM to the granted memory minus 256 MiB of JIT/heap headroom. The prebuilt `tinyarm.wasm` and its ABI tag are unchanged; the fix is in `patches/noctis-memory-tuning-web.patch` and `files/microterm-worker.js`.

## Data disk

**Data Disk (GB)** in the computer settings sets the persistent ext4 capacity, from 2 to 64 GiB (default 64). A disk can grow: the boot image runs `resize2fs` on `/dev/vdb` at the next start, and the OPFS sparse worker keeps existing extents. It can never shrink. Use `mt-disk` to see capacity, extent count and allocated bytes; `mt-trim` runs `fstrim` and reports the bytes OPFS actually reclaimed.

`mt-backup` and `mt-restore` move a gzip tar of `/run/data` to and from the chat's `workspace` folder (phone files must be writable, and the archive excludes `workspace` to avoid copying phone files into itself). Every backup writes a `.sha256` companion that `mt-restore` checks before extracting; `mt-reset confirm` creates a timestamped backup automatically unless `--no-backup` is given.

The app's **Shell Environment** page also exposes package mirrors and `/root` backups (`static mirrors = true`).

## First-boot provisioning

A new computer starts from the Alpine minirootfs. Six optional settings in **Settings → Computers** apply once on the first command after a fresh disk:

- **Alpine Mirror** — repository base for `/etc/apk/repositories` (for example `https://dl-cdn.alpinelinux.org/alpine/v3.25`). Empty derives it from Alpine System.
- **Extra Packages** — space- or comma-separated Alpine packages installed with `apk add --no-cache`.
- **Hostname** — written to `/etc/hostname` and applied with `hostname`.
- **Timezone** — a zoneinfo name such as `America/New_York`; installs `tzdata` and links `/etc/localtime`.
- **Startup Command** — one shell command line written to `/etc/local.d/noctis.start` (with `local` enabled in OpenRC), run as root on every cold boot.
- **First-Boot Setup** — shell commands run as root after the packages are installed; separate multiple commands with newlines or semicolons (up to 20 lines).

Provisioning runs before the first requested command, with the phone's network active. If it fails, the setting is retried on the next command up to three times. On an existing disk, run `mt-provision` to apply the current settings (including the mirror and startup command) without wiping anything; `mt-provision --status` shows what is configured and whether a first-boot run is pending.

## Install

1. In a compatible iOS build of Minis, open **Settings → Computers → + → Add a Custom Computer Provider**. Review [provider.js](provider.js) and import this address:

   ```text
   https://raw.githubusercontent.com/R0GUEEE/microterm-for-minis/enhanced/provider.js
   ```

2. Add a computer using **MicroTerm NOCTIS**. **Enable Phone Network before running the first command.** It is off by default. Initial setup needs it to install bash, curl and networking tools, even if the built-in test passes without it.
3. Select the computer in a chat. Run `uname -m` (expect `aarch64`) and `cat /etc/alpine-release`. To add tools, run `apk add python3 nodejs npm git`.

Use Wi-Fi for setup. The first start fetches about 14 MB from this repo, then the Alpine minirootfs and packages from [Alpine Linux](https://alpinelinux.org/) or your configured mirror. Only use sources you trust: a checksum in a downloaded manifest detects corruption, not a malicious publisher.

## Requirements

- **iOS 18.2 or later.** Older systems lack a WebAssembly feature the emulator is made of; the provider says so before it downloads anything.
- **iOS 26:** builds of Minis up to 1.17 (30) and of Minis Bot up to 1.17 (28) stop with "the page is not isolated: no shared memory". This needs a later build of the app; no setting helps.
- iOS 18.2–18.x and iOS 27: works with these builds.
- **iOS 27.0 to 27.2 on an iPhone 13 or later:** up to version 1.0.1 of this provider the computer ended right after it started, because of a [bug in WebKit](https://bugs.webkit.org/show_bug.cgi?id=325447) that iOS 27.3 has corrected. Since 1.0.2 the provider avoids it, with little loss of speed. If you turned **JIT Compilation** off because of that, turn it on again.
- 1.0.2 was tested on a virtual iPhone (iOS 26.6), its emulator files also on an iPhone XS Max (iOS 18.3), and an earlier version on an iPhone with iOS 27.3. We had no iPhone with iOS 27.0 to 27.2 for a test.

## Update

Open one of its computers in **Settings → Computers**, then **Provider File → Check for Updates** (in builds of Minis without that, import the address again). Each computer then fetches the emulator files of the new version by itself at its next start (about 3 MB). Installed packages and files stay. Programs that ran in the computer when it was paused are not brought back that one time. Without a network, or if the new files do not start, the computer goes on with the files it has.

## What changed from upstream

| Area | Adaptation for Minis |
|---|---|
| Interface | Replaced the standalone web terminal UI with a Minis computer provider and embedded page. A guest agent carries separate command streams, exit codes, cancellation and interactive terminal sessions. |
| Files | Added a virtio 9P bridge to authorized chat folders, with a WebDAV fallback. The persistent ext4 disk uses browser storage. Disk I/O is batched and the disk template allows more inodes. |
| Network | Instead of the upstream WebSocket networking service, active commands use the phone for outbound TCP, UDP and ping. No inbound ports, multicast or QUIC. Phone commands also use the Minis bridge. |
| Startup | A small boot image starts the guest agent. Alpine is installed on a new disk rather than bundled. Linux uses a FUSE-enabled configuration and the `-minis.1` local suffix. |
| Execution | Modified TinyARM scheduling and Wasm code generation, worker buffer reuse, memory allocation and limits, the clock, garbage collection and snapshot handling. This distribution omits the optional precompiled code cache; programs may start more slowly. |

## Limits and data

Guest memory is 0.5–1 GB, and always 0.5 GB before iOS 26. **Memory (GB)** left empty means 1, or 0.5 on an iPhone with 4 GB (app builds that do not tell the phone's memory: 1, so set 0.5 there yourself). On iOS 26 and later a computer made with 1.0.1 or earlier keeps its 1 GB after an update: on an iPhone with 4 GB, clear the field. The emulator and the compiled programs take 0.6 to 0.7 GB more. iOS ends the page above 2 GB since iOS 26, and above 1.5 GB before. Installing and running 52 common commands took 1.2 GB at most, with 0.5 GB on iOS 18.3 as well as with 1 GB on iOS 26.6; there, pausing the idle computer took 1.6 GB for a moment. If iOS still ends the page, reduce memory or CPU cores. Prefer `apk` packages to large builds. The guest pauses after about five idle minutes; do not rely on background jobs. Installed packages and files on the guest disk persist between starts. **Deleting the computer deletes its disk.** Back up important files first.

This provider can run commands, access authorized chat files and invoke phone commands. Review the code and permissions before importing.

## If something goes wrong

- **It ends while it starts.** The same start then goes on with less: first without tail calls between compiled programs, which costs little, and only if that ends too without JIT compilation, several times as slow; the first command says so. Everything is tried again after a week, or as soon as you turn **JIT Compilation** off, save, turn it on and save.
- **The phone gets hot.** Emulating a processor keeps the phone's processor busy: a build of 13 minutes warmed the battery of an iPhone XS Max from 31.5 to 35.8 °C. Prefer packages to builds, and take the phone off the charger and out of its case for long jobs.
- **`SSL certificate problem`.** A proxy app on the phone that decrypts HTTPS also decrypts this computer's connections, and Alpine does not know its certificate. Leave those hosts out of the decryption, or add the certificate: `cat proxy.crt >> /etc/ssl/certs/ca-certificates.crt`.
- **`go build` takes very long the first time**: about 13 minutes for the smallest program on an iPhone XS Max. Later builds are much faster.

## Attribution and source

See [third-party notices and pinned upstream revisions](licenses/NOTICE.md), [source archives and build settings](sources/README.md) and the [Apache 2.0 license](LICENSE). Third-party components retain their respective licenses. Source for the provider, guest agent, image recipe, tests and the patches to the pinned upstream projects is in `src/`, `patches/`, `tests/` and `scripts/`. See [BUILDING.md](BUILDING.md). The release still contains prebuilt emulator and boot artifacts; a fresh build is needed for their changes.
