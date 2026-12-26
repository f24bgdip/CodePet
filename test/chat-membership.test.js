const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore } = require("../src/chat/chat-store");
const capabilities = require("../src/providers/provider-capabilities");
const { ChatRoom } = require("../src/chat/chat-room");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-members-"));
  const store = new ChatStore({ root }).init();
  const defs = ["claude", "codex", "agy"].map(id => ({
    id, name: id, status: "cli", commandPath: "fixture", catalogStatus: "ready", authStatus: "authenticated",
    aliases: [id], models: ["fixture"], modelOptions: id === "codex"
      ? [{ id: "fixture" }, { id: "shared-model", efforts: ["low"], serviceTiers: ["fast"] },
        { id: "astra-model", efforts: ["high"], serviceTiers: ["fast"] }, { id: "luna-model", efforts: ["low"], serviceTiers: ["fast"] }]
      : [{ id: "fixture" }],
  }));
  const defaults = { claude: { mention: "클" }, codex: { mention: "짚" } };
  let savedCodexProfiles = [];
  let savedAgyProfiles = [];
  const local = ["api", "local"].map(kind => ({ key: kind, label: "엑사원", model: "model", kind }));
  const settings = { main: "codex" };
  t.mock.method(capabilities, "createCapabilityService", () => ({
    defs, getRecord: id => defs.find(record => record.id === id), discover: async () => defs,
  }));
  const modulePath = require.resolve("../src/chat/chat-ipc");
  delete require.cache[modulePath];
  const { createChatFeature } = require(modulePath);
  const handlers = new Map();
  const feature = createChatFeature({ store, getGeneralSettings: () => settings, getMainAgent: () => settings.main,
    getMainAgents: () => settings.mains || (settings.main ? [settings.main] : []), getTeamDefaults: () => settings.team,
    getDefaultIdentities: () => defaults,
    getDefaultAccountParticipants: () => settings.chatDefaultAccountParticipants || [],
    getModelDefaults: () => settings.chatModelDefaults || {},
    codexAccounts: { list: () => savedCodexProfiles, discover: async (_key, record) => ({ ...record, catalogStatus: "ready" }),
      record: (_key, record) => ({ ...record, catalogStatus: "ready" }) },
    agyAccounts: { list: () => savedAgyProfiles, discover: async (_key, record) => ({ ...record, providerId: "agy", catalogStatus: "ready" }),
      record: (_key, record) => ({ ...record, providerId: "agy", catalogStatus: "ready", modelOptions: [{ id: "claude-sonnet-5-5-high" }] }) },
    getLocalModels: () => local, electron: { ipcMain: { handle: (key, fn) => handlers.set(key, fn), on() {} },
      BrowserWindow: class {}, dialog: {}, shell: {} } });
  t.after(async () => {
    await feature.shutdown();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
    delete require.cache[modulePath];
  });
  feature.registerIpcHandlers();
  const invoke = (method, input) => handlers.get("chat:" + method)({}, input);
  return { store, invoke, defs, settings, defaults, feature,
    setSavedCodexProfiles: (profiles) => { savedCodexProfiles = profiles; },
    setSavedAgyProfiles: (profiles) => { savedAgyProfiles = profiles; } };
}

test("tool auto-approval is opt-in for new local writable threads and preserves each CLI override", async t => {
  const { invoke, store, settings } = fixture(t);
  const { id: projectId } = store.createProject(store.root);
  const create = async () => (await invoke("sessions:create", { projectId })).activeSessionId;
  settings.defaultPermissionMode = "workspace-write";
  const old = await create();
  assert.ok(!store.readMeta(old).agents.codex.autoApprove);
  settings.defaultToolAutoApprove = true;
  const sessionId = await create();
  assert.equal(store.readMeta(sessionId).agents.codex.autoApprove, true);
  assert.ok(!store.readMeta(old).agents.codex.autoApprove);
  assert.equal((await invoke("agent:configure", { sessionId, agentId: "codex", patch: { autoApprove: false } })).ok, true);
  await invoke("agent:add", { sessionId, providerId: "claude", profileKey: "" });
  await invoke("agent:add", { sessionId, providerId: "local", profileKey: "api" });
  const agents = store.readMeta(sessionId).agents;
  assert.equal(agents.codex.autoApprove, false);
  assert.equal(agents.claude.autoApprove, true);
  assert.ok(!agents["local-1"].autoApprove);
  const blank = (await invoke("sessions:create")).activeSessionId;
  assert.ok(!store.readMeta(blank).agents.codex.autoApprove);
  assert.equal((await invoke("sessions:set-project", { sessionId: blank, projectId })).ok, true);
  assert.equal(store.readMeta(blank).agents.codex.autoApprove, true);
  for (const mode of ["workspace-read", "chat"]) {
    settings.defaultPermissionMode = mode;
    assert.ok(!store.readMeta(await create()).agents.codex.autoApprove);
  }
  settings.defaultToolAutoApprove = false;
  settings.defaultPermissionMode = "workspace-write";
  assert.ok(!store.readMeta(await create()).agents.codex.autoApprove);
  assert.equal(store.readMeta(sessionId).agents.claude.autoApprove, true);
});

