#!/bin/bash
# Launch the single-project Linux reader, separate from the OMP sandbox.
# Arguments are trusted deployment paths, never obtained from a browser.
set -euo pipefail
umask 077
app=$(realpath -e "$(dirname "$0")/../../..")
bun=$(realpath -e "$1")
project=$2
ipc=$3
[[ -d "$project" && "$(realpath -e "$project")" == "$project" && "$project" != / && "$project" != "$HOME" ]]
mkdir -p "$ipc"
[[ -d "$ipc" && "$(realpath -e "$ipc")" == "$ipc" && -O "$ipc" && "$(stat -c %a "$ipc")" == 700 ]]
[[ "$ipc/" != "$project/"* && "$project/" != "$ipc/"* ]]
mounts=()
for module in file-reader-main file-reader file-policy; do
    mounts+=(--ro-bind "$app/src/ui/runtime/$module.mjs" "/app/runtime/$module.mjs")
done
for package in yazl buffer-crc32; do
    mounts+=(--ro-bind "$app/node_modules/$package" "/app/node_modules/$package")
done
# Keep project-local OMP state out of the reader as well.
if [[ -d "$project/.omp" && ! -L "$project/.omp" ]]; then
    mounts+=(--tmpfs /work/playground/.omp --remount-ro /work/playground/.omp)
fi
exec /usr/bin/bwrap --unshare-all --new-session --die-with-parent --cap-drop ALL --clearenv \
    --ro-bind /usr/lib /usr/lib --symlink usr/lib /lib --symlink usr/lib /lib64 \
    --proc /proc --dev /dev --tmpfs /tmp \
    --ro-bind "$bun" /bin/bun \
    --ro-bind "$app/src/ui/station/download-tickets.mjs" /app/station/download-tickets.mjs \
    --ro-bind "$project" /work/playground "${mounts[@]}" \
    --bind "$ipc" /ipc --setenv HOME /nonexistent --setenv LANG C.UTF-8 \
    --setenv HERD_OMP_FILE_SOCKET /ipc/reader.sock \
    --setenv HERD_OMP_FILE_ACCESS '{"roots":["/work/playground"]}' \
    --chdir /app /bin/bun /app/runtime/file-reader-main.mjs
