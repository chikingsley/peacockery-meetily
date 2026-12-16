import { LOCAL_DEV_SEED } from "./local-seed.generated";
import type { LocalDevSeed } from "./local-seed.stub";

export type { LocalDevSeed };

export function getLocalDevSeed(): LocalDevSeed {
  return LOCAL_DEV_SEED;
}
