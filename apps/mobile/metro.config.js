const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const workspaceRoot = path.resolve(__dirname, '../..');
const config = getDefaultConfig(__dirname);

config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(__dirname, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

const NODE_SHIMS = {
  fs: path.resolve(__dirname, 'shims/node-fs.js'),
  os: path.resolve(__dirname, 'shims/node-os.js'),
  path: path.resolve(__dirname, 'shims/node-path.js'),
  crypto: path.resolve(__dirname, 'shims/node-crypto.js'),
  buffer: require.resolve('buffer/'),
  child_process: path.resolve(__dirname, 'shims/node-child_process.js'),
};

const defaultResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const bare = moduleName.startsWith('node:') ? moduleName.slice('node:'.length) : moduleName;
  if (Object.prototype.hasOwnProperty.call(NODE_SHIMS, bare)) {
    return { type: 'sourceFile', filePath: NODE_SHIMS[bare] };
  }
  if (defaultResolveRequest) return defaultResolveRequest(context, moduleName, platform);
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
