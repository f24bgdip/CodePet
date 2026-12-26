const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { registerSettingsIpc } = require("../src/main/settings-ipc");

function setup(startProviderLogin) {
  const handlers = new Map();
  const ipcMain = {
    handle: (channel, handler) => handlers.set(channel, handler),
    on() {},
  };
  registerSettingsIpc({
    ipcMain, shell: {}, uiText: (text) => text, getInstalledFonts: async () => [],
    chatFeature: { getWindow: () => null }, openCodexLoginTerminal: async () => true,
    switchCodexAccount: async () => true, switchProviderAccount: async () => true,
    deleteProviderAccount: () => true, startProviderLogin, appUpdateChecker: {},
    updater: new EventEmitter(), readGeneralSettings: () => ({}),
    getSettingsData: async () => ({ ready: true }),
  });
  return handlers;
}

test("Copilot sign-in IPC opens the provider login flow", async () => {
  const calls = [];
  const handlers = setup(async (provider) => { calls.push(provider); return true; });
  const result = await handlers.get("settings:copilot-login")();
  assert.deepEqual(calls, ["copilot"]);
  assert.deepEqual(result, { ok: true });
});

test("Copilot sign-in IPC returns terminal launch failures to settings", async () => {
  const handlers = setup(async () => { throw new Error("terminal unavailable"); });
  const result = await handlers.get("settings:copilot-login")();
  assert.deepEqual(result, { ok: false, error: "terminal unavailable" });
});
