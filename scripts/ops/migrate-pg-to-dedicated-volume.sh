#!/usr/bin/env bash
# migrate-pg-to-dedicated-volume.sh <size-GiB>
#
# Moves the skynet-postgres data volume onto its own fixed-size ext4 filesystem
# (a preallocated, loop-mounted image on /mnt/data). The blocks are reserved at
# creation, so other workloads filling /mnt/data can no longer starve Postgres
# (the 2026-08-16 outage), and Postgres can never fill /mnt/data either.
#
# The image is mounted directly over the docker volume's _data directory, so
# the container and docker-compose.dev.yml are unchanged.
#
# Rollback (before the old copy is deleted):
#   docker stop skynet-postgres; umount "$DATA"; chattr -i "$DATA"; rmdir "$DATA"; mv "$DATA.pre-volume" "$DATA"
#   remove the fstab line; docker start skynet-postgres
set -euo pipefail

SIZE_G="${1:?usage: $0 <size-GiB>}"
CTR=skynet-postgres
DATA=/mnt/data/docker/volumes/skynet_postgres-dev-data/_data
IMG=/mnt/data/volumes/skynet-pg.ext4
STAGE=/mnt/skynet-pg-stage
FSTAB_LINE="$IMG $DATA ext4 loop,nofail,x-systemd.requires-mounts-for=/mnt/data,x-systemd.before=docker.service 0 2"

[[ $EUID -eq 0 ]] || { echo "run as root" >&2; exit 1; }
[[ -d $DATA ]] || { echo "missing $DATA" >&2; exit 1; }
mountpoint -q "$DATA" && { echo "$DATA is already a mountpoint — nothing to do" >&2; exit 1; }
[[ -e $IMG ]] && { echo "$IMG already exists — refusing to overwrite" >&2; exit 1; }

used_g=$(( ($(du -sxB1 "$DATA" | cut -f1) + (1<<30) - 1) >> 30 ))
free_g=$(df -BG --output=avail /mnt/data | tail -1 | tr -dc 0-9)
echo "data=${used_g}G  image=${SIZE_G}G  /mnt/data free=${free_g}G"
(( SIZE_G >= used_g * 2 )) || { echo "image must be >= 2x current data (${used_g}G)" >&2; exit 1; }
(( free_g - SIZE_G >= 20 )) || { echo "would leave <20G free on /mnt/data" >&2; exit 1; }

echo "== 1/6 create + format ${SIZE_G}G image (blocks reserved by fallocate)"
mkdir -p "$(dirname "$IMG")" "$STAGE"
fallocate -l "${SIZE_G}G" "$IMG"
mkfs.ext4 -q -F -m 1 -L skynet-pg "$IMG"
mount -o loop "$IMG" "$STAGE"

echo "== 2/6 pre-copy while running, then stop $CTR (clean shutdown) and final copy"
rsync -aHAX --numeric-ids --delete "$DATA/" "$STAGE/" || true   # live pass: may be inconsistent, final pass fixes it
docker stop -t 120 "$CTR" >/dev/null
rsync -aHAX --numeric-ids --delete "$DATA/" "$STAGE/"
chown --reference="$DATA" "$STAGE"; chmod --reference="$DATA" "$STAGE"

echo "== 3/6 verify copy"
# directory sizes legitimately differ across filesystems, so only files carry %s
list() { find . -name lost+found -prune -o \( -type d -printf '%p d %m %U:%G\n' \) -o -printf '%p %s %m %U:%G\n' | sort; }
diff <(cd "$DATA" && list) <(cd "$STAGE" && list) >/dev/null \
  || { echo "copy verification FAILED — old data untouched, restarting $CTR on it" >&2; umount "$STAGE"; docker start "$CTR" >/dev/null; exit 1; }
umount "$STAGE"; rmdir "$STAGE"

echo "== 4/6 swap: keep old copy as $DATA.pre-volume, mount image at $DATA"
mv "$DATA" "$DATA.pre-volume"
mkdir "$DATA"
# immutable while unmounted: if the image ever fails to mount at boot (nofail), postgres
# fails loudly instead of running initdb into an empty dir on /mnt/data
chattr +i "$DATA"
mount -o loop "$IMG" "$DATA"
grep -qF "$IMG" /etc/fstab || { cp /etc/fstab "/etc/fstab.bak.$(date +%s)"; echo "$FSTAB_LINE" >> /etc/fstab; }
systemctl daemon-reload

echo "== 5/6 start $CTR"
docker start "$CTR" >/dev/null
for _ in $(seq 1 60); do docker exec "$CTR" pg_isready -U postgres -q 2>/dev/null && break; sleep 2; done
docker exec "$CTR" pg_isready -U postgres

echo "== 6/6 done"
df -h "$DATA" /mnt/data
echo "Old copy kept at $DATA.pre-volume — delete it once SkyNet is verified."
