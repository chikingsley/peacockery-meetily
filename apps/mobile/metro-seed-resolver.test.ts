import { describe, expect, test } from "bun:test";

import {
  createSeedInterceptingResolver,
  DEFAULT_EXCLUDED_BANNER,
  DEV_LOCAL_INCLUDED_BANNER,
  DEV_LOCAL_MISSING_BANNER,
  isLocalSeedFilePath,
  isLocalSeedModuleName,
  isTruthyEnv,
  LOCAL_SIDELOAD_INCLUDED_BANNER,
  LOCAL_SIDELOAD_MISSING_BANNER,
  PRODUCTION_BANNER,
  PRODUCTION_NODE_ENV_BANNER,
  resolveLocalSeedPath,
} from "./metro-seed-resolver";

describe("metro-seed-resolver", () => {
  const generatedSeedPath = "/repo/apps/mobile/src/config/local-seed.generated.ts";
  const stubSeedPath = "/repo/apps/mobile/src/config/local-seed.stub.ts";

  test("isTruthyEnv recognizes 1, true, yes, on case-insensitively", () => {
    for (const val of ["1", "true", "TRUE", "True", "yes", "YES", "on", " ON "]) {
      expect(isTruthyEnv(val)).toBe(true);
    }
    for (const val of [undefined, null, "", "0", "false", "no", "off", "random"]) {
      expect(isTruthyEnv(val)).toBe(false);
    }
  });

  test("matches local-seed.generated specifiers and resolved paths with or without extensions", () => {
    expect(isLocalSeedModuleName("./local-seed.generated")).toBe(true);
    expect(isLocalSeedModuleName("./local-seed.generated.ts")).toBe(true);
    expect(isLocalSeedModuleName("./local-seed.generated.tsx")).toBe(true);
    expect(isLocalSeedModuleName("./local-seed.generated.js")).toBe(true);
    expect(isLocalSeedModuleName("../config/local-seed.generated")).toBe(true);
    expect(isLocalSeedModuleName("../config/local-seed.generated.ts")).toBe(true);
    expect(isLocalSeedFilePath(generatedSeedPath)).toBe(true);
    expect(
      isLocalSeedFilePath("C:\\repo\\apps\\mobile\\src\\config\\local-seed.generated.ts")
    ).toBe(true);
    expect(isLocalSeedModuleName("./local-seed.stub")).toBe(false);
    expect(isLocalSeedModuleName("./local-seed.stub.ts")).toBe(false);
    expect(isLocalSeedModuleName("./local-seed")).toBe(false);
    expect(isLocalSeedFilePath(stubSeedPath)).toBe(false);
  });

  test("always strips dev seed when MEETILY_PRODUCTION_BUILD is truthy (1 or true)", () => {
    for (const flag of ["1", "true", "YES", "on"]) {
      const logs: string[] = [];
      const result = resolveLocalSeedPath({
        env: {
          MEETILY_PRODUCTION_BUILD: flag,
          MEETILY_INCLUDE_DEV_SEED: "1",
          MEETILY_LOCAL_SIDELOAD_SEED: "1",
        },
        generatedSeedPath,
        stubSeedPath,
        existsSync: () => true,
        log: (msg: string) => logs.push(msg),
      });

      expect(result.filePath).toBe(stubSeedPath);
      expect(result.included).toBe(false);
      expect(result.mode).toBe("production");
      expect(logs).toEqual([PRODUCTION_BANNER]);
    }
  });

  test("always strips dev seed when CI=1 or CI=true even with MEETILY_LOCAL_SIDELOAD_SEED=1", () => {
    for (const ciVal of ["1", "true", "TRUE", "yes"]) {
      const logs: string[] = [];
      const result = resolveLocalSeedPath({
        env: {
          CI: ciVal,
          NODE_ENV: "production",
          MEETILY_INCLUDE_DEV_SEED: "1",
          MEETILY_LOCAL_SIDELOAD_SEED: "1",
        },
        generatedSeedPath,
        stubSeedPath,
        existsSync: () => true,
        log: (msg: string) => logs.push(msg),
      });

      expect(result.filePath).toBe(stubSeedPath);
      expect(result.included).toBe(false);
      expect(result.mode).toBe("production");
      expect(logs).toEqual([PRODUCTION_BANNER]);
    }
  });

  test("excludes generated seed under NODE_ENV=production even when MEETILY_INCLUDE_DEV_SEED=1", () => {
    const logs: string[] = [];
    const result = resolveLocalSeedPath({
      env: {
        NODE_ENV: "production",
        MEETILY_INCLUDE_DEV_SEED: "1",
      },
      generatedSeedPath,
      stubSeedPath,
      existsSync: () => true,
      log: (msg: string) => logs.push(msg),
    });

    expect(result.filePath).toBe(stubSeedPath);
    expect(result.included).toBe(false);
    expect(result.mode).toBe("production");
    expect(logs).toEqual([PRODUCTION_NODE_ENV_BANNER]);
  });

  test("includes generated seed under NODE_ENV=production ONLY with explicit MEETILY_LOCAL_SIDELOAD_SEED=1 on local non-CI build", () => {
    const logs: string[] = [];
    const result = resolveLocalSeedPath({
      env: {
        NODE_ENV: "production",
        MEETILY_LOCAL_SIDELOAD_SEED: "1",
      },
      generatedSeedPath,
      stubSeedPath,
      existsSync: () => true,
      log: (msg: string) => logs.push(msg),
    });

    expect(result.filePath).toBe(generatedSeedPath);
    expect(result.included).toBe(true);
    expect(result.mode).toBe("local-sideload");
    expect(logs).toEqual([LOCAL_SIDELOAD_INCLUDED_BANNER]);
    expect(logs[0]).toContain(
      "[MeetilySeed] Personal local sideload build ONLY (never distribute)"
    );
  });

  test("falls back to stub under MEETILY_LOCAL_SIDELOAD_SEED=1 when generated file is missing", () => {
    const logs: string[] = [];
    const result = resolveLocalSeedPath({
      env: {
        NODE_ENV: "production",
        MEETILY_LOCAL_SIDELOAD_SEED: "1",
      },
      generatedSeedPath,
      stubSeedPath,
      existsSync: () => false,
      log: (msg: string) => logs.push(msg),
    });

    expect(result.filePath).toBe(stubSeedPath);
    expect(result.included).toBe(false);
    expect(result.mode).toBe("local-sideload-missing");
    expect(logs).toEqual([LOCAL_SIDELOAD_MISSING_BANNER]);
  });

  test("defaults to empty stub when no opt-in env flag is set", () => {
    const logs: string[] = [];
    const result = resolveLocalSeedPath({
      env: {},
      generatedSeedPath,
      stubSeedPath,
      existsSync: () => true,
      log: (msg: string) => logs.push(msg),
    });

    expect(result.filePath).toBe(stubSeedPath);
    expect(result.included).toBe(false);
    expect(result.mode).toBe("default-excluded");
    expect(logs).toEqual([DEFAULT_EXCLUDED_BANNER]);
  });

  test("includes generated dev seed in non-production dev when MEETILY_INCLUDE_DEV_SEED=1", () => {
    const logs: string[] = [];
    const result = resolveLocalSeedPath({
      env: { NODE_ENV: "development", MEETILY_INCLUDE_DEV_SEED: "1" },
      generatedSeedPath,
      stubSeedPath,
      existsSync: () => true,
      log: (msg: string) => logs.push(msg),
    });

    expect(result.filePath).toBe(generatedSeedPath);
    expect(result.included).toBe(true);
    expect(result.mode).toBe("dev-local");
    expect(logs).toEqual([DEV_LOCAL_INCLUDED_BANNER]);
  });

  test("falls back to stub when MEETILY_INCLUDE_DEV_SEED=1 but generated file is missing", () => {
    const logs: string[] = [];
    const result = resolveLocalSeedPath({
      env: { MEETILY_INCLUDE_DEV_SEED: "1" },
      generatedSeedPath,
      stubSeedPath,
      existsSync: () => false,
      log: (msg: string) => logs.push(msg),
    });

    expect(result.filePath).toBe(stubSeedPath);
    expect(result.included).toBe(false);
    expect(result.mode).toBe("dev-local-missing");
    expect(logs).toEqual([DEV_LOCAL_MISSING_BANNER]);
  });

  test("intercepts direct ./local-seed.generated.ts specifiers AND alias-resolved filesystem paths", () => {
    let defaultCalls = 0;
    const resolver = createSeedInterceptingResolver({
      resolveDefault: (_ctx: unknown, moduleName: string) => {
        defaultCalls += 1;
        if (moduleName === "@alias/secret-seed") {
          return { filePath: generatedSeedPath, type: "sourceFile" };
        }
        return { filePath: `/repo/src/${moduleName}.ts`, type: "sourceFile" };
      },
      getSeedDecision: () =>
        resolveLocalSeedPath({
          env: { CI: "1", MEETILY_LOCAL_SIDELOAD_SEED: "1" },
          generatedSeedPath,
          stubSeedPath,
          existsSync: () => true,
        }),
    });

    // Direct .ts import intercepted before default resolver runs.
    const directRes = resolver({}, "./local-seed.generated.ts", "android");
    expect(directRes).toEqual({ filePath: stubSeedPath, type: "sourceFile" });
    expect(defaultCalls).toBe(0);

    // Alias resolving to generated seed filesystem path is rewritten to stub.
    const aliasRes = resolver({}, "@alias/secret-seed", "android");
    expect(aliasRes).toEqual({ filePath: stubSeedPath, type: "sourceFile" });
    expect(defaultCalls).toBe(1);

    // Unrelated modules pass through unchanged.
    const normalRes = resolver({}, "./other-module", "android");
    expect(normalRes).toEqual({
      filePath: "/repo/src/./other-module.ts",
      type: "sourceFile",
    });
  });
});
