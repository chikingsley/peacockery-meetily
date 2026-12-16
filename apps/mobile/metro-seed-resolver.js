const fs = require("fs");

const PRODUCTION_BANNER =
  "[MeetilySeed] Production/CI mode: local dev seed excluded";
const PRODUCTION_NODE_ENV_BANNER =
  "[MeetilySeed] Production NODE_ENV: local dev seed excluded (set MEETILY_LOCAL_SIDELOAD_SEED=1 only for personal local sideload builds)";
const LOCAL_SIDELOAD_INCLUDED_BANNER =
  "[MeetilySeed] Personal local sideload build ONLY (never distribute): including local-seed.generated.ts";
const LOCAL_SIDELOAD_MISSING_BANNER =
  "[MeetilySeed] Personal local sideload build ONLY (never distribute): local-seed.generated.ts not found, using empty stub";
const DEV_LOCAL_INCLUDED_BANNER =
  "[MeetilySeed] Dev-local mode: including local-seed.generated.ts";
const DEV_LOCAL_MISSING_BANNER =
  "[MeetilySeed] Dev-local mode: local-seed.generated.ts not found, using empty stub";
const DEFAULT_EXCLUDED_BANNER =
  "[MeetilySeed] Default mode: local dev seed excluded (set MEETILY_INCLUDE_DEV_SEED=1 for local dev or MEETILY_LOCAL_SIDELOAD_SEED=1 for personal local sideload)";

const LOCAL_SEED_TARGET_RE =
  /(?:^|\/)local-seed\.generated(?:\.(?:ts|tsx|js|jsx|mjs|cjs))?$/i;

/**
 * Returns true for common truthy env flag strings: "1", "true", "yes", "on"
 * (case-insensitive, trimmed).
 *
 * @param {string | undefined | null} value
 */
function isTruthyEnv(value) {
  if (typeof value !== "string") {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on"
  );
}

function normalizeSlashPath(value) {
  return typeof value === "string" ? value.trim().replace(/\\/g, "/") : "";
}

function isLocalSeedModuleName(moduleName) {
  const normalized = normalizeSlashPath(moduleName);
  return LOCAL_SEED_TARGET_RE.test(normalized);
}

function isLocalSeedFilePath(filePath) {
  const normalized = normalizeSlashPath(filePath);
  return LOCAL_SEED_TARGET_RE.test(normalized);
}

/**
 * Resolve `local-seed.generated` strictly to the empty stub unless explicitly
 * opted into a local non-CI, non-production-flagged build.
 *
 * - Whenever `CI` or `MEETILY_PRODUCTION_BUILD` is truthy: ALWAYS stub.
 * - Whenever `NODE_ENV === "production"`: stub by default even if
 *   `MEETILY_INCLUDE_DEV_SEED=1` is set; ONLY allow generated seed when
 *   explicit `MEETILY_LOCAL_SIDELOAD_SEED=1` is set on a local non-CI build.
 * - Otherwise (non-production local dev): allow generated seed only when
 *   `MEETILY_INCLUDE_DEV_SEED=1` or `MEETILY_LOCAL_SIDELOAD_SEED=1` is truthy.
 *
 * @param {{
 *   env?: Record<string, string | undefined>;
 *   generatedSeedPath: string;
 *   stubSeedPath: string;
 *   existsSync?: (p: string) => boolean;
 *   log?: (msg: string) => void;
 * }} options
 */
