const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { ChatStore } = require("../src/chat/chat-store");
const { NativeSessionLink } = require("../src/chat/chat-native-sessions");
const { readMessageRange } = require("../src/chat/chat-history");
const capabilities = require("../src/providers/provider-capabilities");
const runner = require("../src/chat/chat-agent-runner");

function temporaryStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-native-session-"));
  t.after(() => {
    assert.ok(fs.realpathSync(root).startsWith(fs.realpathSync(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return new ChatStore({ root }).init();
}

test("native links survive restart, isolate participants/rooms/scopes, and reject stale writes", t => {
  const store = temporaryStore(t);
  const room = store.createSession({}).id;
  const other = store.createSession({}).id;
  const scope = { providerId: "codex", profileKey: "a", home: "home-a", cwd: "project-a", permissionMode: "chat", autoApprove: false, model: "default", effort: "default" };
  const id = randomUUID();
  const first = new NativeSessionLink(store, room, "codex", scope);
  first.observe(id); first.delivered("m1");
  store.close();
  const reopened = new NativeSessionLink(new ChatStore({ root: store.root }).init(), room, "codex", scope);
  assert.equal(reopened.cliSessionId, id);
  assert.equal(reopened.lastMessageId, "m1");
  first.delivered("stale");
  assert.equal(new NativeSessionLink(store, room, "codex", scope).lastMessageId, "m1");
  assert.equal(new NativeSessionLink(store, room, "codex-2", scope).cliSessionId, null);
  assert.equal(new NativeSessionLink(store, other, "codex", scope).cliSessionId, null);
  for (const key of Object.keys(scope)) {
    const existing = new NativeSessionLink(store, room, "codex", scope);
    existing.observe(id); existing.delivered("m1");
    const changed = new NativeSessionLink(store, room, "codex", { ...scope, [key]: "changed" });
    assert.equal(changed.cliSessionId, null, key);
    assert.equal(changed.lastMessageId, null, key);
  }
  assert.throws(() => reopened.observe(randomUUID()), /이어받지/);
  const before = fs.readFileSync(path.join(store.sessionDir(room), "native-sessions.json"), "utf8");
  store.readOnly = true;
  new NativeSessionLink(store, room, "codex", scope).observe(id);
  assert.equal(fs.readFileSync(path.join(store.sessionDir(room), "native-sessions.json"), "utf8"), before);
  assert.equal(store.readMeta(room).nativeSessions, undefined);
});

test("protection matches the original provider and full execution scope only", t => {
  const store = temporaryStore(t), room = store.createSession({}).id;
  const nativeId = randomUUID();
  const oldScope = { providerId: "codex", profileKey: "a", activeKey: "a", home: "home-a", cwd: "project-a",
    permissionMode: "chat", autoApprove: false, model: "model-a", effort: "high" };
  const fallback = { ...oldScope, model: "default", effort: "default" };
  for (const field of ["providerId", "profileKey", "activeKey", "home", "cwd", "permissionMode", "autoApprove"]) {
    new NativeSessionLink(store, room, "codex", oldScope).observe(nativeId);
    assert.throws(() => new NativeSessionLink(store, room, "codex", fallback, { protectedScopes: [oldScope] }), /대화 연결을 유지/);
    const newScope = { ...fallback, [field]: "different" };
    const protectedScopes = [{ ...oldScope, [field]: "different" }];
    assert.equal(new NativeSessionLink(store, room, "codex", newScope, { protectedScopes }).cliSessionId, null, field);
  }
});

test("model-independent native scopes migrate previous model/effort cursors and still protect unavailable selections", t => {
  const store = temporaryStore(t), room = store.createSession({}).id;
  const nativeId = randomUUID();
  const base = { providerId: "codex", profileKey: "a", activeKey: "a", home: "home-a", cwd: "project-a",
    permissionMode: "chat", autoApprove: false };
  const oldScope = { ...base, model: "model-a", effort: "high" };
  const old = new NativeSessionLink(store, room, "codex", oldScope);
  old.observe(nativeId); old.delivered("last-message");

  const current = new NativeSessionLink(store, room, "codex", base, { legacyScopes: [{ scope: oldScope }] });
  assert.equal(current.cliSessionId, nativeId);
  assert.equal(current.lastMessageId, "last-message");
  assert.throws(() => new NativeSessionLink(store, room, "codex", base, { protectedScopes: [base] }), /대화 연결을 유지/);
});

test("native sessions containing project memory cannot resume after detaching the project", t => {
  const store = temporaryStore(t), room = store.createSession({}).id;
  const scope = { providerId: "codex", cwd: "same-folder" };
  const nativeId = randomUUID();
  new NativeSessionLink(store, room, "codex", scope).observe(nativeId);
  const project = new NativeSessionLink(store, room, "codex", scope, { memoryProjectId: "project-a" });
  assert.equal(project.cliSessionId, nativeId, "pre-memory sessions still resume");
  project.delivered("m1");
  const same = new NativeSessionLink(store, room, "codex", scope, { memoryProjectId: "project-a" });
  assert.equal(same.lastMessageId, "m1");
  const detached = new NativeSessionLink(store, room, "codex", scope);
  assert.equal(detached.cliSessionId, null);
  assert.equal(detached.lastMessageId, null);
});

test("incremental context retains all unseen messages and honors a concurrent broadcast snapshot", t => {
  const store = temporaryStore(t), room = store.createSession({}).id;
  const append = (id, authorType = "user", author = "user") => store.appendEvent(room, { kind: "message", message: { id, text: `한글 ${id}`, authorType, author } });
  append("anchor");
  append("own", "agent", "codex");
  append("system", "system", "system");
  for (let i = 0; i < 160; i++) append(`unseen-${i}`);
  append("late", "agent", "claude");
  store.appendEvent(room, { kind: "cli-session", cliSessionId: randomUUID() });
  const messages = readMessageRange(store.transcriptPath(room), { afterId: "anchor", throughId: "unseen-159", agentId: "codex" });
  assert.equal(messages.length, 160);
  assert.equal(messages[0].id, "unseen-0");
  assert.equal(messages.at(-1).id, "unseen-159");
  assert.equal(readMessageRange(store.transcriptPath(room), { afterId: "missing", throughId: "late", agentId: "codex" }), null);
});

test("deleted chats cannot be recreated by late session callbacks; corrupt cursors fail visibly", t => {
  const store = temporaryStore(t), room = store.createSession({}).id;
  const link = new NativeSessionLink(store, room, "codex", {});
  link.observe(randomUUID());
  store.deleteSession(room);
  link.delivered("late");
  assert.equal(fs.existsSync(store.sessionDir(room)), false);
  const other = store.createSession({}).id;
  fs.writeFileSync(path.join(store.sessionDir(other), "native-sessions.json"), "[]");
  assert.throws(() => new NativeSessionLink(store, other, "codex", {}), /읽지 못했습니다/);
});

test("a native cursor crosses a queued gap only after delivery, including across restart", t => {
  const store = temporaryStore(t), room = store.createSession({}).id;
  const link = new NativeSessionLink(store, room, "codex", {});
  link.observe(randomUUID());
  link.delivered("anchor");
  link.deliveredSeparately("steered");
  const history = ["queued", "steered", "peer-reply"].map(id => ({ id }));
  const partial = link.planDelivery(history, new Set(["queued", "steered"]));
  assert.deepEqual(partial.messages.map(m => m.id), ["peer-reply"]);
  partial.confirm();
  const resumed = new NativeSessionLink(store, room, "codex", {});
  assert.equal(resumed.lastMessageId, "anchor");
  const remainder = resumed.planDelivery(history, new Set());
  assert.deepEqual(remainder.messages.map(m => m.id), ["queued"]);
  remainder.confirm();
  assert.equal(resumed.lastMessageId, "peer-reply");
  assert.equal(resumed.deliveredAhead.size, 0);
});

async function setup(t, providerId, behavior, { modelDefaults, modelOptions, getGeneralSettings, withPeer } = {}) {
  const store = temporaryStore(t), calls = [];
  const record = { id: providerId, name: providerId, status: "cli", aliases: [providerId], commandPath: "fixture",
    catalogStatus: "ready", modelOptions: modelOptions || [{ id: "fixture" }], permissions: { chat: { supported: true } } };
  const defs = [record];
  if (withPeer) defs.push({ ...record, id: "claude", name: "Claude", aliases: ["claude"],
    authStatus: "unauthenticated", commandPath: "fixture-peer" });
  t.mock.method(capabilities, "createCapabilityService", () => ({ defs,
    getRecord: id => withPeer ? defs.find(r => r.id === id) : record, discover: async () => defs }));
  t.mock.method(runner, "runAgentProcess", input => {
    calls.push(input);
    const flag = providerId === "codex" ? "resume" : providerId === "agy" ? "--conversation" : "--resume";
    const position = input.argv.indexOf(flag);
    const resumedId = position >= 0 ? input.argv[position + 1] : null;
    const id = resumedId || randomUUID();
    const init = input.liveCodex ? { type: "thread.started", thread_id: id }
      : providerId === "agy" ? { event: "init", conversation_id: id }
        : { type: "system", subtype: "init", session_id: id };
    input.parseLine(JSON.stringify(init));
    const result = behavior?.({ input, resumedId, calls, id }) || { ok: true, text: "fixture-own-answer" };
    if (result.promise) return result;
    return { promise: Promise.resolve(result), cancel() {} };
  });
  const modulePath = require.resolve("../src/chat/chat-ipc");
  delete require.cache[modulePath];
  t.after(() => { delete require.cache[modulePath]; });
  const { createChatFeature } = require(modulePath);
  const handlers = new Map();
  const options = { getGeneralSettings, getModelDefaults: () => modelDefaults, store, storeRoot: store.root, platform: "linux", env: { CODEX_HOME: path.join(store.root, "source-codex") }, electron: { ipcMain: { handle: (name, handler) => handlers.set(name, handler), on() {} }, dialog: {}, BrowserWindow: class {}, shell: {} } };
  let feature;
  const restart = () => { feature?.shutdown(); feature = createChatFeature(options); feature.registerIpcHandlers(); };
  restart();
  t.after(() => feature.shutdown());
  const invoke = (name, input) => handlers.get(name)({}, input);
  const initial = await invoke("chat:state");
  const sessionId = initial.activeSessionId;
  let lastAnswerId = null;
  const send = async text => {
    assert.equal((await invoke("chat:send", { sessionId, text: `@${providerId} ${text}` })).ok, true);
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
      const state = await invoke("chat:state");
      const answers = state.session.messages.filter(message => message.authorType === "agent");
      if (answers.length && answers.at(-1).id !== lastAnswerId && !state.session.turnState.current) { lastAnswerId = answers.at(-1).id; return answers.at(-1); }
    }
    assert.fail("Response did not finish");
  };
  return { store, calls, invoke, send, restart, sessionId, record,
    activatePeer: () => { if (withPeer) defs.find(({ id }) => id === "claude").authStatus = "authenticated"; },
    refreshCatalog: () => feature.loadModelCatalog(true) };
}

test("a peer mention joins the existing CLI turn and is not replayed on resume", { timeout: 10000 }, async t => {
  let start, finish, delivered;
  const started = new Promise(resolve => { start = resolve; });
  const receipt = new Promise(resolve => { delivered = resolve; });
  const { calls, invoke, sessionId, send, restart, activatePeer } = await setup(t, "codex", ({ input, calls }) => {
    if (!input.liveCodex) return { ok: true, text: "@codex peer-review-once" };
    if (calls.length === 1) {
      start();
      return { promise: new Promise(resolve => { finish = resolve; }), cancel() {},
        steer(text) { delivered(text); return true; } };
    }
  }, { withPeer: true, getGeneralSettings: () => ({ busyMessageMode: { codex: "steer" } }) });
  activatePeer();
  const added = await invoke("chat:agent:add", { sessionId, providerId: "claude", profileKey: "" });
  assert.equal(added.ok, true, added.error);
  assert.ok((await invoke("chat:send", { sessionId, text: "@codex start" })).ok);
  await started;
  assert.ok((await invoke("chat:send", { sessionId, text: "@claude review" })).ok);
  const prompt = await receipt;
  assert.match(prompt, /\[@claude\] @codex peer-review-once/);
  assert.doesNotMatch(prompt, /\[User\]/);
  finish({ ok: true, text: "acknowledged" });
  for (let i = 0; i < 100 && (await invoke("chat:state")).session.turnState.current; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(calls.length, 2);
  restart();
  await send("resume");
  assert.doesNotMatch(calls.at(-1).prompt, /peer-review-once/);
});

test("send-now steers one quoted message and resumed CLI turns consume the remaining queue exactly once", async t => {
  const corrections = [];
  let start, finish;
  const started = new Promise(resolve => { start = resolve; });
  const { store, calls, invoke, send, restart, sessionId } = await setup(t, "codex", ({ calls }) => {
    if (calls.length > 1) return;
    start();
    return {
      promise: new Promise(resolve => { finish = resolve; }), cancel() {},
      steer(text) { corrections.push(text); return true; },
    };
  }, { getGeneralSettings: () => ({ busyMessageMode: { codex: "queue" } }) });
  const post = (text, extra) => invoke("chat:send", { sessionId, text, ...extra });
  await post("@codex original-secret");
  await started;
  await post("@codex first-queued-secret");
  await post("@codex correction-secret", { replyTo: { messageId: "prior", authorType: "agent", author: "codex", excerpt: "quoted words" } });
  await post("@codex last-queued-secret");
  const messages = store.readMessages(sessionId);
  const id = messages.find(m => m.text.includes("correction-secret")).id;
  const receipt = await invoke("chat:turn:send-now", { sessionId, messageId: id });
  assert.deepEqual(receipt.delivered, ["codex"]);
  assert.equal(corrections.length, 1);
  assert.match(corrections[0], /quoted words.*correction-secret/);
  assert.deepEqual((await invoke("chat:turn:send-now", { sessionId, messageId: id })).delivered, []);
  finish({ ok: true, text: "incorporated" });
  for (let i = 0; i < 200 && (calls.length < 3 || (await invoke("chat:state")).session.turnState.current); i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(calls.length, 3);
  assert.match(calls[1].prompt, /first-queued-secret/);
  assert.doesNotMatch(calls[1].prompt, /last-queued-secret|correction-secret/);
  assert.match(calls[2].prompt, /last-queued-secret/);
  assert.doesNotMatch(calls[2].prompt, /first-queued-secret|correction-secret/);
  restart();
  await send("after-restart");
  assert.doesNotMatch(calls.at(-1).prompt, /first-queued-secret|last-queued-secret|correction-secret/);
});

test("an unconfirmed automatic steer is reported and does not replay through native history", async t => {
  let start, finish;
  const started = new Promise(resolve => { start = resolve; });
  const { store, calls, invoke, send, sessionId, record } = await setup(t, "claude", ({ calls }) => {
    if (calls.length !== 1) return;
    start();
    return {
      promise: new Promise(resolve => { finish = resolve; }), cancel() {},
      async steer() { throw Object.assign(new Error("ack disconnected"), { code: "STEER_DELIVERY_UNKNOWN" }); },
    };
  }, { getGeneralSettings: () => ({ busyMessageMode: { claude: "steer" } }) });
  record.version = "2.1.323";
  await invoke("chat:send", { sessionId, text: "@claude begin" });
  await started;
  await invoke("chat:send", { sessionId, text: "@claude ambiguous-secret" });
  for (let i = 0; i < 200 && !store.readMessages(sessionId).some(m => m.authorType === "system"); i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(store.readMessages(sessionId).some(m => m.authorType === "system" && /전달 확인/.test(m.text)));
  finish({ ok: true, text: "original done" });
  for (let i = 0; i < 200 && (await invoke("chat:state")).session.turnState.current; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await send("new-request");
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1].prompt, /ambiguous-secret/);
});

const defaultModelOptions = [{ id: "model-a", efforts: ["high"] }, { id: "model-b", efforts: ["low"] }];
const defaultModelFixture = { modelDefaults: { codex: { model: "model-a", effort: "high" } }, modelOptions: defaultModelOptions };

test("chat keeps all newly generated Codex images with their reply and does not repeat them at resume", async t => {
  const png = fs.readFileSync(path.join(__dirname, "..", "build", "icon.png"));
  const { send, store, sessionId } = await setup(t, "codex", ({ input, id, calls }) => {
    if (calls.length > 1) return { ok: true, text: "Ordinary follow-up" };
    const directory = path.join(input.env.CODEX_HOME, "generated_images", id);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "first.png"), png);
    fs.writeFileSync(path.join(directory, "second.png"), Buffer.concat([png, Buffer.from([1])]));
    return { ok: false, exitCode: 0, error: "빈 응답", text: "" };
  });
  const first = await send("Create two fixture images");
  assert.equal(first.error, undefined);
  assert.deepEqual(first.attachments.map(image => image.name).sort(), ["first.png", "second.png"]);
  assert.ok(first.attachments.every(image => image.kind === "image" && !image.fileName));
  const second = await send("Continue without images");
  assert.deepEqual(second.attachments, []);
  const saved = store.readMessagesPage(sessionId).messages.find(message => message.id === first.id);
  for (const image of saved.attachments) assert.ok(fs.existsSync(path.join(store.attachmentsDir(sessionId), image.fileName)));
});

for (const [unavailable, reducedOptions] of [
  ["model", defaultModelOptions.slice(1)],
  ["effort", [{ id: "model-a", efforts: ["low"] }, defaultModelOptions[1]]],
]) test(`temporarily missing default ${unavailable} cannot replace an existing native session`, async t => {
  const { store, calls, send, sessionId, record, refreshCatalog } = await setup(t, "codex", null, defaultModelFixture);
  const linkFile = path.join(store.sessionDir(sessionId), "native-sessions.json");
  assert.equal((await send("begin with the supported app default")).error, undefined);
  assert.ok(calls[0].argv.includes("model-a"));
  const original = fs.readFileSync(linkFile, "utf8");
  const nativeId = JSON.parse(original).codex.cliSessionId;

  record.modelOptions = reducedOptions;
  await refreshCatalog();
  const skipped = await send("during catalog loss");
  assert.equal(skipped.error, true);
  assert.match(skipped.text, /기존 CLI 대화 연결을 유지했습니다/);
  assert.equal(calls.length, 1, "do not launch the fallback CLI for a bound conversation");
  assert.equal(fs.readFileSync(linkFile, "utf8"), original, "keep the previous cursor byte-for-byte");

  record.modelOptions = defaultModelOptions;
  await refreshCatalog();
  assert.equal((await send("after catalog recovery")).error, undefined);
  assert.ok(calls[1].argv.includes("resume"));
  assert.ok(calls[1].argv.includes(nativeId));
  assert.match(calls[1].prompt, /during catalog loss/);
  assert.doesNotMatch(calls[1].prompt, /begin with the supported app default/);
});

test("fresh rooms can fall back; model and effort changes continue the native session", async t => {
  const { calls, send, invoke, store, sessionId, record, refreshCatalog } = await setup(t, "codex", null, defaultModelFixture);
  record.modelOptions = defaultModelOptions.slice(1);
  await refreshCatalog();
  assert.equal((await send("first turn with unavailable app default")).error, undefined);
  assert.ok(!calls[0].argv.includes("model-a"));

  record.modelOptions = defaultModelOptions;
  await refreshCatalog();
  assert.equal((await send("establish native session on app default")).error, undefined);
  assert.ok(calls[1].argv.includes("model-a"));
  const nativeId = JSON.parse(fs.readFileSync(path.join(store.sessionDir(sessionId), "native-sessions.json"), "utf8")).codex.cliSessionId;

  record.modelOptions = defaultModelOptions.slice(1);
  await refreshCatalog();
  assert.equal((await invoke("chat:agent:configure", { sessionId, agentId: "codex", patch: { model: "model-b", effort: "low" } })).ok, true);
  assert.equal((await send("explicit room override")).error, undefined);
  assert.ok(calls[2].argv.includes("model-b"));
  assert.ok(calls[2].argv.includes("resume"));
  assert.ok(calls[2].argv.includes(nativeId));
  assert.match(calls[2].prompt, /explicit room override/);
  assert.doesNotMatch(calls[2].prompt, /establish native session on app default/);
});

test("partial failure resumes without replaying the previously consumed user input", async t => {
  const {calls,send} = await setup(t,"codex", ({input,calls}) => {
    if(calls.length === 1) {
      input.onEvent({kind:"delta",text:"partial"});
      return {ok:false,text:"partial",status:"partial",error:"exit 7",exitCode:7};
    }
  });
  assert.equal((await send("already-consumed-secret")).error,true);
  assert.ok(!(await send("continue-after-failure")).error);
  assert.doesNotMatch(calls[1].prompt,/already-consumed-secret/);
});

for (const providerId of ["codex", "claude", "agy"]) test(`${providerId}: same native session across turns/restart, with incremental prompts`, async t => {
  const { store, calls, invoke, send, restart, sessionId } = await setup(t, providerId);
  assert.ok(!(await send("first-only-secret")).error);
  assert.ok(!(await send("second-only-question")).error);
  assert.match(calls[0].prompt, /first-only-secret/);
  assert.doesNotMatch(calls[1].prompt, /first-only-secret|fixture-own-answer/);
  assert.match(calls[1].prompt, /second-only-question/);
  const links = () => JSON.parse(fs.readFileSync(path.join(store.sessionDir(sessionId), "native-sessions.json"), "utf8"));
  const id = links()[providerId].cliSessionId;
  if (providerId === "codex") {
    assert.ok(calls[0].env.CODEX_HOME.startsWith(path.join(store.root, "runtime", "codex")));
    assert.ok(calls[0].argv.includes(`sqlite_home=${JSON.stringify(calls[0].env.CODEX_HOME)}`));
    assert.ok(!calls[0].argv.includes("--ephemeral"));
  }
  for (let i = 0; i < 65; i++) store.appendEvent(sessionId, { kind: "message", message: { id: `external-${i}`, text: `missed-${i}`, authorType: "user", author: "user" } });
  assert.ok(!(await send("third-only-question")).error);
  assert.match(calls[2].prompt, /missed-0\n/);
  assert.match(calls[2].prompt, /missed-64\n/);
  restart();
  await invoke("chat:state");
  // Only the latest page is mounted after restart; the cursor is independent.
  assert.ok(!(await send("fourth-only-question")).error);
  assert.equal(links()[providerId].cliSessionId, id);
  assert.ok(calls.slice(1).every(call => call.argv.includes(id)));
  if (providerId === "codex") assert.ok(calls.every(call => call.env.CODEX_HOME === calls[0].env.CODEX_HOME));
  assert.doesNotMatch(calls[3].prompt, /first-only-secret|second-only-question|third-only-question|missed-0/);
});

test("trace lookup follow-ups reuse the current native session without repeating the original task", async t => {
  const { calls, send } = await setup(t, "codex", ({ calls }) => ({ ok: true, text: calls.length === 1 ? '[[CODEPET_TRACE:{"agent":"claude"}]]' : "done" }));
  assert.ok(!(await send("original-task-marker")).error);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].argv.includes("resume"));
  assert.match(calls[1].prompt, /작업 기록 조회/);
  assert.doesNotMatch(calls[1].prompt, /original-task-marker/);
});

test("a missing native session fails visibly without silently starting a replacement", async t => {
  const { calls, send } = await setup(t, "claude", ({ resumedId }) => resumedId ? { ok: false, error: "No conversation found for session" } : null);
  assert.ok(!(await send("first")).error);
  const answer = await send("second");
  assert.equal(answer.error, true);
  assert.match(answer.text, /No conversation found/);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].argv.includes("--resume"));
});