test("new threads start with every available CLI, membership and main changes stay with the thread and its forks", async t => {
  const { invoke, store, settings, defs, feature } = fixture(t);
  defs[2].authStatus = "unauthenticated";
  const { activeSessionId: sessionId, session } = await invoke("state");
  assert.deepEqual(session.agents.map(a => [a.id, a.isMain]), [["codex", true], ["claude", false]]);
  const add = (providerId, profileKey = "") => invoke("agent:add", { sessionId, providerId, profileKey });
  const patch = (agentId, patch) => invoke("agent:configure", { sessionId, agentId, patch });
  const remove = agentId => invoke("agent:remove", { sessionId, agentId });
  assert.deepEqual((await invoke("accounts:list")).accounts.map(a => [a.providerId, a.kind]),
    [["claude", "cli"], ["codex", "cli"], ["local", "api"], ["local", "local"]]);
  assert.equal((await add("agy")).ok, false);
  assert.equal((await add("codex")).ok, false);
  assert.equal((await patch("claude", { enabled: true })).ok, true);
  assert.equal((await patch("codex", { mention: "클" })).ok, false);
  assert.equal((await add("claude")).ok, false);
  assert.equal((await add("local", "api")).ok, true);
  const joined = await add("local", "local");
  assert.deepEqual(joined.session.agents.filter(a => a.providerId === "local").map(a => a.mention), ["엑사원", "엑사원-2"]);
  assert.equal((await patch("local-1", { isMain: true })).ok, false);
  assert.equal((await remove("codex")).ok, false);
  assert.equal((await patch("claude", { isMain: true })).ok, true);
  assert.deepEqual(store.readMeta(sessionId).mainAgentIds, ["codex", "claude"]);
  assert.deepEqual((await invoke("state")).session.agents.filter(a => a.isMain).map(a => a.id).sort(), ["claude", "codex"]);
  assert.equal((await remove("codex")).ok, false);
  assert.equal((await patch("codex", { isMain: false })).ok, true);
  assert.equal((await remove("codex")).ok, true);
  assert.equal((await patch("claude", { isMain: false })).ok, true);
  assert.deepEqual(store.readMeta(sessionId).mainAgentIds, []);
  const noMain = await invoke("state");
  assert.deepEqual(noMain.session.agents.filter(a => a.isMain), []);
  assert.deepEqual(store.readMeta(sessionId).mainAgentIds, []);
  assert.equal((await patch("claude", { isMain: true })).ok, true);
  defs[2].authStatus = "authenticated";
  feature.refreshAgents();
  const fork = await invoke("sessions:fork", { sessionId });
  assert.deepEqual(fork.session.agents.map(a => a.id), ["claude", "local-1", "local-2"]);
  assert.equal(fork.session.meta.mainAgentId, "claude");
  assert.deepEqual(fork.session.meta.mainAgentIds, ["claude"]);
  assert.equal((await add("codex")).ok, true);
  assert.equal(store.readMeta(fork.session.meta.id).agents.codex, undefined);
  settings.main = "agy";
  settings.mains = ["agy", "codex"];
  const next = await invoke("sessions:create");
  assert.deepEqual(next.session.agents.map(a => a.id), ["agy", "codex", "claude"]);
  assert.deepEqual(next.session.agents.filter(a => a.isMain).map(a => a.id).sort(), ["agy", "codex"].sort());
  assert.deepEqual(store.readMeta(next.activeSessionId).mainAgentIds, ["agy", "codex"]);
  const original = await invoke("sessions:select", { sessionId });
  assert.equal(original.session.agents.find(a => a.isMain).id, "claude");
  assert.equal(original.session.agents.length, 4);
  settings.team = { members: [
    { id: "writer", providerId: "agy", enabled: true },
    { id: "reviewer", providerId: "codex", enabled: true },
  ], mainMemberIds: ["writer", "reviewer"] };
  const teamThread = await invoke("sessions:create");
  assert.deepEqual(store.readMeta(teamThread.activeSessionId).mainAgentIds, ["writer", "reviewer"]);
  assert.deepEqual(teamThread.session.agents.filter(a => a.isMain).map(a => a.id).sort(), ["reviewer", "writer"]);
});