function resolveLocalSeedPath({
  env = process.env,
  generatedSeedPath,
  stubSeedPath,
  existsSync = fs.existsSync,
  log,
}) {
  const isCiOrProductionBuild =
    isTruthyEnv(env.MEETILY_PRODUCTION_BUILD) || isTruthyEnv(env.CI);

  if (isCiOrProductionBuild) {
    if (log) log(PRODUCTION_BANNER);
    return {
      filePath: stubSeedPath,
      included: false,
      mode: "production",
      banner: PRODUCTION_BANNER,
    };
  }

  const isNodeProduction =
    typeof env.NODE_ENV === "string" &&
    env.NODE_ENV.trim().toLowerCase() === "production";
  const allowLocalSideload = isTruthyEnv(env.MEETILY_LOCAL_SIDELOAD_SEED);
  const allowDevSeed = isTruthyEnv(env.MEETILY_INCLUDE_DEV_SEED);

  if (isNodeProduction) {
    if (allowLocalSideload) {
      if (existsSync(generatedSeedPath)) {
        if (log) log(LOCAL_SIDELOAD_INCLUDED_BANNER);
        return {
          filePath: generatedSeedPath,
          included: true,
          mode: "local-sideload",
          banner: LOCAL_SIDELOAD_INCLUDED_BANNER,
        };
      }
      if (log) log(LOCAL_SIDELOAD_MISSING_BANNER);
      return {
        filePath: stubSeedPath,
        included: false,
        mode: "local-sideload-missing",
        banner: LOCAL_SIDELOAD_MISSING_BANNER,
      };
    }

    if (log) log(PRODUCTION_NODE_ENV_BANNER);
    return {
      filePath: stubSeedPath,
      included: false,
      mode: "production",
      banner: PRODUCTION_NODE_ENV_BANNER,
    };
  }

  if (allowLocalSideload) {
    if (existsSync(generatedSeedPath)) {
      if (log) log(LOCAL_SIDELOAD_INCLUDED_BANNER);
      return {
        filePath: generatedSeedPath,
        included: true,
        mode: "local-sideload",
        banner: LOCAL_SIDELOAD_INCLUDED_BANNER,
      };
    }
    if (log) log(LOCAL_SIDELOAD_MISSING_BANNER);
    return {
      filePath: stubSeedPath,
      included: false,
      mode: "local-sideload-missing",
      banner: LOCAL_SIDELOAD_MISSING_BANNER,
    };
  }

  if (allowDevSeed) {
    if (existsSync(generatedSeedPath)) {
      if (log) log(DEV_LOCAL_INCLUDED_BANNER);
      return {
        filePath: generatedSeedPath,
        included: true,
        mode: "dev-local",
        banner: DEV_LOCAL_INCLUDED_BANNER,
      };
    }
    if (log) log(DEV_LOCAL_MISSING_BANNER);
    return {
      filePath: stubSeedPath,
      included: false,
      mode: "dev-local-missing",
      banner: DEV_LOCAL_MISSING_BANNER,
    };
  }

  if (log) log(DEFAULT_EXCLUDED_BANNER);
  return {
    filePath: stubSeedPath,
    included: false,
    mode: "default-excluded",
    banner: DEFAULT_EXCLUDED_BANNER,
  };
}

/**
 * Wrap a Metro `resolveRequest` function so BOTH direct module specifiers
 * (e.g. `./local-seed.generated`, `./local-seed.generated.ts`) AND resolved
 * filesystem paths pointing to `local-seed.generated.*` are intercepted.
 *
 * @param {{
 *   resolveDefault: (context: any, moduleName: string, platform: any) => any;
 *   getSeedDecision: () => { filePath: string };
 * }} options
 */
function createSeedInterceptingResolver({ resolveDefault, getSeedDecision }) {
  return (context, moduleName, platform) => {
    if (isLocalSeedModuleName(moduleName)) {
      return {
        filePath: getSeedDecision().filePath,
        type: "sourceFile",
      };
    }
    const resolution = resolveDefault(context, moduleName, platform);
    if (
      resolution &&
      resolution.type === "sourceFile" &&
      isLocalSeedFilePath(resolution.filePath)
    ) {
      return {
        ...resolution,
        filePath: getSeedDecision().filePath,
      };
    }
    return resolution;
  };
}

module.exports = {
  DEFAULT_EXCLUDED_BANNER,
  DEV_LOCAL_INCLUDED_BANNER,
  DEV_LOCAL_MISSING_BANNER,
  LOCAL_SIDELOAD_INCLUDED_BANNER,
  LOCAL_SIDELOAD_MISSING_BANNER,
  PRODUCTION_BANNER,
  PRODUCTION_NODE_ENV_BANNER,
  createSeedInterceptingResolver,
  isLocalSeedFilePath,
  isLocalSeedModuleName,
  isTruthyEnv,
  resolveLocalSeedPath,
};