test("legacy rooms migrate old model/effort scope even when switching to a new model before the first migrated turn", async t => {
  const { createHash } = require("node:crypto");
  const modelOptions = [
    { id: "model-old-retired", efforts: ["medium"] },
    { id: "model-a", efforts: ["high"] },
    { id: "model-b", efforts: ["low"] },
  ];
  const { store, calls, send, invoke, sessionId, record, refreshCatalog } = await setup(t, "claude", null, {
    modelDefaults: { claude: { model: "model-a", effort: "high" } },
    modelOptions,
  });

  // 1. Seed a turn so we know the exact runtime scope fields, then simulate a pre-migration legacy room
  // whose native-sessions.json holds a hash with an older model/effort recorded in transcript agentMeta
  // (or catalog), and the user switches to model-b BEFORE running the first migrated turn.
  assert.equal((await send("seed-turn")).error, undefined);
  const linkFile = path.join(store.sessionDir(sessionId), "native-sessions.json");
  const saved = JSON.parse(fs.readFileSync(linkFile, "utf8")).claude;
  const nativeId = saved.cliSessionId;

  // Record a historical message with agentMeta from an even older retired model not even in current catalog
  const historicalId = "m-historical-retired";
  store.appendEvent(sessionId, {
    kind: "message",
    message: {
      id: historicalId,
      authorType: "agent",
      author: "claude",
      text: "historical reply on retired model",
      agentMeta: { providerId: "claude", model: "claude-retired-legacy", effort: "xhigh" },
    },
  });
  store.appendEvent(sessionId, {
    kind: "message",
    message: {
      id: "m-user-before-migration",
      authorType: "user",
      author: "user",
      text: "user message delivered under legacy scope",
    },
  });

  // Remove retired model from catalog, keep model-a and model-b
  record.modelOptions = modelOptions.slice(1);
  await refreshCatalog();

  // Overwrite native-sessions.json with a legacy scope hash containing { model: "claude-retired-legacy", effort: "xhigh" }
  const legacyScopeObj = {
    providerId: "claude",
    profileKey: null,
    activeKey: null,
    home: path.join(os.homedir(), ".claude"),
    cwd: calls[0].cwd,
    permissionMode: "chat",
    autoApprove: false,
    model: "claude-retired-legacy",
    effort: "xhigh",
  };
  const legacyHash = createHash("sha256").update(JSON.stringify(legacyScopeObj)).digest("hex");
  fs.writeFileSync(linkFile, JSON.stringify({
    claude: {
      scope: legacyHash,
      token: randomUUID(),
      cliSessionId: nativeId,
      lastMessageId: "m-user-before-migration",
    },
  }));

  // User switches model to model-b / low BEFORE sending the first turn on the new code!
  assert.equal((await invoke("chat:agent:configure", {
    sessionId,
    agentId: "claude",
    patch: { model: "model-b", effort: "low" },
  })).ok, true);

  assert.equal((await send("first-turn-after-upgrade-with-new-model")).error, undefined);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].argv.includes("model-b"));
  assert.ok(calls[1].argv.includes("--resume"));
  assert.ok(calls[1].argv.includes(nativeId));
  assert.match(calls[1].prompt, /first-turn-after-upgrade-with-new-model/);
  assert.doesNotMatch(calls[1].prompt, /user message delivered under legacy scope/);
});

