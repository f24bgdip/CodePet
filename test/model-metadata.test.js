const test = require("node:test");
const assert = require("node:assert/strict");
const {
  defaultMetadata,
  mergeModelMetadata,
  resolveModelMetadata,
  formatModelHint,
  attachModelMetadata,
  isMetadataStale,
} = require("../src/providers/model-metadata");
const { buildAgentPrompt } = require("../src/chat/chat-prompt");

test("resolveModelMetadata resolves exact and effort-suffixed IDs and avoids false matches", () => {
  const exact = resolveModelMetadata("gemini-4-carbon");
  assert.equal(exact?.tier, "frontier");
  assert.equal(exact?.inputPer1m, 4);

  const suffixed = resolveModelMetadata("gemini-helium-low");
  assert.equal(suffixed?.id, "gemini-helium");
  assert.equal(suffixed?.tier, "worker");

  assert.equal(resolveModelMetadata("gemini-helium-lite"), null);
  assert.equal(resolveModelMetadata("gpt-6-luna-x"), null);
  assert.equal(resolveModelMetadata("default"), null);
  assert.equal(resolveModelMetadata("unknown-future-model-99"), null);
  assert.equal(resolveModelMetadata(null), null);
});

test("mergeModelMetadata sanitizes overrides, merges routingRules by id, and rejects older updatedAt", () => {
  const merged = mergeModelMetadata(defaultMetadata, {
    updatedAt: "2027-01-02",
    models: {
      google: {
        "gemini-3.8-flash": {
          inputPer1m: 1.5,
          outputPer1m: -5,
          notes: "line1\nline2",
        },
        "bad-price": {
          inputPer1m: "abc",
          tier: "test",
        },
      },
    },
    routingRules: [{ id: "custom_rule", rule: "Use luna for bulk triage" }],
  });
  assert.equal(merged.updatedAt, "2027-01-02");
  const flash = resolveModelMetadata("gemini-3.8-flash", merged);
  assert.equal(flash?.inputPer1m, 1.5);
  assert.equal(flash?.outputPer1m, 3.75);
  assert.equal(flash?.notes, "line1 line2");
  assert.equal(resolveModelMetadata("bad-price", merged)?.inputPer1m, undefined);
  assert.ok(merged.routingRules.some((r) => r.id === "avoid_overkill"));
  assert.ok(merged.routingRules.some((r) => r.id === "custom_rule"));

  const staleIgnored = mergeModelMetadata(merged, {
    updatedAt: "2026-01-01",
    models: { google: { "gemini-3.8-flash": { inputPer1m: 99 } } },
  });
  assert.equal(resolveModelMetadata("gemini-3.8-flash", staleIgnored)?.inputPer1m, 1.5);
});

test("attachModelMetadata attaches metadata only for known models", () => {
  const rows = attachModelMetadata([
    { id: "gpt-6-luna", label: "GPT-6 Luna", efforts: [] },
    { id: "custom-local-model", label: "Local", efforts: [] },
  ]);
  assert.equal(rows[0].metadata?.tier, "ultra_low");
  assert.equal(rows[1].metadata, undefined);
});

test("formatModelHint and isMetadataStale return concise outputs", () => {
  const hint = formatModelHint("gpt-6.2-sol");
  assert.match(hint, /coding/);
  assert.match(hint, /in \$2 \/ out \$10 per 1M/);
  assert.equal(formatModelHint("unknown-model"), "");

  assert.equal(isMetadataStale({ updatedAt: "2026-12-25" }, 30, Date.parse("2026-12-26")), false);
  assert.equal(isMetadataStale({ updatedAt: "2026-10-01" }, 30, Date.parse("2026-12-26")), true);
  assert.equal(isMetadataStale({}, 30), true);
});

test("buildAgentPrompt includes model hints only for registered models", () => {
  const prompt = buildAgentPrompt({
    agent: { id: "member-agy", name: "Agy", providerId: "agy", model: "gemini-helium-low" },
    agents: [
      { id: "member-agy", name: "Agy", providerId: "agy", model: "gemini-helium-low" },
      { id: "member-codex", name: "Chappie", providerId: "codex", model: "gpt-6-luna" },
      { id: "member-unknown", name: "Unknown", providerId: "local", model: "my-local" },
    ],
    messages: [{ id: "m1", authorType: "user", text: "hi" }],
  });
  assert.match(prompt, /모델 참고\(분담·비용 판단용\):/);
  assert.match(prompt, /gemini-helium-low.*worker/);
  assert.match(prompt, /gpt-6-luna.*ultra_low/);
  assert.doesNotMatch(prompt, /my-local:/);
});
