(function attachSettingsAgents(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.settingsAgents = api;
})(globalThis, () => {
  const defaultUiText = typeof module === "object" && module.exports ? require("./ui-i18n").t : globalThis.uiText;

  function createSettingsAgents(ctx) {
    const {
      api,
      root,
      embedded,
      providerRefreshTimeoutMs,
      effortLabel,
      $,
      $$,
      createElement,
      replaceOptions,
      setButtonBusy,
      hideError,
      showError,
      responseError,
      queueSettingsSave,
    } = ctx;
    const uiText = ctx.uiText || defaultUiText;
    const doc = ctx.document || globalThis.document;
    const EventCtor = ctx.CustomEvent || globalThis.CustomEvent;
    const chatModelCatalog = new Map();
    const openMemberIds = new Set();
    let team = { members: [], mainMemberIds: [], mainMemberId: "" };

    function catalogKey(providerId, profileKey = "") {
      return JSON.stringify([providerId, profileKey]);
    }

    function fillChatModelChoices(group, model, effort) {
      const provider = chatModelCatalog.get(catalogKey(group.dataset.chatProvider, group.dataset.profileKey));
      const models = provider?.modelOptions || [];
      const modelSelect = group.querySelector('[name="model"]');
      const effortSelect = group.querySelector('[name="effort"]');
      const modelOptions = [
        new Option(uiText("CLI 설정 따름"), "default"),
        ...models.map(({ id, label }) => new Option(label || id, id)),
      ];
      const selectedModel = models.find(({ id }) => id === model);
      if (!selectedModel && model !== "default") {
        const missing = new Option(uiText`${model} (저장됨 · 목록에 없음)`, model);
        missing.disabled = true;
        modelOptions.push(missing);
      }
      replaceOptions(modelSelect, modelOptions, model);
      modelSelect.disabled = !models.length && model === "default";
      modelSelect.title = models.length ? "" : provider?.reason || uiText("모델 목록을 새로고침해 주세요.");

      const efforts = selectedModel?.efforts || [];
      const effortOptions = [new Option(uiText("CLI 설정 따름"), "default"), ...efforts.map((id) => new Option(effortLabel(id), id))];
      if (effort !== "default" && !efforts.includes(effort)) {
        const missing = new Option(uiText`${effortLabel(effort)} (저장됨 · 지원 확인 불가)`, effort);
        missing.disabled = true;
        effortOptions.push(missing);
      }
      replaceOptions(effortSelect, effortOptions, effort);
      effortSelect.disabled = !selectedModel || (!efforts.length && effort === "default");
      effortSelect.title = efforts.length ? "" : uiText("선택한 모델에 별도로 제공되는 추론 단계가 없습니다.");
      const fast = group.querySelector('[name="fastMode"]');
      if (fast) {
        fast.disabled = !provider?.fastModels?.includes(model);
        const label = fast.closest("label");
        const title = fast.disabled ? uiText("고속 모드를 지원하는 모델을 선택하세요.") : uiText("고속 모드 · 사용량·요금이 더 높을 수 있습니다.");
        fast.title = title;
        if (label) label.title = title;
      }
    }

    async function loadChatModels(force = false) {
      const button = $("#refresh-chat-models");
      const status = $("#chat-models-status");
      setButtonBusy(button, true, uiText("조회 중…"));
      status.hidden = false;
      status.textContent = uiText("설치된 CLI에서 모델 목록을 확인하고 있습니다.");
      try {
        const response = await api.chatModels(force);
        if (!response?.ok) throw new Error(responseError(response, uiText("모델 목록을 불러오지 못했습니다.")));
        chatModelCatalog.clear();
        for (const provider of response.data) chatModelCatalog.set(catalogKey(provider.providerId || provider.id, provider.profileKey), provider);
        if (ctx.getState()) renderRegistrationProviders();
        for (const group of root.querySelectorAll("[data-chat-provider]")) {
          fillChatModelChoices(group, group.querySelector('[name="model"]').value, group.querySelector('[name="effort"]').value);
        }
        if (ctx.getState() && team.members.length) drawMembers();
        status.hidden = [...chatModelCatalog.values()].some((provider) => provider.available);
        if (!status.hidden) status.textContent = uiText("사용 가능한 모델 목록이 없습니다. CLI 설치와 로그인을 확인해 주세요.");
      } catch {
        status.textContent = uiText("모델 목록을 불러오지 못했습니다. 다시 새로고침해 주세요.");
      } finally {
        setButtonBusy(button, false);
      }
    }

    function renderArtworkPreview() {
      const artwork = globalThis.codepetChatArtwork;
      const character = artwork.localCharacter($("#local-character").value);
      const avatar = artwork.avatarArtwork(character);
      const preview = $("#local-character-preview");
      preview.src = avatar.src;
      ctx.syncLocalModelCharacterPreview?.();
      for (const image of $$("[data-model-character]")) {
        const art = artwork.avatarArtwork(image.dataset.modelCharacter || character);
        image.src = art.src;
      }
    }

    function connectionProviders() {
      const state = ctx.getState();
      const providers = new Map();
      for (const item of state.chatProviderChoices || []) {
        if (!item?.id) continue;
        providers.set(item.id, { id: item.id, label: item.name || item.label || item.id, accounts: [] });
      }
      for (const item of state.providers || []) {
        if (!item?.id) continue;
        const prior = providers.get(item.id);
        providers.set(item.id, { ...(prior || {}), ...item,
          label: prior?.label || item.label || item.id,
          accounts: item.accounts || prior?.accounts || [],
        });
      }
      for (const record of chatModelCatalog.values()) {
        if (!record.profileKey && !record.providerId && !providers.has(record.id)) {
          providers.set(record.id, { id: record.id, label: record.name || record.id });
        }
      }
      return [...providers.values()];
    }

    function accountsFor(provider) {
      return [{ key: "", label: uiText("현재 CLI 로그인") },
        ...(provider?.accounts || []).filter(account => account.key)];
    }

    function persistTeam(redraw = false, patch = {}) {
      team.mainMemberIds = [...new Set(team.mainMemberIds.filter((id) =>
        team.members.some((member) => member.id === id && member.enabled !== false)))];
      team.mainMemberId = team.mainMemberIds[0] || "";
      if (redraw) drawMembers();
      const chatMainAgents = [...new Set(team.mainMemberIds
        .map((id) => team.members.find((member) => member.id === id))
        .filter((member) => member && !member.profileKey).map((member) => member.providerId))];
      queueSettingsSave({ ...patch, chatMainAgents,
        chatTeamDefaults: { ...team, mainMemberIds: [...team.mainMemberIds], members: team.members.map(member => ({ ...member })) } });
    }

    function selectMainMember(id) {
      team.mainMemberIds = id ? [id] : [];
      persistTeam(true);
    }

    function renderChatDefaults() {
      const saved = ctx.getState().chatTeamDefaults;
      const mainMemberIds = Array.isArray(saved?.mainMemberIds) ? saved.mainMemberIds
        : saved?.mainMemberId ? [saved.mainMemberId] : [];
      team = { mainMemberIds: [...new Set(mainMemberIds)], mainMemberId: mainMemberIds[0] || "",
        members: (saved?.members || []).map(member => ({ ...member })) };
      drawMembers();
    }

    function memberAvatarCharacter(member, state, art) {
      if (art?.isCharacter?.(member.character)) return member.character;
      const localChar = $("#local-character")?.value || state?.localCharacter || "codex";
      return art?.characterFor ? art.characterFor(member.providerId, localChar, member.character) : member.providerId;
    }

    function memberRow(member, index, providers) {
      const row = createElement("details", "registered-member");
      row.dataset.chatProvider = member.providerId;
      row.dataset.profileKey = member.profileKey || "";
      row.dataset.memberId = member.id;
      row.open = openMemberIds.has(member.id);

      const summary = createElement("summary", "member-summary");
      const summaryIdentity = createElement("div", "member-summary-identity");
      const summaryControls = createElement("div", "member-summary-controls");
      summary.append(summaryIdentity, summaryControls);

      const body = createElement("div", "member-details-body");
      const fields = createElement("div", "member-fields");
      const actions = createElement("div", "member-actions");
      body.append(fields, actions);
      row.append(summary, body);

      const editCue = createElement("span", "member-edit-cue", uiText(row.open ? "접기" : "편집"));
      row.addEventListener("toggle", () => {
        if (row.open) openMemberIds.add(member.id);
        else openMemberIds.delete(member.id);
        editCue.textContent = uiText(row.open ? "접기" : "편집");
      });

      const art = globalThis.codepetChatArtwork;
      const state = ctx.getState();
      const selected = providers.find(item => item.id === member.providerId);
      const providerLabel = selected?.label || member.providerId;

      const avatarBox = createElement("span", "member-avatar");
      const syncAvatar = () => {
        const avatarArt = art?.avatarArtwork?.(memberAvatarCharacter(member, state, art));
        if (avatarArt?.src) {
          const img = createElement("img");
          img.src = avatarArt.src;
          img.alt = "";
          avatarBox.textContent = "";
          avatarBox.replaceChildren ? avatarBox.replaceChildren(img) : (avatarBox.children = [img]);
        } else {
          const initial = (member.name || member.mention || providerLabel || "?").trim().slice(0, 1).toUpperCase();
          if (avatarBox.replaceChildren) avatarBox.replaceChildren();
          avatarBox.textContent = initial;
        }
      };

      const nameSummary = createElement("span", "member-summary-name");
      const mentionSummary = createElement("span", "member-summary-mention");
      const metaSummary = createElement("span", "member-summary-meta");
      const isMain = team.mainMemberIds.includes(member.id);
      const isJoin = member.enabled !== false;

      summaryIdentity.append(createElement("span", "member-chevron"), avatarBox, nameSummary, mentionSummary, metaSummary);
      if (isMain) summaryIdentity.append(createElement("span", "member-badge member-badge-main", uiText("메인")));
      summaryIdentity.append(createElement(
        "span",
        isJoin ? "member-badge member-badge-join" : "member-badge member-badge-manual",
        uiText(isJoin ? "새 스레드 참여" : "수동 호출")
      ));

      function field(label, input) {
        const wrapper = createElement("label", "member-field");
        wrapper.append(createElement("span", "", uiText(label)), input);
        fields.append(wrapper);
        return input;
      }
      function selectField(key, label) {
        const select = createElement("select");
        select.name = key;
        return field(label, select);
      }
      function textField(key, label, onAfterChange) {
        const input = createElement("input");
        input.name = key;
        input.type = "text";
        input.maxLength = key === "mention" ? 41 : 40;
        input.value = member[key] || "";
        input.addEventListener("change", () => {
          member[key] = key === "mention" ? input.value.trim().replace(/^@/, "") : input.value.trim();
          input.value = member[key];
          onAfterChange?.();
          persistTeam();
        });
        field(label, input);
        return input;
      }
      function toggle(key, label, checked, change) {
        const wrapper = createElement("label", "member-toggle");
        const input = createElement("input");
        input.type = "checkbox";
        input.name = key;
        input.checked = checked;
        input.addEventListener("change", () => change(input.checked));
        wrapper.append(input, createElement("span", "", uiText(label)));
        actions.append(wrapper);
        return input;
      }
      function button(targetContainer, label, action, disabled = false, extraClass = "", stopSummary = false) {
        const control = createElement("button", extraClass ? `text-button ${extraClass}` : "text-button", uiText(label));
        control.type = "button";
        control.disabled = disabled;
        control.addEventListener("click", (event) => {
          if (stopSummary) {
            event?.preventDefault?.();
            event?.stopPropagation?.();
          }
          action();
        });
        targetContainer.append(control);
      }

      function moveIconButton(targetContainer, directionLabel, arrowText, action, disabled = false) {
        const translated = uiText(directionLabel);
        const control = createElement("button", "text-button member-move-button", arrowText);
        control.type = "button";
        control.disabled = disabled;
        control.title = translated;
        control.setAttribute?.("aria-label", translated);
        control.addEventListener("click", (event) => {
          event?.preventDefault?.();
          event?.stopPropagation?.();
          action();
        });
        targetContainer.append(control);
      }

      const syncSummaryLabels = (modelSelect) => {
        const displayName = member.name || providerLabel;
        nameSummary.textContent = displayName;
        const mentionText = member.mention ? `@${member.mention}` : "";
        mentionSummary.textContent = mentionText;
        mentionSummary.hidden = !mentionText;
        const selectedOption = modelSelect?.options?.find
          ? modelSelect.options.find((opt) => opt.value === (member.model || "default"))
          : Array.from(modelSelect?.options || []).find((opt) => opt.value === (member.model || "default"));
        const rawModelText = (!member.model || member.model === "default")
          ? ""
          : (selectedOption?.label || selectedOption?.textContent || member.model);
        const shortModelText = rawModelText.includes(" · ") ? rawModelText.split(" · ").at(-1) : rawModelText;
        const fullMetaText = rawModelText ? `${providerLabel} · ${rawModelText}` : providerLabel;
        metaSummary.textContent = shortModelText ? `${providerLabel} · ${shortModelText}` : providerLabel;
        metaSummary.title = fullMetaText;
        syncAvatar();
      };

      let model;
      textField("name", "표시 이름", () => syncSummaryLabels(model));
      textField("mention", "멘션", () => syncSummaryLabels(model));
      const character = art.characterSelect(member.character || "", uiText("기본 프로필"), uiText);
      const hasProviderPet = !member.profileKey && (state.pets || []).length > 0;
      if (hasProviderPet) {
        const pets = createElement("optgroup");
        pets.label = uiText("채팅 펫");
        for (const pet of state.pets) pets.append(new Option(pet.label, "pet:" + pet.key));
        character.append(pets);
        if (!member.character && state.chatPetKeys?.[member.providerId]) {
          character.value = "pet:" + state.chatPetKeys[member.providerId];
        }
      }
      field("캐릭터", character);
      character.addEventListener("change", () => {
        const value = character.value;
        member.character = value.startsWith("pet:") ? "" : value;
        const patch = hasProviderPet ? { chatPetKeys: { [member.providerId]: value.startsWith("pet:") ? value.slice(4) : "" } } : {};
        syncAvatar();
        persistTeam(false, patch);
      });

      toggle("includeInGroup", "그룹 호출에 포함", member.includeInGroup !== false, checked => {
        member.includeInGroup = checked;
        persistTeam();
      });

      const provider = selectField("providerId", "제공자");
      const choices = providers.map(item => new Option(item.label, item.id));
      if (!selected) choices.push(new Option(member.providerId, member.providerId));
      replaceOptions(provider, choices, member.providerId);
      const account = selectField("profileKey", "계정");
      const accounts = accountsFor(selected);
      if (member.profileKey && !accounts.some(item => item.key === member.profileKey)) {
        accounts.push({ key: member.profileKey, label: uiText("계정 없음") });
      }
      replaceOptions(account, accounts.map(item => new Option(item.label || item.key, item.key)), member.profileKey || "");
      const resetConnection = (providerId, profileKey) => {
        if (providerId !== member.providerId || profileKey) {
          delete member.presetId;
          delete member.roleInstructions;
        }
        Object.assign(member, { providerId, profileKey, model: "default", effort: "default", fastMode: false });
        persistTeam(true);
      };
      provider.addEventListener("change", () => resetConnection(provider.value, ""));
      account.addEventListener("change", () => resetConnection(member.providerId, account.value));
      model = selectField("model", "모델");
      const effort = selectField("effort", "추론");
      const fast = toggle("fastMode", "고속", member.fastMode === true, value => {
        member.fastMode = value; persistTeam();
      });
      fillChatModelChoices(row, member.model || "default", member.effort || "default");
      syncSummaryLabels(model);
      model.addEventListener("change", () => {
        member.model = model.value;
        member.effort = "default";
        fillChatModelChoices(row, member.model, member.effort);
        if (fast.disabled) member.fastMode = fast.checked = false;
        syncSummaryLabels(model);
        persistTeam();
      });
      effort.addEventListener("change", () => { member.effort = effort.value; persistTeam(); });
      toggle("enabled", "새 스레드 참여", isJoin, value => {
        member.enabled = value;
        if (!value) team.mainMemberIds = team.mainMemberIds.filter((id) => id !== member.id);
        persistTeam(true);
      });
      const mainChoice = (ctx.getState().chatPetProviders || []).find((choice) => choice.id === member.id) ||
        (ctx.getState().chatPetProviders || []).find((choice) => choice.id === member.providerId);
      const mainToggle = toggle("main", "메인 에이전트", isMain, value => {
        if (value) member.enabled = true;
        team.mainMemberIds = value
          ? [...new Set([...team.mainMemberIds, member.id])]
          : team.mainMemberIds.filter((id) => id !== member.id);
        persistTeam(true);
      });
      mainToggle.disabled = member.enabled === false || (mainChoice?.available === false && !isMain);
      const move = delta => {
        team.members.splice(index, 1);
        team.members.splice(index + delta, 0, member);
        persistTeam(true);
      };
      moveIconButton(summaryControls, "위로 이동", "↑", () => move(-1), index === 0);
      moveIconButton(summaryControls, "아래로 이동", "↓", () => move(1), index === team.members.length - 1);
      summaryControls.append(editCue);
      button(actions, "삭제", () => {
        openMemberIds.delete(member.id);
        team.members.splice(index, 1);
        team.mainMemberIds = team.mainMemberIds.filter((id) => id !== member.id);
        persistTeam(true);
      }, false, "member-delete-button");
      return row;
    }

    function drawMembers() {
      const providers = connectionProviders();
      const panel = $("#chat-pets");
      const validIds = new Set(team.members.map((member) => member.id));
      for (const id of [...openMemberIds]) {
        if (!validIds.has(id)) openMemberIds.delete(id);
      }
      const countEl = $("#chat-pets-count");
      if (countEl) {
        countEl.textContent = uiText`${team.members.length}명`;
        countEl.hidden = false;
      }
      panel.replaceChildren(...team.members.map((member, index) => memberRow(member, index, providers)));
      for (const button of $("#agent-presets")?.querySelectorAll("[data-register-preset]") || []) {
        button.disabled = team.members.some(member => member.presetId === button.dataset.registerPreset);
      }
      if (!team.members.length) panel.append(createElement("p", "member-empty", uiText("등록된 멤버가 없습니다.")));
      renderRegistrationProviders();
    }

    function renderRegistrationProviders() {
      const providers = connectionProviders();
      const select = $("#register-provider");
      if (select) {
        const current = providers.find(provider => provider.id === select.value) || providers[0];
        replaceOptions(select, providers.map(provider => new Option(provider.label, provider.id)), current?.id || "");
        syncRegistrationAccounts();
      }
    }

    function syncRegistrationAccounts() {
      const provider = connectionProviders().find(item => item.id === $("#register-provider").value);
      const account = $("#register-account");
      const choices = provider ? accountsFor(provider) : [];
      const current = choices.find(item => item.key === account.value) || choices[0];
      replaceOptions(account, choices.map(item => new Option(item.label || item.key, item.key)), current?.key || "");
      $("#add-team-member").disabled = !provider;
    }

    function addMember() {
      const provider = connectionProviders().find(item => item.id === $("#register-provider").value);
      if (!provider) return;
      const profileKey = $("#register-account").value;
      const connection = { providerId: provider.id, profileKey, name: provider.label };
      const id = "member-" + globalThis.crypto.randomUUID();
      openMemberIds.add(id);
      team.members.push({ ...connection, id, enabled: true, mention: "", character: "", model: "default", effort: "default", fastMode: false });
      persistTeam(true);
      const addedRow = $("#chat-pets").lastElementChild || $("#chat-pets").children?.at?.(-1);
      if (addedRow) addedRow.open = true;
      addedRow?.querySelector?.('[name="name"]')?.focus?.();
    }

    function presetForm(id, preset = {}, isDraft = false) {
      const state = ctx.getState();
      const form = createElement("form", "agent-preset-form settings-card");
      form.dataset.presetId = id;
      const fields = createElement("div", "agent-preset-fields");
      const field = (label, control) => {
        const wrap = createElement("label");
        wrap.append(createElement("span", "", label), control);
        return wrap;
      };
      const provider = createElement("select");
      provider.required = true;
      for (const item of connectionProviders()) {
        if (!["codex", "claude", "agy"].includes(item.id)) continue;
        provider.append(new Option(item.label, item.id));
      }
      provider.value = preset.providerId || (state.chatPetProviders || []).find(item => item.available)?.id || provider.options[0]?.value || "";
      form.dataset.chatProvider = provider.value;
      const name = createElement("input");
      name.type = "text"; name.required = true; name.maxLength = 40;
      name.value = preset.name || "";
      const mention = createElement("input");
      mention.type = "text"; mention.required = true; mention.maxLength = 41; mention.spellcheck = false;
      mention.value = preset.mention || "";
      const character = globalThis.codepetChatArtwork.characterSelect(preset.character, uiText("기본 캐릭터 사용"), uiText);
      const model = createElement("select"); model.name = "model";
      const effort = createElement("select"); effort.name = "effort";
      const group = createElement("input");
      group.type = "checkbox";
      group.checked = preset.includeInGroup !== false;
      fields.append(field(uiText("기본 CLI"), provider), field(uiText("표시 이름"), name),
        field(uiText("호출명 (@)"), mention), field(uiText("캐릭터"), character),
        field(uiText("모델"), model), field(uiText("추론"), effort),
        field(uiText("그룹 호출에 포함"), group));
      const role = createElement("textarea", "agent-preset-role");
      role.rows = 5;
      role.maxLength = 8000;
      role.value = preset.roleInstructions || "";
      const roleField = field(uiText("역할 지침 (선택 사항)"), role);
      roleField.classList.add("agent-preset-role-field");
      fields.append(roleField);
      const actions = createElement("div", "agent-preset-actions");
      const save = createElement("button", "button button-compact", uiText("저장")); save.type = "submit";
      const remove = createElement("button", "text-button", isDraft ? uiText("취소") : uiText("삭제")); remove.type = "button";
      actions.append(save, remove);
      if (!isDraft) {
        const register = createElement("button", "text-button", uiText("에이전트 추가"));
        register.type = "button";
        register.dataset.registerPreset = id;
        register.disabled = team.members.some(member => member.presetId === id);
        register.addEventListener("click", () => {
          if (team.members.some(member => member.presetId === id)) return;
          const memberId = "member-" + globalThis.crypto.randomUUID();
          openMemberIds.add(memberId);
          team.members.push({ ...preset, id: memberId, presetId: id, profileKey: "", enabled: true });
          persistTeam(true);
        });
        actions.append(register);
      }
      form.append(fields, actions);
      fillChatModelChoices(form, preset.model || "default", preset.effort || "default");
      provider.addEventListener("change", () => {
        form.dataset.chatProvider = provider.value;
        fillChatModelChoices(form, "default", "default");
      });
      model.addEventListener("change", () => {
        const efforts = chatModelCatalog.get(provider.value)?.modelOptions?.find(option => option.id === model.value)?.efforts || [];
        fillChatModelChoices(form, model.value, efforts.includes(effort.value) ? effort.value : "default");
      });
      form.addEventListener("submit", async event => {
        event.preventDefault();
        save.disabled = remove.disabled = true;
        try {
          await queueSettingsSave({ chatAgentPresets: { [id]: { providerId: provider.value, name: name.value,
            mention: mention.value, character: character.value, model: model.value, effort: effort.value,
            includeInGroup: group.checked, roleInstructions: role.value } } });
        } finally { save.disabled = remove.disabled = false; }
      });
      remove.addEventListener("click", async () => {
        if (isDraft) { form.remove(); return; }
        save.disabled = remove.disabled = true;
        try { await queueSettingsSave({ chatAgentPresets: { [id]: null } }); }
        finally { save.disabled = remove.disabled = false; }
      });
      return form;
    }

    function renderAgentPresets() {
      const list = $("#agent-presets");
      if (!list) return;
      list.replaceChildren(...Object.entries(ctx.getState()?.chatAgentPresets || {}).map(([id, value]) => presetForm(id, value)));
    }

    function syncAgentPresetRows(ids) {
      const list = $("#agent-presets");
      if (!list) return;
      const presets = ctx.getState()?.chatAgentPresets || {};
      for (const id of ids) {
        const row = Array.from(list.children).find(node => node.dataset.presetId === id);
        if (!Object.hasOwn(presets, id)) { row?.remove(); continue; }
        const next = presetForm(id, presets[id]);
        if (row) row.replaceWith(next);
        else list.append(next);
      }
    }

    function registerAgentPresetControls() {
      $("#add-agent-preset")?.addEventListener("click", () => {
        const list = $("#agent-presets");
        if (!ctx.getState() || !list) return;
        const row = presetForm(globalThis.crypto.randomUUID(), {}, true);
        list.append(row);
        row.querySelector("input")?.focus();
      });
    }

    function registerCliDiagnosticsControls() {
      const doctorButton = $("#settings-open-doctor");
      const refreshButton = $("#settings-refresh-providers");
      const refreshStatus = $("#settings-refresh-providers-status");
      let refreshingProviders = false;

      doctorButton?.addEventListener("click", () => {
        const doctorBackdrop = doc.getElementById("doctor-backdrop");
        const detail = { handled: false };
        const event = new EventCtor("codepet:open-doctor", { cancelable: true, detail });
        doc.dispatchEvent(event);
        const opened = event.defaultPrevented || detail.handled || Boolean(doctorBackdrop && !doctorBackdrop.hidden);
        if (!opened) {
          showError(uiText("환경 진단을 열지 못했습니다. 채팅 창에서 다시 시도해 주세요."));
        }
      });

      refreshButton?.addEventListener("click", () => {
        if (refreshingProviders) return;
        refreshingProviders = true;
        setButtonBusy(refreshButton, true, uiText("확인 중…"));
        if (refreshStatus) refreshStatus.textContent = uiText("설치된 CLI를 다시 확인하고 있습니다.");

        let settled = false;
        let timer = null;
        const done = (ok, message) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          refreshingProviders = false;
          setButtonBusy(refreshButton, false);
          if (ok) {
            hideError();
            if (refreshStatus) refreshStatus.textContent = message || uiText("CLI 탐지를 새로 고쳤습니다.");
          } else {
            const errorMessage = message || uiText("CLI를 다시 탐지하지 못했습니다.");
            if (refreshStatus) refreshStatus.textContent = errorMessage;
            showError(errorMessage);
          }
        };

        const timeoutMs = Number.isFinite(providerRefreshTimeoutMs)
          ? providerRefreshTimeoutMs
          : (embedded ? 60000 : 800);
        timer = setTimeout(() => {
          done(false, uiText("CLI 다시 탐지 응답이 없습니다. 채팅 창에서 다시 시도해 주세요."));
        }, timeoutMs);

        const event = new EventCtor("codepet:refresh-providers", {
          cancelable: true,
          detail: { done },
        });
        doc.dispatchEvent(event);
      });
    }

    return {
      fillChatModelChoices,
      loadChatModels,
      renderChatDefaults,
      selectMainMember,
      addMember,
      syncRegistrationAccounts,
      renderAgentPresets,
      syncAgentPresetRows,
      registerAgentPresetControls,
      renderArtworkPreview,
      registerCliDiagnosticsControls,
    };
  }

  return { createSettingsAgents };
});
