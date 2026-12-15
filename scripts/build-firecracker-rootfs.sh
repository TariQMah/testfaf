#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
FC_DIR="${ROOT_DIR}/.snaptest/firecracker"
IMG_DIR="${FC_DIR}/images"
STAGE_DIR="${FC_DIR}/rootfs-stage"

mkdir -p "${IMG_DIR}"
rm -rf "${STAGE_DIR}"
mkdir -p "${STAGE_DIR}"

# 1. Fetch tiny Alpine minirootfs (~3.5MB) for /bin/sh, rm, standard POSIX layout
ALPINE_TGZ="${FC_DIR}/alpine-minirootfs.tar.gz"
if [ ! -f "${ALPINE_TGZ}" ]; then
  curl -fsSL "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/x86_64/alpine-minirootfs-3.21.3-x86_64.tar.gz" -o "${ALPINE_TGZ}"
fi
tar -xzf "${ALPINE_TGZ}" -C "${STAGE_DIR}"

# 2. Compile our static PID 1 vsock guest runner directly into /sbin/snaptest-init
gcc -static -O2 -Wall -Wextra "${ROOT_DIR}/guest/init.c" -o "${STAGE_DIR}/sbin/snaptest-init"
chmod +x "${STAGE_DIR}/sbin/snaptest-init"

# 3. Copy host Bun + its exact shared libraries into the rootfs (zero extra downloads!)
mkdir -p "${STAGE_DIR}/usr/bin" "${STAGE_DIR}/usr/lib" "${STAGE_DIR}/lib64" "${STAGE_DIR}/work" "${STAGE_DIR}/tmp"
BUN_BIN="$(which bun)"
cp -L "${BUN_BIN}" "${STAGE_DIR}/usr/bin/bun"
chmod +x "${STAGE_DIR}/usr/bin/bun"

for lib in $(ldd "${BUN_BIN}" | awk '/=> \// {print $3} /^\s*\// {print $1}'); do
  if [ -f "${lib}" ]; then
    dest_dir="${STAGE_DIR}$(dirname "${lib}")"
    mkdir -p "${dest_dir}"
    cp -L "${lib}" "${dest_dir}/$(basename "${lib}")"
  fi
done

# Ensure /lib64/ld-linux-x86-64.so.2 exists
if [ -f /lib64/ld-linux-x86-64.so.2 ] && [ ! -f "${STAGE_DIR}/lib64/ld-linux-x86-64.so.2" ]; then
  cp -L /lib64/ld-linux-x86-64.so.2 "${STAGE_DIR}/lib64/ld-linux-x86-64.so.2"
fi

# 4. Build ext4 image directly with mkfs.ext4 -d (ZERO sudo / ZERO loop mount!)
OUT_IMG="${IMG_DIR}/rootfs.ext4"
rm -f "${OUT_IMG}"
mkfs.ext4 -q -d "${STAGE_DIR}" -L snaptest "${OUT_IMG}" 256M

rm -rf "${STAGE_DIR}"
ls -lh "${OUT_IMG}"
