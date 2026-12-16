interface LocalWorkspaceSeed {
  url: string;
  label?: string | null;
  token: string;
}

export interface LocalDevSeed {
  generatedAt: string | null;
  baseUrl: string | null;
  apiKey: string | null;
  recipient: string | null;
  voiceprintNamespace?: string | null;
  workspace?: LocalWorkspaceSeed | null;
}

/** @public Resolved dynamically by `metro-seed-resolver.js` in place of `local-seed.generated.ts`. */
export const LOCAL_DEV_SEED: LocalDevSeed = {
  generatedAt: null,
  baseUrl: null,
  apiKey: null,
  recipient: null,
  voiceprintNamespace: null,
  workspace: null,
};
