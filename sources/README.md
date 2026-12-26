# Corresponding source for GPL and LGPL components

The kernel, BusyBox and e2fsprogs in `files/` are free software. The complete corresponding source for the exact versions in this distribution is attached to the [`v1.0.0` release](https://github.com/xwl2256-commits/microterm-for-minis/releases/tag/v1.0.0) of this repository, and is available from the original sites listed below. This offer is valid for at least three years from the release date.

| Program | Where it is in `files/` | Source archive (release asset and upstream) | SHA-256 |
|---|---|---|---|
| Linux 7.4 | `bzImage.gz` | `linux-7.4.tar.xz`, https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-7.4.tar.xz | `59e4a449...5db6` |
| BusyBox 1.37.0 | `rootfs-*` | `busybox-1.37.0.tar.bz2`, https://busybox.net/downloads/busybox-1.37.0.tar.bz2 | `3311dff3...3a4` |
| e2fsprogs 1.47.2 | `rootfs-*` | `e2fsprogs-1.47.2.tar.xz`, https://mirrors.edge.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.2/e2fsprogs-1.47.2.tar.xz | `08242e64...e63c` |
| tini 0.19.0 (MIT) | `rootfs-*` | `tini-0.19.0.tar.gz`, https://github.com/krallin/tini/archive/refs/tags/v0.19.0.tar.gz | in `SHA256SUMS` |
| GNU C Library 2.43-2ubuntu2.9 | statically linked into BusyBox and tini | `glibc_2.43.orig.tar.xz`, `glibc_2.43-2ubuntu2.9.debian.tar.xz` and `.dsc`, https://archive.ubuntu.com/ubuntu/pool/main/g/glibc/ | in `SHA256SUMS` |

All full hashes are in `SHA256SUMS` in this folder.

## How they were built

- `Dockerfile`: the multi-stage build recipe (from TinyARM's `layers-converter`). The `busybox`, `e2fsprogs`, `tini` and `linux` stages build the programs above for arm64 with static linking.
- `linux_arm64_config`: the kernel configuration, with `CONFIG_FUSE_FS=y`. The build sets the local version to `-minis.1`.
- BusyBox is built from the unmodified release, with the four configuration edits shown in the `Dockerfile`.
- Linux is built from the unmodified release. No patches are applied.
- The `ubuntu:26.04` base image supplied glibc 2.43-2ubuntu2.9 and the cross toolchain.

## Rebuilding or relinking

BusyBox, e2fsprogs and tini are statically linked. To replace the C library or any of these programs, rebuild the corresponding stage of the `Dockerfile` with your own source, then replace the piece in the root file system image. The pieces are listed in `files.json`, so any change to a file in `files/` needs its size and SHA-256 updated there.

The Alpine system is not here. The phone downloads it from Alpine Linux.
