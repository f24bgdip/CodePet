const { normalizeGeneralSettings } = require("../appearance-settings");
const { runApproval } = require("./tool-approval");
const { t: uiText } = require("../ui-i18n");
const os = require("node:os");
const path = require("node:path");
const { FILE_AUTH_ARGS } = require("./codex-chat-accounts");
const { buildAgentInvocation, buildDeliveries } = require("./chat-argv");
const { MAX_ARGV_PROMPT_CHARS } = require("./chat-agent-runner");
const { createLineParser } = require("./chat-events");
const { withRealPwshPath } = require("./windows-pwsh-path");
const { runWithTraceAccess, recallInstructions, traceInstructions } = require("./chat-trace-access");
const { buildAgentPrompt, promptRulesHash, localChatMessages, steeringPrompt } = require("./chat-prompt");
const { NativeSessionLink } = require("./chat-native-sessions");
const { presetRoleInstructions } = require("./chat-agent-presets");
const { readMessageRange, reverseMessages } = require("./chat-history");
const { recallConversation } = require("./chat-recall");
const { runLocalModel } = require("./local-models");
const { codexImageFiles, captureResponseImages } = require("./chat-response-images");

const LEGACY_TRANSCRIPT_SCAN_LIMIT = 200;

function collectLegacyScopeCandidates(transcriptPath, agent, record, config) {
  const models = new Set([agent.model, agent.defaultModel, config?.model, agent.unavailableSelection?.model, "default"]
    .filter(value => typeof value === "string" && value));
  const efforts = new Set([agent.effort, agent.defaultEffort, config?.effort, agent.unavailableSelection?.effort, "default"]
    .filter(value => typeof value === "string" && value));
  for (const option of record?.modelOptions || []) {
    if (typeof option?.id === "string" && option.id) models.add(option.id);
    for (const effort of option?.efforts || []) {
      if (typeof effort === "string" && effort) efforts.add(effort);
    }
  }
  for (const model of record?.models || []) {
    if (typeof model === "string" && model) models.add(model);
  }
  for (const effort of record?.efforts || []) {
    if (typeof effort === "string" && effort) efforts.add(effort);
  }
  if (transcriptPath) {
    let scanned = 0;
    for (const message of reverseMessages(transcriptPath)) {
      if (++scanned > LEGACY_TRANSCRIPT_SCAN_LIMIT) break;
      if (message.authorType !== "agent" || message.author !== agent.id || !message.agentMeta) continue;
      if (typeof message.agentMeta.model === "string" && message.agentMeta.model) models.add(message.agentMeta.model);
      if (typeof message.agentMeta.effort === "string" && message.agentMeta.effort) efforts.add(message.agentMeta.effort);
    }
  }
  return { models, efforts };
}

