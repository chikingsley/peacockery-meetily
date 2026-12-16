const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");
const {
  createSeedInterceptingResolver,
  resolveLocalSeedPath,
} = require("./metro-seed-resolver");

const projectRoot = __dirname;
const sharedRoot = path.resolve(projectRoot, "../../packages/shared");
const generatedSeedPath = path.resolve(
  projectRoot,
  "src/config/local-seed.generated.ts"
);
const stubSeedPath = path.resolve(
  projectRoot,
  "src/config/local-seed.stub.ts"
);

const seedDecision = resolveLocalSeedPath({
  env: process.env,
  generatedSeedPath,
  stubSeedPath,
  log: (msg) => console.info(msg),
});

const config = getDefaultConfig(projectRoot);

config.watchFolders = [sharedRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, "node_modules"),
];
config.resolver.extraNodeModules = {
  ...(config.resolver.extraNodeModules ?? {}),
  "@peacockery-meetily/shared": sharedRoot,
};

const originalResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = createSeedInterceptingResolver({
  resolveDefault: (context, moduleName, platform) =>
    originalResolveRequest
      ? originalResolveRequest(context, moduleName, platform)
      : context.resolveRequest(context, moduleName, platform),
  getSeedDecision: () =>
    resolveLocalSeedPath({
      env: process.env,
      generatedSeedPath,
      stubSeedPath,
    }) || seedDecision,
});

module.exports = config;
