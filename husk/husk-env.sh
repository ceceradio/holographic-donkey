# Loads the husk's secrets (#80) into login and interactive shells of the husk
# user. The host agent writes /home/husk/.env at each spawn and wake.
# build-base.sh installs this file as /etc/profile.d/holographic-donkey-env.sh
# and sources it at the top of /etc/bash.bashrc, above its non-interactive
# return. It is plain sh, because sh login shells read /etc/profile.d too.
# UID 1500 is the husk user (HUSK_UID in apps/host-agent/src/incus.ts).
if [ "$(id -u)" = 1500 ] && [ -r /home/husk/.env ]; then
  set -a
  . /home/husk/.env
  set +a
fi
