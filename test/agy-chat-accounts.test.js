const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AgyChatAccounts } = require("../src/chat/agy-chat-accounts");

function fixture(t, probe) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-agy-chat-account-"));
  const key = "0123456789abcdef";
  let profile = { key, label: "writer@example.test", secret: { token: { refresh_token: "test-refresh", access_token: "test-access" } } };
  const switcher = {
    store: {
      root,
      get: (requestedKey) => requestedKey === key ? profile : null,
      updateSecret: (requestedKey, secret, expected) => {
        if (requestedKey !== key || JSON.stringify(profile.secret) !== JSON.stringify(expected)) return false;
        profile = { ...profile, secret };
        return true;
      },
    },
    listProfiles: () => [{ key, label: profile.label, active: false }],
  };
  const accounts = new AgyChatAccounts({ switcher, probe: probe || (async () => [{ id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" }]) });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { accounts, key, root, getProfile: () => profile };
}

test("AGY saved accounts use isolated ACP directories and expose profile-specific Claude models", async (t) => {
  const { accounts, key } = fixture(t, async (_command, _shell, _timeout, options) => {
    assert.equal(options.appDataDir, "antigravity-acp");
    assert.equal(fs.existsSync(path.join(options.geminiDir, options.appDataDir, "antigravity-oauth-token")), true);
    return [{ id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" }];
  });
  const record = await accounts.discover(key, { id: "agy", name: "Antigravity", status: "cli", commandPath: "agy", needsShell: false });
  assert.equal(record.providerId, "agy");
  assert.equal(record.catalogStatus, "ready");
  assert.deepEqual(record.models, ["claude-sonnet-5-5-high"]);
  assert.equal(accounts.list()[0].label, "Scribe");
});

test("AGY account preparation passes profile-specific directories and persists token rotation", (t) => {
  const { accounts, key, getProfile } = fixture(t);
  const account = accounts.prepare(key);
  assert.deepEqual(account.argv, ["--gemini-dir", account.home, "--app-data-dir", "antigravity-acp"]);
  const tokenPath = path.join(account.home, "antigravity-acp", "antigravity-oauth-token");
  assert.equal(JSON.parse(fs.readFileSync(tokenPath, "utf8")).token.refresh_token, "test-refresh");
  const next = { token: { refresh_token: "rotated-refresh", access_token: "rotated-access" } };
  fs.writeFileSync(tokenPath, JSON.stringify(next));
  account.finish();
  assert.deepEqual(getProfile().secret, next);
});
