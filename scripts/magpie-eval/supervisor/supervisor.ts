export type {
  OllamaModelRecord,
  OllamaResidencyClient,
} from "../shared/ollamaClient.ts";

export type {
  AcquireMachineLockOptions,
  EnsureModelResidencyOptions,
  MachineLockHandle,
  ModelResidencyResult,
  MonotonicClock,
  RunSlotOptions,
  RunSlotResult,
  StopSlotOptions,
} from "./supervisorTypes.ts";

export {
  acquireMachineLock,
  assertMachineLockClearOrOwned,
  DEFAULT_MACHINE_LOCK_PATH,
} from "./machineLock.ts";

export { ensureModelResidency } from "./residency.ts";

export { stopSlot } from "./slotStop.ts";

export { runSlot } from "./slotRunner.ts";
