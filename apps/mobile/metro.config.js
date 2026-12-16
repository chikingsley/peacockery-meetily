const fs = require("fs");
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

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
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (
    moduleName === "./local-seed.generated" ||
    moduleName.endsWith("/local-seed.generated")
  ) {
    return {
      filePath: fs.existsSync(generatedSeedPath)
        ? generatedSeedPath
        : stubSeedPath,
      type: "sourceFile",
    };
  }
  if (originalResolveRequest) {
    return originalResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