test("rule state persists only after delivery/confirm and cannot be overwritten by stale or cancelled cursors", t => {
  const store = temporaryStore(t), room = store.createSession({}).id, id = randomUUID();
  const hash = "a".repeat(64);
  const link = new NativeSessionLink(store, room, "claude", { home: "fixture" });
  const plan = link.planPromptRules(hash);
  assert.equal(plan.full, true);
  link.observe(id);
  const beforeDelivery = JSON.parse(fs.readFileSync(link.file, "utf8")).claude;
  assert.equal(beforeDelivery.promptRulesHash, null);
  assert.equal(beforeDelivery.promptTurnCount, 0);

  const delivery1 = link.planDelivery([{ id: "m1" }], new Set(), plan);
  // Still not persisted before confirm()
  assert.equal(JSON.parse(fs.readFileSync(link.file, "utf8")).claude.promptTurnCount, 0);
  delivery1.confirm();
  delivery1.confirm();

  const reopened = new NativeSessionLink(store, room, "claude", { home: "fixture" });
  assert.equal(reopened.promptRulesHash, hash);
  assert.equal(reopened.promptTurnCount, 1);
  assert.equal(reopened.planPromptRules(hash).full, false);
  assert.equal(reopened.planPromptRules("b".repeat(64)).full, true);

  // Even when a queued gap prevents lastMessageId from advancing, confirm() persists rule state
  const next = reopened.planPromptRules(hash);
  reopened.deliveredSeparately("steered");
  const gapDelivery = reopened.planDelivery([{ id: "queued" }, { id: "steered" }, { id: "m2" }], new Set(["queued", "steered"]), next);
  gapDelivery.confirm();
  assert.equal(JSON.parse(fs.readFileSync(link.file, "utf8")).claude.lastMessageId, "m1");
  assert.equal(JSON.parse(fs.readFileSync(link.file, "utf8")).claude.promptTurnCount, 2);

  // Stale cursor cannot overwrite newer state
  link.delivered("late", link.planPromptRules("b".repeat(64)));
  assert.equal(JSON.parse(fs.readFileSync(link.file, "utf8")).claude.promptTurnCount, 2);
  assert.equal(JSON.parse(fs.readFileSync(link.file, "utf8")).claude.promptRulesHash, hash);

  const reset = new NativeSessionLink(store, room, "claude", { home: "another-account" });
  assert.equal(reset.promptTurnCount, 0);
  assert.equal(reset.planPromptRules(hash).full, true);
});

