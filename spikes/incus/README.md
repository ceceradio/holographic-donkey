# Incus spike

Scripts for [#2](https://github.com/ceceradio/holographic-donkey/issues/2), which runs a husk as an Incus VM. The results are in the comment on that issue.

They run from an orb on the `chocolate-incus` provider, against the restricted `host` remote and its `orb-vms` project. The client config lives in `/opt/incus-client/config`, which `lib.sh` points `INCUS_CONF` at.

- `build-base.sh` creates `husk-base`, an Ubuntu 24.04 VM with git, Node 22, tmux, and Claude Code, stops it, and publishes it as the `husk-base` image. `orb-vms` blocks snapshots, so the stopped VM and the image stand in for a snapshot.
- `measure.sh copy|image <vm>` makes one VM from the base, boots it, pauses and resumes it with a dev server running in tmux, prints timings, disk, and memory, and deletes it.

Clean up afterwards with `incus delete husk-base && incus image delete husk-base`.
