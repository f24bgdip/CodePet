const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore } = require("../src/chat/chat-store");
const { createChatProjectWorkspace } = require("../src/chat/chat-project-workspace");
const { registerProjectsIpc } = require("../src/chat/ipc/projects");

function setupHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-set-project-"));
  const projADir = path.join(root, "proj-a");
  const projBDir = path.join(root, "proj-b");
  fs.mkdirSync(projADir, { recursive: true });
  fs.mkdirSync(projBDir, { recursive: true });

  const store = new ChatStore({ root: path.join(root, "store") }).init();
  const projectA = store.createProject(projADir);
  const projectB = store.createProject(projBDir);
  const folderA = store.createFolder(projectA.id, "Docs");

  const handlers = new Map();
  const rooms = new Map();
  const broadcasts = [];
  const workspaceJobs = new Set();
  const services = { store, workspaceTools: null, shuttingDown: false };
  let activeSessionId = null;

  const publicMeta = (meta) => meta;
  const sessionsPayload = () => ({ sessions: store.listSessions(), projects: store.listProjects() });
  const refreshRoomAgents = () => {};
  const requireSession = (id) => {
    if (!store.readMeta(id)) throw new Error("missing session");
  };
  const closeWorkspaceTools = () => { services.workspaceTools = null; };
  const broadcast = (channel, payload) => broadcasts.push({ channel, payload });

  const ws = createChatProjectWorkspace({
    services,
    publicMeta,
    options: { getGeneralSettings: () => ({ defaultPermissionMode: "workspace-write", defaultWorkspaceMode: "worktree", defaultToolAutoApprove: true }) },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    workspaceJobs,
    rooms,
    ensureStore: () => true,
    sessionsPayload,
    refreshRoomAgents,
    requireSession,
    closeWorkspaceTools,
  });

  registerProjectsIpc({
    services,
    publicMeta,
    workspaceJobs,
    discoverParticipants: async () => {},
    createThread: (opts) => store.createSession(opts),
    rooms,
    refreshProvidersInBackground: () => {},
    broadcast,
    sessionsPayload,
    getActiveSessionId: () => activeSessionId,
    setActiveSessionId: (id) => { activeSessionId = id; },
    getRoom: (id) => rooms.get(id),
    refreshRoomAgents,
    sessionState: (id) => store.readMeta(id),
    requireSession,
    activeWorkspace: () => {},
    checkFastMode: () => {},
    prepareRoomSettings: async () => {},
    ...ws,
    wrap: (fn) => async (...args) => ({ ok: true, ...(await fn(...args)) }),
    requireLocalLinkWindow: () => {},
    closeWorkspaceTools,
    register: (channel, handler) => handlers.set(channel, handler),
  });

  const setProject = (sessionId, projectId) => handlers.get("chat:sessions:set-project")({ sessionId, projectId }, null, null);
  const cleanup = () => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  };

  return { store, projectA, projectB, folderA, rooms, services, broadcasts, setProject, setActive: (id) => { activeSessionId = id; }, cleanup };
}

test("chat:sessions:set-project assigns, moves, and clears a non-empty inactive thread safely", async (t) => {
  const h = setupHarness();
  t.after(h.cleanup);

  const active = h.store.createSession({ projectId: null });
  h.setActive(active.id);

  const thread = h.store.createSession({
    projectId: null,
    permissionMode: "chat",
    pendingToolAutoApprove: true,
    agents: { a: { providerId: "codex" } },
  });
  h.store.appendEvent(thread.id, { kind: "message", message: { id: "m1", ts: 10, authorType: "user", author: "user", text: "hello" } });
  assert.equal(h.store.readMessagesPage(thread.id, { limit: 1 }).messages.length, 1);
  const initialUpdatedAt = h.store.readMeta(thread.id).updatedAt;

  // Assign project A to non-empty inactive thread
  const assigned = await h.setProject(thread.id, h.projectA.id);
  assert.equal(assigned.ok, true);
  assert.equal(assigned.meta.projectId, h.projectA.id);
  assert.equal(assigned.meta.workspace, h.projectA.path);
  assert.equal(assigned.meta.folderId, null);
  assert.equal(assigned.meta.worktree ?? null, null);
  assert.equal(assigned.meta.permissionMode, "chat");
  assert.equal(assigned.meta.pendingToolAutoApprove, true);
  assert.equal(assigned.meta.agents.a.autoApprove, undefined);
  assert.equal(assigned.meta.updatedAt, initialUpdatedAt);
  assert.equal(h.broadcasts.at(-1)?.channel, "chat:sessions-changed");

  // Move to project B (clears folderId from project A, preserves updatedAt)
  h.store.setSessionFolder(thread.id, h.folderA.id);
  assert.equal(h.store.readMeta(thread.id).folderId, h.folderA.id);
  const moved = await h.setProject(thread.id, h.projectB.id);
  assert.equal(moved.meta.projectId, h.projectB.id);
  assert.equal(moved.meta.workspace, h.projectB.path);
  assert.equal(moved.meta.folderId, null);
  assert.equal(moved.meta.updatedAt, initialUpdatedAt);

  // Clear project (resets permissionMode to chat, preserves updatedAt)
  h.store.updateMeta(thread.id, { permissionMode: "workspace-write" }, { touchUpdatedAt: false });
  const cleared = await h.setProject(thread.id, null);
  assert.equal(cleared.meta.projectId, null);
  assert.equal(cleared.meta.workspace, null);
  assert.equal(cleared.meta.folderId, null);
  assert.equal(cleared.meta.permissionMode, "chat");
  assert.equal(cleared.meta.updatedAt, initialUpdatedAt);
});

test("chat:sessions:set-project rejects busy threads and active terminals", async (t) => {
  const h = setupHarness();
  t.after(h.cleanup);

  const thread = h.store.createSession({ projectId: null });
  h.store.appendEvent(thread.id, { kind: "message", message: { id: "m-busy", ts: 20, authorType: "user", author: "user", text: "busy" } });

  h.rooms.set(thread.id, {
    activeRuns: 1,
    turnState: () => ({ current: null, queue: [], deferred: [] }),
    pendingApprovals: new Set(),
  });
  await assert.rejects(() => h.setProject(thread.id, h.projectA.id));

  h.rooms.delete(thread.id);
  h.services.workspaceTools = { sessionId: thread.id, terminal: {} };
  await assert.rejects(() => h.setProject(thread.id, h.projectA.id));
});

test("ChatStore rejects non-object options and uninitialized writes so tests cannot hit defaultRoot", () => {
  assert.throws(() => new ChatStore("C:\\temp\\not-an-options-object"), TypeError);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-uninit-store-"));
  try {
    const uninitialized = new ChatStore({ root });
    assert.equal(uninitialized.readOnly, true);
    assert.throws(() => uninitialized.createProject(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
