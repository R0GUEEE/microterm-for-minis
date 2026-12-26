# MicroTerm for Minis (unofficial)

Run Alpine Linux (arm64) locally in [Minis](https://github.com/OpenMinis/OpenMinis) on iPhone. This independent computer provider adapts the browser workers from [MicroTerm](https://trylle.com/xlab/microterm) and the [TinyARM](https://trylle.com/xlab/tinyarm) emulator by xlab. It is not an official release of either project. No remote machine is required.

## Install

1. In a compatible iOS build of Minis, open **Settings → Computers → + → Add a Custom Computer Provider**. Review [provider.js](provider.js) and import this address:

   ```text
   https://raw.githubusercontent.com/xwl2256-commits/microterm-for-minis/main/provider.js
   ```

2. Add a computer using **MicroTerm for Minis (unofficial)**. **Enable Phone Network before running the first command.** It is off by default. Initial setup needs it to install bash, curl and networking tools, even if the built-in test passes without it.
3. Select the computer in a chat. Run `uname -m` (expect `aarch64`) and `cat /etc/alpine-release`. To add tools, run `apk add python3 nodejs npm git`.

Use Wi-Fi for setup. The first start fetches about 14 MB from this repo, then the Alpine minirootfs and packages from [Alpine Linux](https://alpinelinux.org/) or your configured mirror. Only use sources you trust: a checksum in a downloaded manifest detects corruption, not a malicious publisher.

## What changed from upstream

| Area | Adaptation for Minis |
|---|---|
| Interface | Replaced the standalone web terminal UI with a Minis computer provider and embedded page. A guest agent carries separate command streams, exit codes, cancellation and interactive terminal sessions. |
| Files | Added a virtio 9P bridge to authorized chat folders, with a WebDAV fallback. The persistent ext4 disk uses browser storage. Disk I/O is batched and the disk template allows more inodes. |
| Network | Instead of the upstream WebSocket networking service, active commands use the phone for outbound TCP, UDP and ping. No inbound ports, multicast or QUIC. Phone commands also use the Minis bridge. |
| Startup | A small boot image starts the guest agent. Alpine is installed on a new disk rather than bundled. Linux uses a FUSE-enabled configuration and the `-minis.1` local suffix. |
| Execution | Modified TinyARM scheduling and Wasm code generation, worker buffer reuse, memory limits, garbage collection and snapshot handling. This distribution omits the optional precompiled code cache; programs may start more slowly. |

## Limits and data

Guest memory is 0.5–1 GB, plus emulator overhead. Reduce memory or CPU cores if iOS terminates the page. Prefer `apk` packages to large builds. The guest pauses after about five idle minutes; do not rely on background jobs. Installed packages and files on the guest disk persist between starts. **Deleting the computer deletes its disk.** Back up important files first.

This provider can run commands, access authorized chat files and invoke phone commands. Review the code and permissions before importing. Compatibility with iOS beta build 30 has not been verified.

## Attribution and source

See [third-party notices and pinned upstream revisions](licenses/NOTICE.md), [source archives and build settings](sources/README.md) and the [Apache 2.0 license](LICENSE). Third-party components retain their respective licenses. The release includes built artifacts, not a complete source tree for the emulator modifications or guest agent.
