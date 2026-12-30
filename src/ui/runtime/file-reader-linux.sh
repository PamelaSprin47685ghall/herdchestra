#!/bin/bash
# Launch the Linux file reader, separate from the OMP sandbox.
# Arguments are trusted deployment paths, never obtained from a browser.
set -euo pipefail
umask 077
app=$(realpath -e "$(dirname "$0")/../../..")
bun=$(realpath -e "$1")
data=$2
ipc=$3
[[ -d "$data" && "$(realpath -e "$data")" == "$data" && "$data" != / && "$data" != "$HOME" ]]
# The three-argument form still serves one project. A shared workspace
# requires an explicit opt-in and an existing real default directory.
case "$#:${4:-}" in
    3:) root=/work/playground ;;
    4:--workspace)
        root=/work
        [[ -d "$data/playground" && ! -L "$data/playground" ]]
        ;;
    *) exit 2 ;;
esac
mkdir -p "$ipc"
[[ -d "$ipc" && "$(realpath -e "$ipc")" == "$ipc" && -O "$ipc" && "$(stat -c %a "$ipc")" == 700 ]]
[[ "$ipc/" != "$data/"* && "$data/" != "$ipc/"* ]]
mounts=()
for module in file-reader-main file-reader file-policy; do
    mounts+=(--ro-bind "$app/src/ui/runtime/$module.mjs" "/app/runtime/$module.mjs")
done
for package in yazl buffer-crc32; do
    mounts+=(--ro-bind "$app/node_modules/$package" "/app/node_modules/$package")
done
# Keep project-local OMP state out of the reader as well.
mask_state() {
    if [[ -d "$1/.omp" && ! -L "$1/.omp" ]]; then
        mounts+=(--tmpfs "$2/.omp" --remount-ro "$2/.omp")
    fi
}
mask_state "$data" "$root"
if [[ "$root" == /work ]]; then
    for folder in "$data"/*; do
        [[ -d "$folder" && ! -L "$folder" ]] || continue
        mask_state "$folder" "/work/${folder##*/}"
    done
fi
exec /usr/bin/bwrap --unshare-all --new-session --die-with-parent --cap-drop ALL --clearenv \
    --ro-bind /usr/lib /usr/lib --symlink usr/lib /lib --symlink usr/lib /lib64 \
    --proc /proc --dev /dev --tmpfs /tmp \
    --ro-bind "$bun" /bin/bun \
    --ro-bind "$app/src/ui/station/download-tickets.mjs" /app/station/download-tickets.mjs \
    --ro-bind "$data" "$root" "${mounts[@]}" \
    --bind "$ipc" /ipc --setenv HOME /nonexistent --setenv LANG C.UTF-8 \
    --setenv HERD_OMP_FILE_SOCKET /ipc/reader.sock \
    --setenv HERD_OMP_FILE_ACCESS "{\"roots\":[\"$root\"]}" \
    --chdir /app /bin/bun /app/runtime/file-reader-main.mjs