test("opening a legacy room preserves CLI settings, profiles, history and timestamp without enrolling future logins", async t => {
  const { store, invoke, defaults, feature } = fixture(t);
  defaults.agy = { hidden: true };
  const legacy = store.createSession({ agents: { claude: { enabled: false, name: "검토" },
    "local-1": { profileKey: "api", providerId: "local", name: "엑사원" } } });
  store.appendEvent(legacy.id, { kind: "message", message: { id: "m1", authorType: "user", author: "user", text: "history" } });
  const before = store.readMeta(legacy.id);
  const { session } = await invoke("state");
  assert.equal(session.messages[0].text, "history");
  assert.equal(session.agents.find(a => a.isMain).id, "codex");
  assert.equal(session.agents.find(a => a.id === "local-1").mention, "엑사원");
  assert.equal(store.readMeta(legacy.id).updatedAt, before.updatedAt);
  assert.deepEqual(session.meta.agents.claude, before.agents.claude);
  const legacyMain = store.createSession({ agents: { claude: {}, codex: {} } });
  store.updateMeta(legacyMain.id, { mainAgentId: "claude" });
  await invoke("sessions:select", { sessionId: legacyMain.id });
  assert.deepEqual(store.readMeta(legacyMain.id).mainAgentIds, ["claude"]);
  delete defaults.agy;
  feature.refreshAgents();
  await invoke("sessions:select", { sessionId: legacy.id });
  assert.deepEqual((await invoke("state")).session.agents.map(a => a.id), ["codex", "claude", "local-1"]);
});

test("CLI choices follow login and visibility, including AGY's model probe, without changing existing rooms", async t => {
  const { invoke, feature, defs, defaults, settings } = fixture(t);
  defs[0].authStatus = "unknown";
  defs[1].authStatus = "unauthenticated";
  defs[2].authStatus = "unknown";
  const candidates = async () => (await feature.loadModelCatalog(true)).filter(p => p.mainEligible).map(p => p.id);
  assert.deepEqual(await candidates(), ["agy"]);
  const first = await invoke("state");
  assert.deepEqual(first.session.agents.map(a => a.id), ["agy"]);
  defaults.agy = { hidden: true };
  assert.deepEqual(await candidates(), []);
  assert.equal((await invoke("accounts:list")).accounts.some(a => a.kind === "cli"), false);
  const empty = await invoke("sessions:create");
  assert.deepEqual(empty.session.agents, []);
  defs[0].authStatus = defs[1].authStatus = "authenticated";
  settings.main = "codex";
  assert.deepEqual(await candidates(), ["claude", "codex"]);
  const loaded = await invoke("state");
  assert.deepEqual(loaded.session.agents.map(a => a.id), ["codex", "claude"]);
  delete defaults.agy;
  const restored = await invoke("sessions:select", { sessionId: first.activeSessionId });
  assert.deepEqual(restored.session.agents.map(a => a.id), ["agy"]);
});

test("new threads add configured saved profiles once, skip deleted profiles, and keep the selected main CLI", async t => {
  const { invoke, store, settings, setSavedCodexProfiles } = fixture(t);
  setSavedCodexProfiles([{ key: "astra-profile", label: "Astra" }, { key: "luna-profile", label: "Luna" },
    { key: "manual-profile", label: "Manual" }]);
  settings.chatDefaultAccountParticipants = [
    { providerId: "codex", profileKey: "astra-profile", enabled: true, name: "Astra", mention: "astra-chappie",
      character: "deepseek", model: "astra-model", effort: "high", fastMode: true },
    { providerId: "codex", profileKey: "luna-profile", enabled: true, name: "Luna", mention: "luna-chappie",
      character: "codex", model: "luna-model", effort: "low", fastMode: false },
    { providerId: "codex", profileKey: "manual-profile", enabled: false, name: "Manual", mention: "manual-chappie",
      character: "claude", model: "shared-model", effort: "low", fastMode: false },
    { providerId: "codex", profileKey: "astra-profile", enabled: true, name: "duplicate", mention: "duplicate", model: "default" },
    { providerId: "codex", profileKey: "deleted-profile", enabled: true, name: "Deleted", mention: "deleted", model: "default" },
  ];
  settings.chatModelDefaults = { codex: { model: "shared-model", effort: "low", fastMode: true } };
  settings.main = "agy";
  const created = await invoke("sessions:create");
  assert.equal(created.ok, true, created.error);
  const { activeSessionId } = created;
  const meta = store.readMeta(activeSessionId);
  assert.equal(meta.mainAgentId, "agy");
  assert.deepEqual(Object.keys(meta.agents), ["agy", "codex", "codex-2", "claude", "codex-3"]);
  assert.deepEqual(meta.agents["codex-2"], {
    providerId: "codex", profileKey: "astra-profile", enabled: true, name: "Astra", mention: "astra-chappie",
    character: "deepseek", model: "astra-model", effort: "high", fastMode: true,
  });
  assert.equal(created.session.agents.find(({ id }) => id === "codex").model, "shared-model");
  assert.equal(created.session.agents.find(({ id }) => id === "codex").fastMode, true);
  const astra = created.session.agents.find(({ id }) => id === "codex-2");
  const luna = created.session.agents.find(({ id }) => id === "codex-3");
  assert.equal(astra.model, "astra-model");
  assert.equal(astra.effort, "high");
  assert.equal(astra.fastMode, true);
  assert.equal(astra.character, "deepseek");
  assert.equal(luna.model, "luna-model");
  assert.equal(luna.effort, "low");
  assert.equal(luna.fastMode, false);
  assert.equal(luna.character, "codex");
  assert.equal(meta.agents["codex-3"].profileKey, "luna-profile");
  assert.deepEqual(settings.chatDefaultAccountParticipants[1], {
    providerId: "codex", profileKey: "luna-profile", enabled: true, name: "Luna", mention: "luna-chappie",
    character: "codex", model: "luna-model", effort: "low", fastMode: false,
  });
  assert.equal(meta.agents["codex-4"], undefined);
  assert.equal(settings.chatDefaultAccountParticipants[2].enabled, false);
  const added = await invoke("agent:add", { sessionId: activeSessionId, providerId: "codex", profileKey: "manual-profile" });
  assert.equal(added.ok, true, added.error);
  assert.equal(store.readMeta(activeSessionId).agents["codex-4"].profileKey, "manual-profile");
  const savedAccountMain = await invoke("agent:configure", { sessionId: activeSessionId, agentId: "codex-2", patch: { isMain: true } });
  assert.equal(savedAccountMain.ok, true, savedAccountMain.error);
  assert.ok(store.readMeta(activeSessionId).mainAgentIds.includes("codex-2"));
});

