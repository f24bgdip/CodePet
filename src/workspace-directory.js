const fs = require("node:fs");
const path = require("node:path");

function resolveWorkspaceDirectory(folder) {
  if (typeof folder !== "string" || !path.isAbsolute(folder)) return null;
  try {
    const resolved = fs.realpathSync.native(folder);
    return fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function isDefaultWorkspaceAvailable(folder) {
  const resolved = resolveWorkspaceDirectory(folder);
  return resolved !== null && path.relative(folder, resolved) === "";
}

module.exports = { resolveWorkspaceDirectory, isDefaultWorkspaceAvailable };
