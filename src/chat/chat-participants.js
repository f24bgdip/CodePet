const { t: uiText } = require("../ui-i18n");
const { CodexChatAccounts } = require("./codex-chat-accounts");
const { SavedChatAccounts } = require("./saved-chat-accounts");
const { AgyChatAccounts } = require("./agy-chat-accounts");
const { localModelRecord } = require("./local-models");
const { remainingQuotaPercent } = require("../usage-monitor");

function createChatParticipants({
  services, options, activeQuotaAccounts, savedQuota, rooms, ensureCapabilityService, providerRecords,
  generalSettings,
}) {
  const accountServices = new Map();
  const accountProviders = ["codex", "claude", "agy"];
  const participantOrder = new Map([["agy", 0], ["codex", 1], ["codex-2", 2], ["copilot", 3], ["agy-1", 4]]);
  const sortParticipantRecords = (records) => records.sort((left, right) => {
    const leftRank = participantOrder.get(left.id);
    const rightRank = participantOrder.get(right.id);
    if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
    if (leftRank !== undefined) return -1;
    if (rightRank !== undefined) return 1;
    return 0;
  });

  function quotaAccount(sessionId, agent) {
    const provider = agent.providerId || agent.id;
    const profile = services.store.readMeta(sessionId)?.agents?.[agent.id]?.profileKey;
    return { provider, profile, key: `${provider}:${profile || activeQuotaAccounts.get(provider) || "live"}` };
  }

  function refreshSavedQuotas(sessionId, agents) {
    if (!options.loadAccountQuota) return [];
    const now = Date.now();
    const pending = [];
    let slots = 2 - [...savedQuota.values()].filter((entry) => entry.pending).length;
    for (const agent of agents) {
      const { provider, profile, key } = quotaAccount(sessionId, agent);
      if (!agent.available || !profile || !["codex", "claude"].includes(provider) || profile === activeQuotaAccounts.get(provider)) continue;
      const previous = savedQuota.get(key);
      if (previous?.pending) {
        pending.push(previous.pending);
        continue;
      }
      if (slots <= 0 || (previous && now - previous.started < 60_000)) continue;
      slots--;
      const entry = { started: now, remaining: previous?.remaining ?? null, updated: previous?.updated || 0 };
      savedQuota.set(key, entry);
      entry.pending = Promise.resolve().then(() => options.loadAccountQuota(provider, profile)).then((gauges) => {
        entry.remaining = remainingQuotaPercent(gauges || [], { includeOptional: true });
        entry.updated = Date.now();
      }).catch(() => { entry.remaining = null; }).finally(() => {
        entry.pending = null;
        for (const room of rooms.values()) room.quotaChanged();
      });
      pending.push(entry.pending);
    }
    for (const [key, entry] of savedQuota) {
      if (!entry.pending && now - entry.started > 5 * 60_000) savedQuota.delete(key);
    }
    return pending;
  }

  async function prepareSavedQuotas(sessionId, agents) {
    const pending = refreshSavedQuotas(sessionId, agents);
    if (pending.length === 0) return;
    let timer;
    try {
      await Promise.race([Promise.all(pending), new Promise((resolve) => { timer = setTimeout(resolve, 1500); })]);
    } finally { clearTimeout(timer); }
  }
  function accountService(providerId = "codex") {
    if (!accountProviders.includes(providerId)) return null;
    if (accountServices.has(providerId)) return accountServices.get(providerId);
    const injected = options[`${providerId}Accounts`];
    const switcher = providerId === "codex" ? options.getCodexAccountSwitcher?.() : options.getAccountSwitcher?.(providerId);
    const service = injected || (switcher && (providerId === "codex"
      ? new CodexChatAccounts({ switcher })
      : providerId === "agy"
        ? new AgyChatAccounts({ switcher })
        : new SavedChatAccounts({ providerId, switcher })));
    if (service) accountServices.set(providerId, service);
    return service;
  }

  function participantRecord(meta, id) {
    const config = meta?.agents?.[id];
    const providerId = config?.providerId || id;
    const base = ensureCapabilityService().getRecord(providerId);
    if (base && !config?.profileKey) return config?.providerId
      ? { ...base, id, providerId, aliases: [id] }
      : base;
    if (!config?.profileKey) return null;
    if (config.providerId === "local") {
      const profile = options.getLocalModels?.().find((entry) => entry.key === config.profileKey);
      return { ...localModelRecord(profile), id, providerId: "local", aliases: [id], accountLabel: profile?.model || "",
        profileCharacter: profile?.character };
    }
    const service = accountService(config.providerId);
    const provider = ensureCapabilityService().getRecord(providerId);
    if (!service || !provider) return null;
    const profiles = service.list();
    const profileIndex = profiles.findIndex((entry) => entry.key === config.profileKey);
    const profile = profileIndex >= 0 ? profiles[profileIndex] : null;
    const saved = service.record(config.profileKey, provider);
    const isScribeProfile = config.providerId === "agy" && profileIndex === 0;
    return {
      ...saved, id, providerId: config.providerId,
      // The default CLI login and this profile have separate credentials.
      authStatus: saved.catalogStatus === "ready" ? "authenticated" : "unknown", authReason: "",
      name: isScribeProfile ? "Scribe" : `${provider.name} ${id.slice(config.providerId.length + 1)}`,
      ...(isScribeProfile ? { accountRole: "scribe" } : {}),
      aliases: [id], accountLabel: profile?.label || uiText("계정 없음"),
    };
  }

  function teamMembers(configured = options.getTeamDefaults?.()?.members) {
    return Array.isArray(configured) ? configured.filter((item) => item && typeof item.id === "string" &&
      item.id && typeof item.providerId === "string") : [];
  }

  function teamMemberConfigs(members = teamMembers()) {
    const agents = {};
    for (const member of members) {
      if (member.enabled === false || Object.hasOwn(agents, member.id)) continue;
      const profileKey = typeof member.profileKey === "string" ? member.profileKey : "";
      if (!participantRecord({ agents: { [member.id]: member } }, member.id)) continue;
      agents[member.id] = {
        providerId: member.providerId, ...(profileKey ? { profileKey } : {}), enabled: true,
        ...(member.name ? { name: member.name } : {}), ...(member.mention ? { mention: member.mention.replace(/^@/, "") } : {}),
        ...(member.character ? { character: member.character } : {}),
        model: member.model || "default", effort: member.effort || "default",
        ...(typeof member.fastMode === "boolean" ? { fastMode: member.fastMode } : {}),
      };
    }
    return agents;
  }

  function mainEligibleRecord(record, defaults, id) {
    // AGY and Copilot have no reliable login status command; their discovery result is authoritative.
    return !!record && (record.providerId || record.id) !== "local" && record.status === "cli" && record.catalogStatus === "ready" && !defaults?.[id]?.hidden &&
      (record.authStatus === "authenticated" || !record.authStatus ||
        ((record.providerId || record.id) === "agy" && record.authStatus === "unknown") ||
        ((record.providerId || record.id) === "copilot" && record.authStatus === "unknown"));
  }

  async function discoverParticipants(meta, force = false) {
    await Promise.all(accountProviders.map(async (providerId) => {
      const service = accountService(providerId);
      if (!service) return;
      const keys = new Set(Object.values(meta?.agents || {})
        .filter((config) => config?.providerId === providerId && config.profileKey).map((config) => config.profileKey));
      await Promise.all([...keys].map((key) => service.discover(key, ensureCapabilityService().getRecord(providerId), { force })));
    }));
  }

  function canSelectMainAgent(id, defaults = options.getDefaultIdentities?.(), members = teamMembers()) {
    const member = members.find((entry) => entry.id === id);
    if (member) {
      if (member.enabled === false) return false;
      const record = participantRecord({ agents: { [id]: member } }, id);
      return mainEligibleRecord(record, defaults, id);
    }
    const record = ensureCapabilityService().getRecord(id);
    return !!record && record.id === id && !record.providerId && mainEligibleRecord(record, defaults, id);
  }

  async function mainAgentChoices(defaults = {}, members = teamMembers()) {
    const service = ensureCapabilityService();
    // Settings may open before the first background discovery finishes.
    if (!providerRecords().length) await service.discover().catch(() => {});
    if (options.getTeamDefaults?.()) {
      await Promise.all(members.filter((member) => member.profileKey && accountService(member.providerId))
        .map((member) => accountService(member.providerId).discover(member.profileKey, service.getRecord(member.providerId)).catch(() => null)));
      return members.map(({ id, name, providerId, profileKey }) => ({
        id, name: name || participantRecord({ agents: { [id]: { providerId, profileKey } } }, id)?.name || id,
        available: canSelectMainAgent(id, defaults, members),
      }));
    }
    return service.defs.map(({ id, name }) => ({ id, name, available: canSelectMainAgent(id, defaults) }));
  }

  function defaultClis(records, agents, members = teamMembers()) {
    const defaults = options.getDefaultIdentities?.() || {};
    const candidates = records.filter(({ id }) => canSelectMainAgent(id, defaults, members) && agents?.[id]?.enabled !== false);
    const team = options.getTeamDefaults?.();
    const preferred = team
      ? (Array.isArray(team.mainMemberIds) ? team.mainMemberIds : team.mainMemberId ? [team.mainMemberId] : [])
      : (options.getMainAgents?.() || (options.getMainAgent?.() ? [options.getMainAgent()] : []));
    const selected = preferred.filter((id) => candidates.some((candidate) => candidate.id === id));
    return selected.length ? selected : candidates.slice(0, 1).map(({ id }) => id);
  }

  function createThread(input = {}, { local = false } = {}) {
    const teamConfigured = Boolean(options.getTeamDefaults?.());
    const registered = teamMembers();
    const agents = teamConfigured ? teamMemberConfigs(registered)
      : Object.fromEntries(providerRecords().filter(({ id }) => canSelectMainAgent(id)).map(({ id }) => [id, {}]));
    const defaultParticipants = teamConfigured
      ? Object.keys(agents).map((id) => participantRecord({ agents }, id)).filter(Boolean)
      : providerRecords().filter(({ id }) => canSelectMainAgent(id));
    const mainAgentIds = defaultClis(defaultParticipants, agents, registered);
    const pendingToolAutoApprove = local && generalSettings().defaultToolAutoApprove;
    if (!teamConfigured) for (const record of defaultParticipants) agents[record.id] ??= {};
    const configured = teamConfigured ? [] : options.getDefaultAccountParticipants?.() || [];
    const seenProfiles = new Set();
    const nextIndex = {};
    for (const item of configured) {
      if (!item || item.enabled === false || !accountProviders.includes(item.providerId) || typeof item.profileKey !== "string") continue;
      const service = accountService(item.providerId);
      const profiles = service?.list() || [];
      const profileIndex = profiles.findIndex((entry) => entry.key === item.profileKey);
      const profile = profileIndex >= 0 ? profiles[profileIndex] : null;
      if (!profile) continue;
      const isScribeProfile = item.providerId === "agy" && profileIndex === 0;
      const name = isScribeProfile && (!item.name || ["Antigravity 1", "Chappie"].includes(item.name)) ? "Scribe" : item.name;
      const mention = isScribeProfile && (!item.mention || item.mention.replace(/^@/, "") === "agy-1")
        ? "scribe" : item.mention?.replace(/^@/, "");
      const profileKey = `${item.providerId}:${item.profileKey}`;
      if (seenProfiles.has(profileKey) || Object.values(agents).some((agent) => agent.providerId === item.providerId && agent.profileKey === item.profileKey)) continue;
      seenProfiles.add(profileKey);
      let index = Math.max(item.providerId === "codex" ? 2 : 1, (nextIndex[item.providerId] || 0) + 1);
      let id = `${item.providerId}-${index}`;
      while (Object.hasOwn(agents, id)) id = `${item.providerId}-${++index}`;
      nextIndex[item.providerId] = index;
      agents[id] = { providerId: item.providerId, profileKey: item.profileKey, enabled: true,
        ...(name ? { name } : {}), ...(mention ? { mention } : {}),
        ...(item.character ? { character: item.character } : {}),
        ...(item.model && item.model !== "default" ? { model: item.model } : {}),
        ...(item.effort && item.effort !== "default" ? { effort: item.effort } : {}),
        ...(typeof item.fastMode === "boolean" ? { fastMode: item.fastMode } : {}) };
    }
    const orderedAgents = teamConfigured ? agents : Object.fromEntries(Object.entries(agents).sort(([left], [right]) => {
      const leftRank = participantOrder.get(left);
      const rightRank = participantOrder.get(right);
      if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
      if (leftRank !== undefined) return -1;
      if (rightRank !== undefined) return 1;
      return 0;
    }));
    return services.store.createSession({ ...input, pendingToolAutoApprove, mainAgentIds, agents: orderedAgents });
  }

  function initialCliSettings(meta, context) {
    return !context && meta.defaultToolAutoApprove === true && meta.permissionMode === "workspace-write"
      ? { autoApprove: true } : {};
  }

  // Once initialized, the keys of agents are the roster. A missing mainAgentIds
  // denotes a pre-roster thread; legacy mainAgentId values are migrated below.
  function roomMeta(sessionId) {
    const meta = services.store.readMeta(sessionId);
    if (!meta || meta.competitionEntry ||
        (Array.isArray(meta.mainAgentIds) && (meta.mainAgentIds.length > 0 || Object.keys(meta.agents || {}).length > 0))) return meta;
    const records = providerRecords();
    if (!records.length && ensureCapabilityService().defs.length) return meta;
    const agents = { ...meta.agents };
    const legacy = !Object.hasOwn(meta, "mainAgentId") && !Object.hasOwn(meta, "mainAgentIds");
    if (legacy) {
      const defaults = options.getDefaultIdentities?.();
      for (const record of records) {
        if (record.status === "cli" && record.authStatus !== "unauthenticated" && !defaults?.[record.id]?.hidden) {
          agents[record.id] ??= {};
        }
      }
    } else if (!Object.keys(agents).length && teamMembers().length) {
      Object.assign(agents, teamMemberConfigs());
    } else if (!Object.keys(agents).length && !options.getTeamDefaults?.()) {
      // A fresh thread may be created before background CLI discovery finishes.
      for (const record of records) {
        if (canSelectMainAgent(record.id)) agents[record.id] = {};
      }
    }
    const ids = Object.keys(agents);
    const teamConfigured = Boolean(options.getTeamDefaults?.());
    const memberRows = teamMembers();
    const mainRecords = memberRows.length
      ? Object.keys(agents).map((id) => participantRecord({ agents }, id)).filter(Boolean)
      : records.filter(({ id }) => !ids.length || ids.includes(id));
    const mainAgentIds = Array.isArray(meta.mainAgentIds)
      ? (meta.mainAgentIds.length ? meta.mainAgentIds : defaultClis(mainRecords, agents, memberRows))
      : meta.mainAgentId ? [meta.mainAgentId] : defaultClis(mainRecords, agents, memberRows);
    if (!legacy && !mainAgentIds.length) return meta;
    for (const id of mainAgentIds) agents[id] ??= initialCliSettings(meta);
    return services.store.initializeParticipants(meta, agents, mainAgentIds);
  }

  function participantProviders(meta) {
    const records = providerRecords().filter(({ id }) => !meta || Object.hasOwn(meta.agents || {}, id)
      || (!Object.hasOwn(meta, "mainAgentId") && !meta.competitionEntry));
    for (const id of Object.keys(meta?.agents || {})) {
      if (!records.some((record) => record.id === id)) {
        const record = participantRecord(meta, id);
        if (record) records.push(record);
      }
    }
    return sortParticipantRecords(records);
  }

  return {
    accountProviders, quotaAccount, refreshSavedQuotas, prepareSavedQuotas, accountService,
    participantRecord, discoverParticipants, canSelectMainAgent, mainAgentChoices, createThread,
    initialCliSettings, roomMeta, participantProviders,
  };
}

module.exports = { createChatParticipants };