function createChatRunService({
  services, runAgentProcess, attachmentContextLines, options, pendingProcesses, codexRooms, accountService,
  participantRecord, memoryScopeMatches, activeAccountKey, selectedSkillLines, workTraceScope,
}) {
  function makeRunAgent(sessionId) {
    return ({ agent, prompt, promptContext, runId, attachments, skills = [], emitEvent, onCommandApproval, autoApprove = false }) => {
      const meta = services.store?.readMeta(sessionId);
      const record = participantRecord(meta, agent.id);
      const providerId = agent.providerId || agent.id;
      if (!record || !meta) {
        return {
          promise: Promise.resolve({ ok: false, error: uiText("스레드 정보를 읽지 못했습니다.") }),
          cancel: () => {},
        };
      }
      if (promptContext?.memorySnapshot && !memoryScopeMatches(meta, promptContext.memorySnapshot)) {
        promptContext = { ...promptContext, memorySnapshot: null };
        prompt = [buildAgentPrompt(promptContext), promptContext.delegationNote].filter(Boolean).join("\n\n");
      }
      const config = meta.agents?.[agent.id] || {};
      const roleInstructions = presetRoleInstructions(config, options.getAgentPresets?.());
      if (promptContext && roleInstructions) {
        promptContext = { ...promptContext, roleInstructions };
        prompt = [buildAgentPrompt(promptContext), promptContext.delegationNote].filter(Boolean).join("\n\n");
      }
      // A retry cannot opt in, and a setting revoked after queuing takes effect immediately.
      const currentApproval = current => runApproval(current, agent, normalizeGeneralSettings(options.getGeneralSettings?.()).defaultToolApproval);
      const approval = currentApproval(meta);
      const allowAutomaticEdits = approval === "auto" && autoApprove;
      const fullAccess = approval === "full";
      const attachmentsDir = services.store.attachmentsDir(sessionId);
      const enriched = (attachments || []).map((attachment) => ({
        ...attachment,
        path: path.join(attachmentsDir, attachment.fileName || ""),
      }));

      if (providerId === "local") {
        const profile = options.getLocalModels?.().find((entry) => entry.key === config.profileKey);
        if (!profile) throw new Error(uiText("등록된 모델을 찾지 못했습니다."));
        const permissionMode = meta.permissionMode || "chat";
        const deliveries = buildDeliveries({ providerId, permissionMode, attachments: enriched });
        const lines = [...attachmentContextLines({ attachments: enriched, deliveries, attachmentsDir }),
          ...selectedSkillLines(sessionId, skills)];
        const run = runLocalModel(profile, localChatMessages(promptContext, lines), deliveries, {
          getApiKey: profile.hasApiKey && typeof options.getApiModelKey === "function"
            ? () => options.getApiModelKey(profile.key, profile.baseUrl)
            : null,
          permissionMode,
          workspace: permissionMode === "chat" ? null : meta.workspace || null,
          autoApprove: allowAutomaticEdits,
          emitEvent,
          onCommandApproval,
        });
        pendingProcesses.add(run.promise);
        run.promise.finally(() => pendingProcesses.delete(run.promise));
        return run;
      }
      let outputFile = null;
      if (providerId === "codex") {
        outputFile = path.join(
          os.tmpdir(),
          `codepet-chat-${agent.id}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`
        );
      }

      const invocationInput = {
        provider: { ...record, id: providerId },
        permissionMode: meta.permissionMode || "chat",
        workspace: meta.workspace || null,
        model: agent.model,
        effort: agent.effort,
        fastMode: agent.fastMode,
        attachments: enriched,
        chatCwd: services.store.runtimeChatDir(),
        attachmentsDir,
        outputFile,
        autoApprove: allowAutomaticEdits,
        fullAccess,
      };
      const invocation = buildAgentInvocation(invocationInput);
      if (!invocation.ok) {
        return {
          promise: Promise.resolve({ ok: false, error: invocation.error }),
          cancel: () => {},
        };
      }

      let fullPrompt = prompt;
      const extraLines = attachmentContextLines({
        attachments: enriched,
        deliveries: invocation.deliveries,
        attachmentsDir,
      });
      extraLines.push(...selectedSkillLines(sessionId, skills));
      if (extraLines.length > 0) fullPrompt = `${prompt}\n${extraLines.join("\n")}`;

      const permissionMode = meta.permissionMode || "chat";
      const canDeliverDuringRun = providerId === "codex" || Boolean(invocation.createInputSession);
      const nativeImages = new Set();
      let native = null;
      let rulesPlan = null;
      let cancelled = false;
      const historyWindow = promptContext?.historyWindow || promptContext?.messages || [];
      const throughId = historyWindow.at(-1)?.id || null;
      const run = runWithTraceAccess({
        traceStore: services.traceStore,
        recall: { read: (request) => recallConversation(services.store, sessionId, request) },
        sessionId,
        agentId: agent.id,
        runId,
        workScope: workTraceScope(meta),
        taskMessageId: promptContext?.workTaskMessageId,
        prompt: fullPrompt,
        emitEvent,
        startRun: ({ prompt: nextPrompt, continuationPrompt, traceContext, compactTraceContext, onTrace, onEvent }) => {
          if (promptContext?.memorySnapshot && !memoryScopeMatches(services.store.readMeta(sessionId), promptContext.memorySnapshot)) {
            throw new Error(uiText("스레드의 프로젝트가 바뀌었어요."));
          }
          if ((fullAccess || allowAutomaticEdits) && currentApproval(services.store.readMeta(sessionId)) !== approval) {
            throw new Error(uiText("도구 승인 설정이 변경됐어요. 다시 보내 주세요."));
          }
          const service = config.profileKey ? accountService(providerId) : null;
          const account = service?.prepare(config.profileKey);
          const env = account?.env || options.env || process.env;
          const sourceHome = providerId === "codex" ? env.CODEX_HOME || path.join(os.homedir(), ".codex")
            : providerId === "claude" ? env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")
            : providerId === "agy" ? account?.home || os.homedir() : os.homedir();
          const activeKey = activeAccountKey(providerId, config);
          const runtime = providerId === "codex" ? services.codexRuntime.prepare({ sourceHome, identity: activeKey, env }) : null;
          const home = runtime?.home || sourceHome;
          if (!native) {
            const scope = {
              providerId, profileKey: config.profileKey || null, activeKey, home,
              cwd: invocation.cwd, permissionMode, autoApprove: invocationInput.autoApprove,
              ...(fullAccess && { fullAccess: true }),
            };
            const { models, efforts } = collectLegacyScopeCandidates(
              services.store.transcriptPath(sessionId), agent, record, config
            );
            const legacyScopes = [];
            for (const model of models) for (const effort of efforts) {
              legacyScopes.push({ scope: { ...scope, model, effort } });
              if (runtime && sourceHome !== home) legacyScopes.push({
                scope: { ...scope, home: sourceHome, model, effort }, migrate: runtime.migrate,
              });
            }
            if (runtime && sourceHome !== home) legacyScopes.push({
              scope: { ...scope, home: sourceHome }, migrate: runtime.migrate,
            });
            const protectedScopes = agent.unavailableSelection
              ? [scope, ...legacyScopes.map(candidate => candidate.scope)]
              : [];
            native = new NativeSessionLink(services.store, sessionId, agent.id, scope, {
              legacyScopes,
              protectedScopes,
              memoryProjectId: meta.projectId || null,
            });
            const hasFullPromptContext = Boolean(promptContext?.agent && Array.isArray(promptContext.agents));
            if (hasFullPromptContext) {
              const staticLookupRules = [
                services.traceStore ? traceInstructions([]) : "",
                recallInstructions(),
              ].filter(Boolean).join("\n");
              rulesPlan = native.planPromptRules(promptRulesHash({ ...promptContext, permissionMode }, staticLookupRules));
            }
            if (providerId === "codex" && native.cliSessionId) codexRooms.set(native.cliSessionId, sessionId);
          }
          let processPrompt = nextPrompt;
          let delivery;
          const hasFullPromptContext = Boolean(promptContext?.agent && Array.isArray(promptContext.agents));
          if (continuationPrompt && native.cliSessionId) {
            processPrompt = hasFullPromptContext
              ? [buildAgentPrompt({ ...promptContext, permissionMode, messages: [], maxMessages: 0,
                  continued: true, compactRules: true, extraLines: [continuationPrompt] }),
                compactTraceContext].filter(Boolean).join("\n")
              : continuationPrompt;
          } else if (!continuationPrompt && promptContext) {
            const continued = Boolean(native.cliSessionId && (native.lastMessageId || native.deliveredAhead.size));
            const history = native.lastMessageId ? readMessageRange(services.store.transcriptPath(sessionId), {
              afterId: native.lastMessageId, throughId, agentId: agent.id, allowEarlierSnapshot: true,
            }) : historyWindow;
            if (history === null) throw new Error(uiText("CLI 세션의 대화 연결 위치를 찾지 못했습니다."));
            delivery = native.planDelivery(history, promptContext.withheldMessageIds, rulesPlan);
            if (continued && hasFullPromptContext) {
              const compactRules = rulesPlan?.full === false;
              processPrompt = [buildAgentPrompt({ ...promptContext, permissionMode, messages: delivery.messages, maxMessages: Infinity, continued: true, compactRules }),
                promptContext.delegationNote, ...extraLines, compactRules ? compactTraceContext : traceContext].filter(Boolean).join("\n");
            }
          }
          const continuedInvocation = buildAgentInvocation({ ...invocationInput, cliSessionId: native.cliSessionId });
          if (!continuedInvocation.ok) throw new Error(continuedInvocation.error);
          const accountArgv = account?.argv || [];
          if (promptContext?.memorySnapshot?.fullReview && continuedInvocation.promptTransport === "argv"
            && processPrompt.length > MAX_ARGV_PROMPT_CHARS) {
            throw new Error(uiText("전체 기억이 AGY 명령줄 한도를 넘어요. AGY CLI를 1.5.0 이상으로 업데이트해 주세요."));
          }
          const nativeSessions = new Set();
          const resumedId = native.cliSessionId;
          const imagesBefore = runtime ? codexImageFiles(runtime.home, resumedId) : null;
          let linkError = null;
          let performedWork = false;
          const processRun = runAgentProcess({
            commandPath: record.commandPath,
            liveCodex: providerId === "codex",
            autoApprove: invocationInput.autoApprove,
            fullAccess,
            onCommandApproval,
            needsShell: record.needsShell,
            argv: runtime ? [...continuedInvocation.argv, ...accountArgv, ...(account ? FILE_AUTH_ARGS : []), ...runtime.argv]
              : [...continuedInvocation.argv, ...accountArgv],
            env: runtime?.env || (providerId === "claude" ? withRealPwshPath(env) : account?.env),
            prompt: processPrompt,
            promptTransport: continuedInvocation.promptTransport,
            createInputSession: continuedInvocation.createInputSession,
            cwd: continuedInvocation.cwd,
            outputFile,
            parseLine: createLineParser(providerId, (event) => {
              performedWork = true;
              if (!cancelled) delivery?.confirm();
              return onTrace(event);
            }, (cliSessionId) => {
              if (cancelled) return;
              if (nativeSessions.has(cliSessionId)) return;
              nativeSessions.add(cliSessionId);
              try { native.observe(cliSessionId); }
              catch (error) { linkError = error; }
              if (providerId === "codex") codexRooms.set(cliSessionId, sessionId);
              services.store.appendEvent(sessionId, {
                kind: "cli-session", providerId, agentId: agent.id, runId, cliSessionId,
                profileKey: config.profileKey || null,
                cwd: continuedInvocation.cwd,
                home,
              });
            }, { workspace: continuedInvocation.cwd }),
            onEvent: (event) => {
              if (!cancelled && ["delta", "commentary", "final"].includes(event?.kind)) delivery?.confirm();
              onEvent(event);
            },
            timeoutMs: options.timeoutMs,
            provider: providerId,
            runId,
          });
          const completion = processRun.promise.then((result) => {
            result = { ...result, sideEffectsPossible: performedWork };
            if (runtime && !cancelled && !result.cancelled) {
              if (resumedId) nativeSessions.add(resumedId);
              for (const id of nativeSessions) {
                for (const [file, fingerprint] of codexImageFiles(runtime.home, id)) {
                  if (imagesBefore.get(file) !== fingerprint) nativeImages.add(file);
                }
              }
            }
            if (linkError) return { ...result, ok: false, error: linkError.message };
            if (result.ok && !result.cancelled && !cancelled) delivery?.confirm();
            return result;
          }).finally(async () => {
            try { await runtime?.finish(); }
            finally { await account?.finish?.(); }
          });
          pendingProcesses.add(completion);
          completion.then(() => pendingProcesses.delete(completion), () => pendingProcesses.delete(completion));
          return {
            promise: completion, cancel: processRun.cancel,
            get canSteer() { return typeof processRun.steer === "function" && processRun.canSteer !== false; },
            steer: (...args) => processRun.steer?.(...args) ?? false,
          };
        },
      });
      return {
        promise: run.promise.then(async (result) => {
          if (!cancelled && !result.cancelled && (nativeImages.size || result.text?.includes("!["))) {
            const { attachments: images, text, skipped } = captureResponseImages({
              text: result.text,
              workspace: permissionMode === "chat" ? null : meta.workspace,
              nativeImages,
              attachmentsDir,
              sessionBytes: services.store.sessionAttachmentsSize(sessionId),
            });
            const imageOnlySuccess = images.length > 0 && result.exitCode === 0 && !result.text && !result.approvalRequired && !result.controlError;
            result = {
              ...result, text,
              ...(images.length ? { attachments: images } : {}),
              ...(skipped ? { skippedImages: skipped } : {}),
              ...(imageOnlySuccess ? { ok: true, status: "completed", error: undefined, diagnostics: undefined } : {}),
            };
          }
          if (!result.ok) return result;
          return {
            ...result,
            deliveries: invocation.deliveries,
            ...(invocation.fastMode ? { fastMode: true } : {}),
          };
        }),
        cancel: () => { cancelled = true; run.cancel(); },
        get canSteer() { return canDeliverDuringRun && run.canSteer; },
        async steer(message, memory) {
          if (!canDeliverDuringRun || cancelled || !["user", "agent"].includes(message?.authorType)) return false;
          const currentMeta = services.store.readMeta(sessionId);
          if (meta.projectId !== currentMeta?.projectId || (memory && !memoryScopeMatches(currentMeta, memory))) return false;
          const files = (message.attachments || []).map(file => ({ ...file, path: path.join(attachmentsDir, file.fileName) }));
          // An already running workspace CLI can receive inline text without
          // extending the attachment directory access it was granted at startup.
          const deliveryMode = providerId !== "codex" && !invocation.deliveries.some(item => item.method === "path")
            ? "chat" : permissionMode;
          const deliveries = buildDeliveries({ providerId, permissionMode: deliveryMode, attachments: files });
          const lines = attachmentContextLines({ attachments: files, deliveries, attachmentsDir });
          if (deliveries.some(item => item.method === "unsupported")) return false;
          const imagePaths = files.filter((_, index) => deliveries[index].method === "native-image").map(file => file.path);
          let excludeFromReplay = false;
          try {
            excludeFromReplay = await run.steer(steeringPrompt(message, promptContext.agents,
              [...lines, ...selectedSkillLines(sessionId, message.skills)], memory), { imagePaths });
            return excludeFromReplay;
          } catch (error) {
            excludeFromReplay = error?.code === "STEER_DELIVERY_UNKNOWN";
            throw error;
          } finally {
            if (excludeFromReplay) {
              try { native?.deliveredSeparately(message.id); }
              catch { emitEvent({ kind: "status", label: uiText("전달한 메시지의 대화 기록 저장 실패") }); }
            }
          }
        },
      };
    };
  }

  return {
    makeRunAgent,
  };
}

module.exports = { createChatRunService };
