const { t: uiText } = require("../ui-i18n");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { atomicWrite } = require("../provider-profile-store");
const { CATALOG_ERROR, normalizeCatalog } = require("../providers/provider-model-catalog");
const { probeAgyProfileModelCatalog } = require("../providers/provider-capabilities");
const { providerCliEnv } = require("../providers/cli-env");

const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");

class AgyChatAccounts {
  constructor({ switcher, probe = probeAgyProfileModelCatalog, env = process.env, platform = process.platform, now = Date.now } = {}) {
    this.switcher = switcher;
    this.probe = probe;
    this.env = env;
    this.platform = platform;
    this.now = now;
    this.cache = new Map();
    this.pending = new Map();
  }

  list() {
    return this.switcher.listProfiles().map(({ key, label, email, plan, active }, index) => ({
      key, label: index === 0 ? "Scribe" : label || email || key, email, plan, active,
    }));
  }

  profile(key) {
    return this.switcher.store.get(key);
  }

  prepare(key) {
    const profile = this.profile(key);
    if (!profile?.secret?.token?.refresh_token) throw new Error(uiText("저장된 AGY 계정을 찾지 못했습니다."));
    const root = path.join(this.switcher.store.root, "chat", key);
    const geminiDir = path.join(root, "gemini");
    const appDataDir = "antigravity-acp";
    const tokenFile = path.join(geminiDir, appDataDir, "antigravity-oauth-token");
    // AGY's ACP stores CLI auth at <gemini-dir>/<app-data-dir>/antigravity-oauth-token.
    // Keep each saved account in its own profile directory; never switch the shared OS keyring.
    atomicWrite(tokenFile, profile.secret);
    const sourceHash = hash(profile.secret);
    return {
      env: providerCliEnv("agy", this.env, this.platform),
      argv: ["--gemini-dir", geminiDir, "--app-data-dir", appDataDir],
      home: geminiDir,
      finish: () => {
        try {
          const next = JSON.parse(fs.readFileSync(tokenFile, "utf8"));
          if (hash(next) !== sourceHash) this.switcher.store.updateSecret(key, next, profile.secret);
        } catch {
          // A failed or cancelled ACP run should not overwrite the saved profile.
        }
      },
    };
  }

  async discover(key, base, { force = false } = {}) {
    const profile = this.profile(key);
    const fingerprint = hash(profile?.secret);
    const cached = this.cache.get(key);
    if (!force && cached && cached.fingerprint === fingerprint && cached.commandPath === base?.commandPath && this.now() - cached.at < 60_000) {
      return cached.record;
    }
    if (this.pending.has(key)) return this.pending.get(key);
    const pending = (async () => {
      let modelOptions = [];
      let reason = "";
      try {
        if (!profile || !base?.commandPath || base.status !== "cli") throw new Error(uiText("AGY CLI를 먼저 설치해 주세요."));
        const account = this.prepare(key);
        try {
          modelOptions = normalizeCatalog(await this.probe(base.commandPath, base.needsShell, 15_000, {
            env: account.env, geminiDir: path.join(this.switcher.store.root, "chat", key, "gemini"),
            appDataDir: "antigravity-acp",
          }));
        } finally { account.finish(); }
        if (!modelOptions.length) reason = CATALOG_ERROR;
      } catch (error) { reason = error.message || CATALOG_ERROR; }
      const record = { ...base, providerId: "agy", reason, modelOptions, models: modelOptions.map(({ id }) => id),
        efforts: [], catalogStatus: modelOptions.length ? "ready" : "unavailable", catalogReason: reason };
      this.cache.set(key, { at: this.now(), fingerprint: hash(this.profile(key)?.secret), commandPath: base?.commandPath, record });
      return record;
    })();
    this.pending.set(key, pending);
    try { return await pending; } finally { this.pending.delete(key); }
  }

  record(key, base) {
    if (this.profile(key)) return this.cache.get(key)?.record || { ...base, providerId: "agy", models: [], modelOptions: [],
      catalogStatus: "unavailable", reason: uiText("이 계정의 모델 목록을 다시 확인해 주세요.") };
    return { ...base, providerId: "agy", models: [], modelOptions: [], catalogStatus: "unavailable",
      reason: uiText("저장된 AGY 계정을 찾지 못했습니다.") };
  }
}

module.exports = { AgyChatAccounts };
