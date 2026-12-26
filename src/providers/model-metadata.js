const defaultMetadata = require("./model-metadata.json");

const flattenCache = new WeakMap();

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeText(value, maxLength = 120) {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function sanitizeNonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function sanitizeModelEntry(entry) {
  if (!isPlainObject(entry)) return null;
  const out = {};
  if (typeof entry.tier === "string") {
    const tier = sanitizeText(entry.tier, 32);
    if (tier) out.tier = tier;
  }
  if (typeof entry.summary === "string") {
    const summary = sanitizeText(entry.summary, 60);
    if (summary) out.summary = summary;
  }
  if (typeof entry.notes === "string") {
    const notes = sanitizeText(entry.notes, 160);
    if (notes) out.notes = notes;
  }
  for (const field of ["inputPer1m", "outputPer1m", "cachedInputPer1m", "contextTokens", "longContextThreshold"]) {
    const num = sanitizeNonNegativeNumber(entry[field]);
    if (num !== undefined) out[field] = num;
  }
  if (Array.isArray(entry.thinkingLevels)) {
    out.thinkingLevels = entry.thinkingLevels.filter((v) => typeof v === "string").map((v) => sanitizeText(v, 16)).filter(Boolean);
  }
  if (Array.isArray(entry.plans)) {
    out.plans = entry.plans.filter((v) => typeof v === "string").map((v) => sanitizeText(v, 32)).filter(Boolean);
  }
  if (Array.isArray(entry.aliases)) {
    out.aliases = entry.aliases.filter((v) => typeof v === "string").map((v) => sanitizeText(v, 64)).filter(Boolean);
  }
  return out;
}

function flattenModels(catalog) {
  if (!isPlainObject(catalog)) return new Map();
  if (flattenCache.has(catalog)) return flattenCache.get(catalog);
  const flat = new Map();
  const models = isPlainObject(catalog.models) ? catalog.models : {};
  for (const [vendor, group] of Object.entries(models)) {
    if (!isPlainObject(group)) continue;
    for (const [modelId, meta] of Object.entries(group)) {
      if (!isPlainObject(meta)) continue;
      const entry = { id: modelId, vendor, ...meta };
      flat.set(modelId, entry);
      if (Array.isArray(meta.aliases)) {
        for (const alias of meta.aliases) {
          if (typeof alias === "string" && alias && !flat.has(alias)) {
            flat.set(alias, entry);
          }
        }
      }
    }
  }
  flattenCache.set(catalog, flat);
  return flat;
}

function normalizeModelId(modelId) {
  if (typeof modelId !== "string") return "";
  return modelId
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[()]/g, "")
    .replace(/-+(minimal|low|medium|high|xhigh)$/i, "");
}

function mergeRoutingRules(baseRules, overrideRules) {
  const map = new Map();
  for (const rule of Array.isArray(baseRules) ? baseRules : []) {
    if (isPlainObject(rule) && typeof rule.id === "string" && rule.id) {
      map.set(rule.id, { id: sanitizeText(rule.id, 64), rule: sanitizeText(rule.rule, 240) });
    }
  }
  for (const rule of Array.isArray(overrideRules) ? overrideRules : []) {
    if (isPlainObject(rule) && typeof rule.id === "string" && rule.id) {
      const id = sanitizeText(rule.id, 64);
      const text = sanitizeText(rule.rule, 240);
      if (id && text) map.set(id, { id, rule: text });
    }
  }
  return [...map.values()];
}

function mergeModelMetadata(base = defaultMetadata, override = null) {
  const safeBase = isPlainObject(base) ? base : defaultMetadata;
  if (!isPlainObject(override)) return safeBase;

  const baseDate = typeof safeBase.updatedAt === "string" ? Date.parse(safeBase.updatedAt) : NaN;
  const overrideDate = typeof override.updatedAt === "string" ? Date.parse(override.updatedAt) : NaN;
  if (Number.isFinite(baseDate) && Number.isFinite(overrideDate) && overrideDate < baseDate) {
    return safeBase;
  }

  const mergedModels = {};
  const baseModels = isPlainObject(safeBase.models) ? safeBase.models : {};
  const overrideModels = isPlainObject(override.models) ? override.models : {};
  for (const vendor of new Set([...Object.keys(baseModels), ...Object.keys(overrideModels)])) {
    const baseGroup = isPlainObject(baseModels[vendor]) ? baseModels[vendor] : {};
    const overrideGroup = isPlainObject(overrideModels[vendor]) ? overrideModels[vendor] : {};
    mergedModels[vendor] = { ...baseGroup };
    for (const [id, rawEntry] of Object.entries(overrideGroup)) {
      const sanitized = sanitizeModelEntry(rawEntry);
      if (!sanitized) continue;
      mergedModels[vendor][id] = { ...(mergedModels[vendor][id] || {}), ...sanitized };
    }
  }
  return {
    schemaVersion: Number.isInteger(override.schemaVersion) && override.schemaVersion > 0
      ? override.schemaVersion
      : (safeBase.schemaVersion ?? 1),
    updatedAt: typeof override.updatedAt === "string" && Number.isFinite(overrideDate)
      ? sanitizeText(override.updatedAt, 32)
      : safeBase.updatedAt || null,
    unit: typeof override.unit === "string" ? sanitizeText(override.unit, 40) : safeBase.unit || "USD per 1M tokens",
    roles: { ...(isPlainObject(safeBase.roles) ? safeBase.roles : {}), ...(isPlainObject(override.roles) ? override.roles : {}) },
    models: mergedModels,
    routingRules: mergeRoutingRules(safeBase.routingRules, override.routingRules),
  };
}

function resolveModelMetadata(modelId, catalog = defaultMetadata) {
  if (!modelId || modelId === "default" || typeof modelId !== "string") return null;
  const flat = flattenModels(catalog);
  if (flat.has(modelId)) return flat.get(modelId);
  const normalized = normalizeModelId(modelId);
  if (!normalized) return null;
  for (const [id, entry] of flat.entries()) {
    if (normalizeModelId(id) === normalized) return entry;
  }
  return null;
}

function formatPrice(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? `$${value}` : null;
}

function formatModelHint(modelId, catalog = defaultMetadata) {
  const meta = resolveModelMetadata(modelId, catalog);
  if (!meta) return "";
  const parts = [];
  if (meta.tier) parts.push(sanitizeText(meta.tier, 32));
  const input = formatPrice(meta.inputPer1m);
  const output = formatPrice(meta.outputPer1m);
  if (input && output) parts.push(`in ${input} / out ${output} per 1M`);
  const desc = sanitizeText(meta.summary || meta.notes, 60);
  if (desc) parts.push(desc);
  return parts.join(", ");
}

function attachModelMetadata(rows, catalog = defaultMetadata) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const metadata = resolveModelMetadata(row?.id, catalog);
    return metadata ? { ...row, metadata } : row;
  });
}

function isMetadataStale(catalog = defaultMetadata, maxAgeDays = 30, now = Date.now()) {
  const raw = catalog?.updatedAt;
  if (typeof raw !== "string") return true;
  const updatedMs = Date.parse(raw);
  if (!Number.isFinite(updatedMs)) return true;
  const ageDays = (now - updatedMs) / (1000 * 60 * 60 * 24);
  return ageDays > maxAgeDays;
}

module.exports = {
  defaultMetadata,
  normalizeModelId,
  mergeModelMetadata,
  resolveModelMetadata,
  formatModelHint,
  attachModelMetadata,
  isMetadataStale,
};