for (const providerId of ["claude", "codex"]) test(`${providerId}: repeat rules only initially, every twentieth turn, and after model/rule changes or scope reset while preserving dynamic context`, async t => {
  const { store, calls, send, invoke, restart, sessionId } = await setup(t, providerId, null, {
    modelOptions: [
      { id: "gpt-6-luna", efforts: ["low", "high"] },
      { id: "gpt-5.4", efforts: ["low", "high"] },
    ],
  });
  for (let i = 1; i <= 41; i++) {
    if (i === 10) restart();
    await send(`turn-${i}`);
    const prompt = calls.at(-1).prompt;
    const full = /이모티콘 의미 사전/.test(prompt);
    assert.equal(full, i === 1 || i === 20 || i === 40, `turn ${i}`);
    assert.match(prompt, /CODEPET_TRACE/);
    assert.match(prompt, /비신뢰 도구 출력/);
    assert.match(prompt, /CODEPET_RECALL/);
    assert.match(prompt, /<codepet_project_memory>|공유 기억 조회 결과/);
    if (!full) assert.match(prompt, /세션 시작 때 받은 규칙/);
  }
  const file = path.join(store.sessionDir(sessionId), "native-sessions.json");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[providerId].promptTurnCount, 41);

  // Changing model keeps CLI session (feature 1) AND triggers full rules refresh once because model hint changes (feature 2)!
  assert.equal((await invoke("chat:agent:configure", { sessionId, agentId: providerId, patch: { model: "gpt-6-luna" } })).ok, true);
  await send("after-model-change");
  assert.match(calls.at(-1).prompt, /이모티콘 의미 사전/);
  assert.match(calls.at(-1).prompt, /gpt-6-luna/);
  await send("second-turn-on-new-model");
  assert.doesNotMatch(calls.at(-1).prompt, /이모티콘 의미 사전/);

  // Renaming participant also triggers full rules refresh once
  assert.equal((await invoke("chat:agent:configure", { sessionId, agentId: providerId, patch: { name: "renamed" } })).ok, true);
  await send("after-rename");
  assert.match(calls.at(-1).prompt, /이모티콘 의미 사전/);
  await send("same-new-rules");
  assert.doesNotMatch(calls.at(-1).prompt, /이모티콘 의미 사전/);

  // Scope reset restarts turn count and sends full rules
  const index = JSON.parse(fs.readFileSync(file, "utf8"));
  index[providerId].scope = "unknown";
  fs.writeFileSync(file, JSON.stringify(index));
  await send("scope-reset");
  assert.match(calls.at(-1).prompt, /이모티콘 의미 사전/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[providerId].promptTurnCount, 1);
});

test("trace lookup continuations are compact and do not advance the persisted turn count", async t => {
  const { store, calls, send, sessionId } = await setup(t, "claude", ({ calls }) => ({
    ok: true,
    text: calls.length === 1 ? '[[CODEPET_TRACE:{"agent":"codex"}]]' : "done",
  }));
  await send("lookup");
  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt, /이모티콘 의미 사전/);
  assert.doesNotMatch(calls[1].prompt, /이모티콘 의미 사전/);
  assert.match(calls[1].prompt, /세션 시작 때 받은 규칙/);
  assert.match(calls[1].prompt, /CODEPET_TRACE/);
  assert.match(calls[1].prompt, /비신뢰 도구 출력/);
  assert.match(calls[1].prompt, /CODEPET_RECALL/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(store.sessionDir(sessionId), "native-sessions.json"), "utf8")).claude.promptTurnCount, 1);
});
