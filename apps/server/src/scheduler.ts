import type { Capacity, HuskSize } from "@holographic-donkey/protocol";

export interface Candidate {
  hostId: string;
  capacity: Capacity;
}

export interface Need {
  size: HuskSize;
  gpus: number;
}

/**
 * Picks the host for a new husk: one with enough free CPU, memory, disk, and
 * GPUs, preferring the most free memory, then the most free CPUs. Returns
 * undefined when no host has room. A woken husk never comes here: it stays
 * on the host that has it.
 */
export function pickHost(
  candidates: Candidate[],
  need: Need,
): string | undefined {
  const fits = candidates.filter(({ capacity }) => {
    const freeGpus = capacity.gpus.filter((gpu) => gpu.free).length;
    return (
      capacity.cpus.free >= need.size.cpus &&
      capacity.memoryMiB.free >= need.size.memoryMiB &&
      capacity.diskGiB.free >= need.size.diskGiB &&
      freeGpus >= need.gpus
    );
  });
  fits.sort(
    (a, b) =>
      b.capacity.memoryMiB.free - a.capacity.memoryMiB.free ||
      b.capacity.cpus.free - a.capacity.cpus.free ||
      a.hostId.localeCompare(b.hostId),
  );
  return fits[0]?.hostId;
}

/**
 * Subtracts what a placed husk will use from a host's last capacity report,
 * so two husks placed before the next report do not both count the same room.
 */
export function reserve(capacity: Capacity, need: Need): Capacity {
  let gpusLeft = need.gpus;
  return {
    cpus: { ...capacity.cpus, free: capacity.cpus.free - need.size.cpus },
    memoryMiB: {
      ...capacity.memoryMiB,
      free: capacity.memoryMiB.free - need.size.memoryMiB,
    },
    diskGiB: {
      ...capacity.diskGiB,
      free: capacity.diskGiB.free - need.size.diskGiB,
    },
    gpus: capacity.gpus.map((gpu) => {
      if (!gpu.free || gpusLeft === 0) return gpu;
      gpusLeft -= 1;
      return { ...gpu, free: false };
    }),
  };
}