test("new threads add a saved AGY profile with its Claude model as a separate participant", async t => {
  const { invoke, store, settings, defs, setSavedAgyProfiles, setSavedCodexProfiles } = fixture(t);
  defs.push({ id: "copilot", name: "Copilot", status: "cli", commandPath: "fixture", catalogStatus: "ready",
    authStatus: "authenticated", aliases: ["copilot"], models: ["fixture"], modelOptions: [{ id: "fixture" }] });
  setSavedAgyProfiles([{ key: "agy-profile", label: "writer@example.test" }]);
  setSavedCodexProfiles([{ key: "codex-profile", label: "Ace Pilot" }]);
  settings.chatDefaultAccountParticipants = [{ providerId: "agy", profileKey: "agy-profile", enabled: true,
    name: "Chappie", mention: "agy-1", model: "claude-sonnet-5-5-high", effort: "default", character: "", fastMode: false },
    { providerId: "codex", profileKey: "codex-profile", enabled: true, name: "Ace Pilot", mention: "ace-pilot" }];
  const created = await invoke("sessions:create");
  assert.equal(created.ok, true, created.error);
  const meta = store.readMeta(created.activeSessionId);
  assert.equal(meta.agents["agy-1"].providerId, "agy");
  assert.equal(meta.agents["agy-1"].profileKey, "agy-profile");
  assert.equal(meta.agents["agy-1"].model, "claude-sonnet-5-5-high");
  const agent = created.session.agents.find(({ id }) => id === "agy-1");
  assert.equal(agent.name, "Scribe");
  assert.equal(agent.mention, "scribe");
  assert.equal(agent.model, "claude-sonnet-5-5-high");
  assert.deepEqual(created.session.agents.map(({ id }) => id), ["agy", "codex", "codex-2", "copilot", "agy-1", "claude"]);

  settings.chatDefaultAccountParticipants = [{ providerId: "agy", profileKey: "agy-profile", enabled: true,
    name: "My writer", mention: "writer", model: "claude-sonnet-5-5-high" }];
  const customized = await invoke("sessions:create");
  const customizedAgent = customized.session.agents.find(({ id }) => id === "agy-1");
  assert.equal(customizedAgent.name, "My writer");
  assert.equal(customizedAgent.mention, "writer");
});

test("a missing CLI or a named nonmember never redirects the message to a different participant", async () => {
  const calls = [];
  const agent = { id: "codex", aliases: ["codex"], isMain: true, available: true, enabled: true };
  const room = new ChatRoom({ agents: [agent], meta: { mainAgentId: "codex",
    excludedClis: [{ id: "claude", aliases: ["클"], available: false }] },
    runAgent({ agent }) { calls.push(agent.id); return { promise: Promise.resolve({ ok: true, text: "ok" }) }; } });
  room.sendUserMessage("@클 확인해");
  room.setAgents([{ id: "local-1", available: true, enabled: true, aliases: ["엑사원"] }]);
  room.sendUserMessage("안녕");
  await room.waitForIdle();
  assert.deepEqual(calls, []);
  room.sendUserMessage("@엑사원 확인해");
  await room.waitForIdle();
  assert.deepEqual(calls, ["local-1"]);
});
