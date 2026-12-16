import type { SyncedVoiceprintsFile } from "@peacockery-meetily/shared";

export interface LocalDevSeed {
  generatedAt: string | null;
  baseUrl: string | null;
  apiKey: string | null;
  recipient: string | null;
  voiceprints: SyncedVoiceprintsFile | null;
}

export const LOCAL_DEV_SEED: LocalDevSeed = {
  generatedAt: null,
  baseUrl: null,
  apiKey: null,
  recipient: null,
  voiceprints: null,
};
