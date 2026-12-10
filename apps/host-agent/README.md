# Host agent

Runs on each husk host, connects out to the control plane, and drives Incus there: creating, pausing, waking, and deleting husk VMs, cloning the project's repo, and carrying terminal, portal, and agent event streams back. Compiled to one binary with Bun.

Owned by the **host** track (`track:host`). See [PLAN.md](../../PLAN.md#phase-2-core-four-tracks).
