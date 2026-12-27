import type { MachineResourcesView } from "@yuki/client-contracts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isValidMachineResources(
  record: unknown,
): record is MachineResourcesView {
  if (!isRecord(record) || !isFiniteNonNegative(record.sampledAt)) {
    return false;
  }
  const { cpu, memory, disk } = record;
  if (
    !isRecord(cpu) ||
    !isFiniteNonNegative(cpu.logicalCores) ||
    cpu.logicalCores < 1
  ) {
    return false;
  }
  if (
    !isRecord(memory) ||
    !isFiniteNonNegative(memory.usedBytes) ||
    !isFiniteNonNegative(memory.totalBytes) ||
    memory.totalBytes <= 0 ||
    !isFiniteNonNegative(memory.availableBytes) ||
    !isFiniteNonNegative(memory.usedPercent)
  ) {
    return false;
  }
  return (
    disk === undefined ||
    disk === null ||
    (isRecord(disk) &&
      isFiniteNonNegative(disk.freeBytes) &&
      isFiniteNonNegative(disk.totalBytes) &&
      disk.totalBytes > 0 &&
      isFiniteNonNegative(disk.usedPercent))
  );
}
