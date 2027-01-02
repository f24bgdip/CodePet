const uiI18n = require("../ui-i18n");
const { normalizeFontFamily, normalizeFontSize, normalizeThemeSettings, normalizeGeneralSettings } = require("../appearance-settings");
const { PROVIDER_DEFS } = require("../providers/provider-capabilities");
const { updateChatPetKeys } = require("../chat/chat-pets");
const { updateDefaultIdentities } = require("../chat/chat-agent-identity");
const { assertPresetMentions, PRESET_PROVIDERS, isPresetId } = require("../chat/chat-agent-presets");
const { isCharacter } = require("../chat-artwork");
const { embeddingSettings } = require("../chat/chat-memory-embeddings");
const { resolveWorkspaceDirectory } = require("../workspace-directory");

function registerPreferencesIpc({
  desktop, app, ipcMain, dialog, BrowserWindow, setLocale, resolvePreferredLocales, uiText, getInstalledFonts,
  ACTIVITY_BUBBLE_MODES, readSettings, writeSettings, setActivityBubbleMode, listAvailablePets, applyPet,
  chatFeature, isAutoLaunchEnabled, setAutoLaunchEnabled, autoLaunchError, refreshTrayMenu,
  hidePetWindowToTray, showPetWindowFromTray, checkForAutomaticUpdate, applyUiLocaleChange,
  sendAppearanceToWindows, normalizeAutoDelegate, getSettingsData,
}) {
  ipcMain.handle("settings:choose-default-workspace", async (event) => {
    const defaultPath = resolveWorkspaceDirectory(readSettings().defaultWorkspacePath);
    const options = { title: uiText("기본 워크스페이스 선택"), properties: ["openDirectory"] };
    if (defaultPath) options.defaultPath = defaultPath;
    const owner = BrowserWindow.fromWebContents(event.sender);
    const result = owner && !owner.isDestroyed()
      ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0] || null;
  });

  ipcMain.handle("settings:save", async (_event, input) => {
    const next = input && typeof input === "object" ? input : {};
    const patch = {};

    let previousSettings;
    try { previousSettings = readSettings(true); }
    catch { return { ok: false, error: uiText("설정 파일을 저장하지 못했습니다.") }; }
    if (Object.hasOwn(next, "defaultWorkspacePath")) {
      const workspace = resolveWorkspaceDirectory(next.defaultWorkspacePath);
      if (next.defaultWorkspacePath !== null && !workspace) {
        return { ok: false, error: uiText("선택한 폴더를 확인할 수 없습니다.") };
      }
      patch.defaultWorkspacePath = workspace;
    }
    if (Object.hasOwn(next, "memoryEmbeddings")) {
      patch.memoryEmbeddings = embeddingSettings(next.memoryEmbeddings);
      if (patch.memoryEmbeddings.mode !== next.memoryEmbeddings?.mode) {
        return { ok: false, error: uiText("서버 주소와 모델을 확인해 주세요. 외부 서버에는 HTTPS와 전송 허용이 필요해요.") };
      }
    }
    for (const key of ["taskbarHideUnavailable", "taskbarHideIcon"]) {
      if (typeof next[key] === "boolean") patch[key] = next[key];
    }
    if (isCharacter(next.localCharacter)) patch.localCharacter = next.localCharacter;
    if (typeof next.hideDesktopPet === "boolean") {
      patch.hideDesktopPet = next.hideDesktopPet;
      if (!next.hideDesktopPet && (typeof next.workMode === "boolean" ? next.workMode : previousSettings.workMode)) {
        patch.workModeRestorePet = true;
      }
    }
    if (typeof next.workMode === "boolean") {
      patch.workMode = next.workMode;
      if (next.workMode && !previousSettings.workMode) {
        const nextHidePet = Object.hasOwn(patch, "hideDesktopPet") ? patch.hideDesktopPet : Boolean(previousSettings.hideDesktopPet);
        patch.workModeRestorePet = !desktop.petHiddenToTray && !nextHidePet;
      }
    }

    if (Object.hasOwn(next, "fontFamily")) {
      const requested = typeof next.fontFamily === "string" ? next.fontFamily.trim() || null : null;
      if (requested !== (previousSettings.fontFamily || null)) {
        patch.fontFamily = requested ? normalizeFontFamily(requested, await getInstalledFonts()) : null;
      }
    }
    if (Object.hasOwn(next, "fontSize")) {
      patch.fontSize = normalizeFontSize(next.fontSize);
    }
    const themeKeys = [
      "colorMode",
      "themePreset",
      "accentPreset",
      "accentColor",
      "uiFontSize",
      "codeFontSize",
      "reducedMotion",
    ];
    if (typeof normalizeThemeSettings === "function" && themeKeys.some((key) => Object.hasOwn(next, key))) {
      const normalizedTheme = normalizeThemeSettings({ ...previousSettings, ...next });
      for (const key of themeKeys) {
        if (Object.hasOwn(next, key)) patch[key] = normalizedTheme[key];
      }
    }
    const generalKeys = [
      "uiLanguage",
      "closeToTray",
      "autoUpdate",
      "notifyOnComplete",
      "sendKey",
      "busyMessageMode",
      "defaultPermissionMode",
      "defaultToolApproval",
      "defaultWorkspaceMode",
    ];
    if (typeof normalizeGeneralSettings === "function" && generalKeys.some((key) => Object.hasOwn(next, key))) {
      const normalizedGeneral = normalizeGeneralSettings({
        ...previousSettings,
        ...next,
        // 설정 화면은 바뀐 CLI만 보내므로 나머지 CLI의 저장값을 유지합니다.
        busyMessageMode: { ...previousSettings.busyMessageMode, ...next.busyMessageMode },
      });
      for (const key of generalKeys) {
        if (Object.hasOwn(next, key)) patch[key] = normalizedGeneral[key];
      }
    }
    if (Object.hasOwn(patch, "defaultToolApproval")) {
      // An older client may only read the boolean. Never express full access as automatic approval.
      patch.defaultToolAutoApprove = patch.defaultToolApproval === "auto";
    }
    if (Object.hasOwn(next, "bubbleBgColor")) {
      patch.bubbleBgColor = typeof next.bubbleBgColor === "string" ? next.bubbleBgColor.trim() : "";
    }
    if (Object.hasOwn(next, "bubbleTextColor")) {
      patch.bubbleTextColor = typeof next.bubbleTextColor === "string" ? next.bubbleTextColor.trim() : "";
    }
    if (next.chatPetKeys && typeof next.chatPetKeys === "object" && !Array.isArray(next.chatPetKeys)) {
      patch.chatPetKeys = updateChatPetKeys(previousSettings.chatPetKeys, next.chatPetKeys, listAvailablePets());
    }
    if (next.chatAgentDefaults && typeof next.chatAgentDefaults === "object" && !Array.isArray(next.chatAgentDefaults)) {
      try {
        patch.chatAgentDefaults = updateDefaultIdentities(
          previousSettings.chatAgentDefaults, next.chatAgentDefaults, PROVIDER_DEFS
        );
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }
    if (Object.hasOwn(next, "chatAgentPresets")) {
      try {
        patch.chatAgentPresets = chatFeature.validateAgentPresets(previousSettings.chatAgentPresets, next.chatAgentPresets,
          patch.chatAgentDefaults || previousSettings.chatAgentDefaults);
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }
    if (patch.chatAgentDefaults) {
      try {
        assertPresetMentions(patch.chatAgentPresets || previousSettings.chatAgentPresets,
          PROVIDER_DEFS, patch.chatAgentDefaults);
      } catch (error) { return { ok: false, error: error.message }; }
    }
    const defaultIdentities = patch.chatAgentDefaults || previousSettings.chatAgentDefaults;
    const defaultPresets = patch.chatAgentPresets || previousSettings.chatAgentPresets || {};
    const knownChoice = id => PROVIDER_DEFS.some(def => def.id === id)
      || (isPresetId(id) && Object.hasOwn(defaultPresets, id));
    const availableChoice = id => isPresetId(id)
      ? chatFeature.canSelectDefaultAgent(id, defaultIdentities, defaultPresets)
      : chatFeature.canSelectMainAgent(id, defaultIdentities);
    if (Object.hasOwn(next, "chatMainAgents") || Object.hasOwn(next, "chatMainAgent")) {
      if (Object.hasOwn(next, "chatMainAgents") && !Array.isArray(next.chatMainAgents)) {
        return { ok: false, error: uiText("메인 참가자 설정을 확인해 주세요.") };
      }
      if (!Object.hasOwn(next, "chatMainAgents") && typeof next.chatMainAgent !== "string") {
        return { ok: false, error: uiText("메인 참가자 설정을 확인해 주세요.") };
      }
      const requested = Array.isArray(next.chatMainAgents) ? next.chatMainAgents
        : typeof next.chatMainAgent === "string" && next.chatMainAgent ? [next.chatMainAgent] : [];
      const ids = [...new Set(requested.filter((id) => typeof id === "string" && id))];
      if (ids.some((id) => !knownChoice(id) || !availableChoice(id))) {
        return { ok: false, error: uiText("로그인이 필요합니다.") };
      }
      patch.chatMainAgents = ids;
      patch.chatMainAgent = ids[0] || "";
    }
    if (Object.hasOwn(next, "chatTeamDefaults")) {
      const team = next.chatTeamDefaults;
      if (!team || typeof team !== "object" || Array.isArray(team) || !Array.isArray(team.members)) {
        return { ok: false, error: uiText("팀 참가자 설정을 확인해 주세요.") };
      }
      const members = [];
      const ids = new Set();
      for (const item of team.members) {
        if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.id !== "string" ||
            !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(item.id) || ids.has(item.id) ||
            !PROVIDER_DEFS.some((provider) => provider.id === item.providerId) ||
            (item.profileKey !== undefined && typeof item.profileKey !== "string")) continue;
        ids.add(item.id);
        const cleanText = (value, max) => typeof value === "string"
          ? value.replace(/[\r\n\t]/g, " ").trim().slice(0, max) : "";
        members.push({
          id: item.id,
          providerId: item.providerId,
          profileKey: typeof item.profileKey === "string" ? item.profileKey.trim().slice(0, 200) : "",
          name: cleanText(item.name, 40),
          mention: cleanText(item.mention, 40).replace(/^@/, ""),
          character: isCharacter(item.character) ? item.character : "",
          model: cleanText(item.model, 100) || "default",
          effort: cleanText(item.effort, 40) || "default",
          fastMode: item.fastMode === true,
          enabled: item.enabled !== false,
          ...(item.includeInGroup === false ? { includeInGroup: false } : {}),
          ...(isPresetId(item.presetId) && !item.profileKey && PRESET_PROVIDERS.includes(item.providerId) ? {
            presetId: item.presetId, roleInstructions: typeof item.roleInstructions === "string" ? item.roleInstructions.replace(/\0/g, "").slice(0, 8000) : "",
          } : {}),
        });
      }
      const mainMemberIds = [...new Set((Array.isArray(team.mainMemberIds) ? team.mainMemberIds
        : typeof team.mainMemberId === "string" && team.mainMemberId ? [team.mainMemberId] : [])
        .filter((id) => typeof id === "string" && id))];
      if (mainMemberIds.some((id) => !members.some((member) => member.id === id && member.enabled) ||
          !chatFeature.canSelectMainAgent(id, patch.chatAgentDefaults || previousSettings.chatAgentDefaults, members))) {
        return { ok: false, error: uiText("선택한 메인 참가자를 사용할 수 없습니다.") };
      }
      try {
        chatFeature.validateTeamModels(members.filter((member) => member.enabled));
      } catch (error) {
        return { ok: false, error: error.message };
      }
      patch.chatTeamDefaults = { members, mainMemberIds, mainMemberId: mainMemberIds[0] || "" };
      patch.chatMainAgents = [...new Set(mainMemberIds.map((id) => members.find((member) => member.id === id))
        .filter((member) => member && !member.profileKey).map((member) => member.providerId))];
      patch.chatMainAgent = patch.chatMainAgents[0] || "";
    }
    if (Object.hasOwn(next, "chatDefaultAccountParticipants")) {
      if (!Array.isArray(next.chatDefaultAccountParticipants)) {
        return { ok: false, error: uiText("초기 참가 계정 설정을 확인해 주세요.") };
      }
      const seen = new Set();
      patch.chatDefaultAccountParticipants = [];
      for (const item of next.chatDefaultAccountParticipants) {
        if (!item || typeof item !== "object" || !["codex", "claude", "agy"].includes(item.providerId) ||
            typeof item.profileKey !== "string" || !item.profileKey.trim()) continue;
        const key = `${item.providerId}:${item.profileKey}`;
        if (seen.has(key)) continue;
        seen.add(key);
        patch.chatDefaultAccountParticipants.push({
          providerId: item.providerId,
          profileKey: item.profileKey,
          enabled: item.enabled !== false,
          name: typeof item.name === "string" ? item.name.replace(/[\r\n\t]/g, " ").trim().slice(0, 40) : "",
          mention: typeof item.mention === "string" ? item.mention.replace(/^@/, "").trim().slice(0, 40) : "",
          model: typeof item.model === "string" ? item.model.trim().slice(0, 100) : "default",
          effort: typeof item.effort === "string" ? item.effort.trim().slice(0, 40) : "default",
          character: isCharacter(item.character) ? item.character : "",
          fastMode: item.fastMode === true,
        });
      }
    }
    if (!patch.chatTeamDefaults && patch.chatAgentPresets && isPresetId(previousSettings.chatMainAgent)
        && !Object.hasOwn(defaultPresets, previousSettings.chatMainAgent)) {
      patch.chatMainAgent = "";
      patch.chatMainAgents = [];
    }
    if (Object.hasOwn(next, "chatAdditionalAgents")) {
      const ids = next.chatAdditionalAgents;
      const previous = Array.isArray(previousSettings.chatAdditionalAgents) ? previousSettings.chatAdditionalAgents : [];
      // Keep existing choices if a CLI logs out, but do not accept newly selected unavailable CLIs.
      if (!Array.isArray(ids) || ids.some(id => !knownChoice(id) ||
          (!previous.includes(id) && !availableChoice(id)))) {
        return { ok: false, error: uiText("로그인이 필요합니다.") };
      }
      patch.chatAdditionalAgents = [...new Set(ids)];
    } else if (patch.chatAgentPresets && Array.isArray(previousSettings.chatAdditionalAgents)) {
      patch.chatAdditionalAgents = previousSettings.chatAdditionalAgents.filter(knownChoice);
    }
    if (next.chatAutoDelegate && typeof next.chatAutoDelegate === "object" && !Array.isArray(next.chatAutoDelegate)) {
      patch.chatAutoDelegate = normalizeAutoDelegate(next.chatAutoDelegate);
    }
    if (next.chatModelDefaults && typeof next.chatModelDefaults === "object" && !Array.isArray(next.chatModelDefaults)) {
      try {
        patch.chatModelDefaults = chatFeature.validateModelDefaults(previousSettings.chatModelDefaults, next.chatModelDefaults);
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }
    if (
      typeof next.petKey === "string" &&
      listAvailablePets().some((pet) => pet.key === next.petKey)
    ) {
      if (applyPet(next.petKey) === false) return { ok: false, error: uiText("설정 파일을 저장하지 못했습니다.") };
    }
    if (Object.values(ACTIVITY_BUBBLE_MODES).includes(next.activityBubbleMode)) {
      setActivityBubbleMode(next.activityBubbleMode);
    }
    if (typeof next.autoStart === "boolean" && next.autoStart !== isAutoLaunchEnabled() &&
        !setAutoLaunchEnabled(next.autoStart)) {
      return { ok: false, error: autoLaunchError() };
    }

    if (!writeSettings(patch)) return { ok: false, error: uiText("설정 파일을 저장하지 못했습니다.") };
    if (Object.hasOwn(patch, "taskbarHideUnavailable") || Object.hasOwn(patch, "taskbarHideIcon")) {
      desktop.usageWindows?.refreshTaskbarPreferences();
    }
    if (patch.memoryEmbeddings) chatFeature.resetMemoryEmbeddings();
    if (patch.chatAutoDelegate) chatFeature.updateUsageWarningThreshold();
    let localeChanged = false;
    if (Object.hasOwn(patch, "uiLanguage") && typeof setLocale === "function") {
      const previousLocale = uiI18n.locale;
      setLocale(resolvePreferredLocales(patch.uiLanguage, app.getPreferredSystemLanguages()));
      localeChanged = uiI18n.locale !== previousLocale;
    }
    if (patch.autoUpdate === true) checkForAutomaticUpdate();
    if (patch.chatAgentDefaults || patch.chatModelDefaults || patch.chatDefaultAccountParticipants || patch.chatTeamDefaults || patch.defaultToolApproval) chatFeature.refreshAgents();
    const effectiveWorkMode = Object.hasOwn(patch, "workMode") ? patch.workMode : Boolean(previousSettings.workMode);
    const effectiveHidePet = Object.hasOwn(patch, "hideDesktopPet") ? patch.hideDesktopPet : Boolean(previousSettings.hideDesktopPet);
    if (Object.hasOwn(patch, "workMode") || Object.hasOwn(patch, "hideDesktopPet")) {
      if (effectiveWorkMode || effectiveHidePet) {
        hidePetWindowToTray({ persist: false });
      } else if (patch.hideDesktopPet === false || (patch.workMode === false && previousSettings.workMode && previousSettings.workModeRestorePet !== false)) {
        showPetWindowFromTray({ persist: false });
      }
    }
    sendAppearanceToWindows();
    refreshTrayMenu();
    const data = await getSettingsData();
    if (localeChanged) {
      setImmediate(() => applyUiLocaleChange("general"));
    }
    return { ok: true, data, localeChanged };
  });
}

module.exports = { registerPreferencesIpc };
