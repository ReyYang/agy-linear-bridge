const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const MODEL_ID_SAFE_RE = /^[A-Za-z0-9._-]+$/;
const KNOWN_MODEL_PREFIX_RE =
  /^(?:claude-|gemini-|gpt-|o[134]-|sol-|deepseek-|qwen-|llama-|mistral-|antigravity-)/i;

/**
 * Friendly shorthands mapped to exact `agy models` IDs and family templates.
 */
const FIXED_MODEL_ALIASES = new Map([
  ["opus", "claude-opus-5-5-high"],
  ["claude-opus", "claude-opus-5-5-high"],
  ["opus-5.5", "claude-opus-5-5-high"],
  ["opus-low", "claude-opus-5-5-low"],
  ["opus-medium", "claude-opus-5-5-medium"],
  ["opus-high", "claude-opus-5-5-high"],
  ["sonnet", "claude-sonnet-5-5-high"],
  ["claude-sonnet", "claude-sonnet-5-5-high"],
  ["sonnet-5.5", "claude-sonnet-5-5-high"],
  ["sonnet-low", "claude-sonnet-5-5-low"],
  ["sonnet-medium", "claude-sonnet-5-5-medium"],
  ["sonnet-high", "claude-sonnet-5-5-high"],
  ["hydrogen", "gemini-4-hydrogen-high"],
  ["gemini-hydrogen", "gemini-4-hydrogen-high"],
  ["hydrogen-low", "gemini-4-hydrogen-low"],
  ["hydrogen-medium", "gemini-4-hydrogen-medium"],
  ["hydrogen-high", "gemini-4-hydrogen-high"],
  ["hydrogen-xhigh", "gemini-4-hydrogen-xhigh"],
  ["carbon", "gemini-4-carbon-high"],
  ["gemini-carbon", "gemini-4-carbon-high"],
  ["carbon-low", "gemini-4-carbon-low"],
  ["carbon-medium", "gemini-4-carbon-medium"],
  ["carbon-high", "gemini-4-carbon-high"],
  ["neon", "gemini-4-neon-high"],
  ["gemini-neon", "gemini-4-neon-high"],
  ["neon-low", "gemini-4-neon-low"],
  ["neon-medium", "gemini-4-neon-medium"],
  ["neon-high", "gemini-4-neon-high"],
  ["neon-xhigh", "gemini-4-neon-xhigh"],
  ["orchestrator", "gemini-pro-orchestrator"],
  ["orchestrator-carbon", "gemini-pro-orchestrator"],
  ["orchestrator-neon", "gemini-pro-orchestrator-neon"],
  ["orchestrator-argon", "gemini-pro-orchestrator-argon"],
]);

const FAMILY_EFFORT_BASES = new Map([
  ["opus", { base: "claude-opus-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["claude-opus", { base: "claude-opus-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["opus-5.5", { base: "claude-opus-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["sonnet", { base: "claude-sonnet-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["claude-sonnet", { base: "claude-sonnet-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["sonnet-5.5", { base: "claude-sonnet-5-5", efforts: new Set(["low", "medium", "high"]) }],
  ["hydrogen", { base: "gemini-4-hydrogen", efforts: new Set(["low", "medium", "high", "xhigh"]) }],
  ["gemini-hydrogen", { base: "gemini-4-hydrogen", efforts: new Set(["low", "medium", "high", "xhigh"]) }],
  ["carbon", { base: "gemini-4-carbon", efforts: new Set(["low", "medium", "high"]) }],
  ["gemini-carbon", { base: "gemini-4-carbon", efforts: new Set(["low", "medium", "high"]) }],
  ["neon", { base: "gemini-4-neon", efforts: new Set(["low", "medium", "high", "xhigh"]) }],
  ["gemini-neon", { base: "gemini-4-neon", efforts: new Set(["low", "medium", "high", "xhigh"]) }],
]);

const RESOLVED_FAMILY_EFFORTS = new Map();
for (const entry of FAMILY_EFFORT_BASES.values()) {
  RESOLVED_FAMILY_EFFORTS.set(entry.base.toLowerCase(), entry.efforts);
}

/**
 * Strip fenced code blocks, inline code spans, and markdown blockquotes so usage examples
 * or quoted replies inside issue bodies do not hijack routing.
 */
function stripFencedCode(raw) {
  return String(raw || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/^\s*>.*$/gm, " ");
}

/**
 * Normalize an effort value into one of `low|medium|high|xhigh|max`, or `""` if invalid.
 */
export function normalizeEffort(raw) {
  const val = String(raw || "")
    .trim()
    .toLowerCase();
  return VALID_EFFORTS.has(val) ? val : "";
}

/**
 * Return true only when `effort` is valid and `model` does not bake effort into its suffix.
 */
export function shouldPassEffortFlag(model, effort) {
  if (!normalizeEffort(effort)) {
    return false;
  }
  const cleanModel = String(model || "").trim();
  if (cleanModel && /-(?:low|medium|high|xhigh)$/i.test(cleanModel)) {
    return false;
  }
  return true;
}

function applyFamilyEffort(base, familyEfforts, requestedEffort, fallbackSuffix = "high") {
  if (requestedEffort && familyEfforts.has(requestedEffort)) {
    return { model: `${base}-${requestedEffort}`, effort: requestedEffort };
  }
  if (requestedEffort === "max") {
    const top = familyEfforts.has("xhigh") ? "xhigh" : "high";
    return { model: `${base}-${top}`, effort: top };
  }
  if (requestedEffort === "xhigh" && !familyEfforts.has("xhigh")) {
    return { model: `${base}-high`, effort: "high" };
  }
  return {
    model: `${base}-${fallbackSuffix}`,
    effort: fallbackSuffix,
  };
}

/**
 * Resolve a model shorthand alias or full model ID, applying `effort` to family shorthands when compatible.
 */
export function normalizeModelSpec(rawModel, rawEffort = "") {
  const effort = normalizeEffort(rawEffort);
  const spec = String(rawModel || "").trim();
  if (!spec) {
    return { model: "", effort };
  }

  const lowered = spec.toLowerCase();
  const family = FAMILY_EFFORT_BASES.get(lowered);
  if (family) {
    return applyFamilyEffort(family.base, family.efforts, effort, "high");
  }

  const fixed = FIXED_MODEL_ALIASES.get(lowered);
  if (fixed) {
    const fixedSuffix = fixed.match(/^(.+)-(low|medium|high|xhigh)$/i);
    if (fixedSuffix) {
      const base = fixedSuffix[1];
      const currentSuffix = fixedSuffix[2].toLowerCase();
      const familyEfforts = RESOLVED_FAMILY_EFFORTS.get(base.toLowerCase());
      if (familyEfforts) {
        return applyFamilyEffort(base, familyEfforts, effort, currentSuffix);
      }
      return {
        model: fixed,
        effort: effort || currentSuffix,
      };
    }
    return { model: fixed, effort };
  }

  if (!MODEL_ID_SAFE_RE.test(spec) || !KNOWN_MODEL_PREFIX_RE.test(spec)) {
    return { model: "", effort };
  }

  const suffixMatch = spec.match(/^(.+)-(low|medium|high|xhigh)$/i);
  if (suffixMatch) {
    const base = suffixMatch[1];
    const currentSuffix = suffixMatch[2].toLowerCase();
    const familyEfforts = RESOLVED_FAMILY_EFFORTS.get(base.toLowerCase());
    if (familyEfforts) {
      return applyFamilyEffort(base, familyEfforts, effort, currentSuffix);
    }
  }

  return { model: spec, effort };
}

const BRACKET_DIRECTIVE_RE = /(?<!\!)\[([^\]]{2,160})\](?![(\[])/g;
const SHORTHAND_EXEC_ALIASES = new Set([
  "mac",
  "local",
  "local-cli",
  "local_cli",
  "remote",
  "remote-agent",
  "agy-remote",
  "agyremote",
  "cloud",
  "ace",
  "local-bridge",
]);

function parseShorthandBracket(inside) {
  // Collapse whitespace around ':' or '=' so `exec: local` / `neon : high` stays a single token.
  const normalized = String(inside || "")
    .trim()
    .replace(/\s*([:=])\s*/g, "$1");
  if (!normalized) {
    return null;
  }
  const tokens = normalized
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0 || tokens.length > 6) {
    return null;
  }

  let rawModel = "";
  let rawEffort = "";
  let execution = "";
  let hasNonEffortToken = false;

  for (const token of tokens) {
    const lower = token.toLowerCase();

    const keyedModel = token.match(/^model[:=]([A-Za-z0-9._-]+)$/i);
    if (keyedModel?.[1] && normalizeModelSpec(keyedModel[1]).model) {
      if (!rawModel) rawModel = keyedModel[1];
      hasNonEffortToken = true;
      continue;
    }

    const keyedEffort = token.match(/^effort[:=](low|medium|high|xhigh|max)$/i);
    if (keyedEffort?.[1]) {
      if (!rawEffort) rawEffort = normalizeEffort(keyedEffort[1]);
      hasNonEffortToken = true;
      continue;
    }

    const keyedExec = token.match(/^(?:exec|execution)[:=]([A-Za-z0-9._-]+)$/i);
    if (keyedExec?.[1]) {
      const exec = normalizeExecutionSpec(keyedExec[1]);
      if (exec) {
        if (!execution) execution = exec;
        hasNonEffortToken = true;
        continue;
      }
      return null;
    }

    // Bare execution shorthand: [mac], [local], [remote], [cloud]
    if (SHORTHAND_EXEC_ALIASES.has(lower)) {
      const exec = normalizeExecutionSpec(lower);
      if (exec) {
        if (!execution) execution = exec;
        hasNonEffortToken = true;
        continue;
      }
    }

    // Model+effort shorthand: [neon:high], [opus:medium], [hydrogen:xhigh]
    const colonPair = token.match(/^([A-Za-z0-9._-]+)[:=](low|medium|high|xhigh|max)$/i);
    if (colonPair?.[1] && colonPair?.[2] && normalizeModelSpec(colonPair[1]).model) {
      if (!rawModel) rawModel = colonPair[1];
      if (!rawEffort) rawEffort = normalizeEffort(colonPair[2]);
      hasNonEffortToken = true;
      continue;
    }

    // Bare model shorthand: [opus], [sonnet], [neon], [neon-high], [gemini-4-neon-high]
    if (normalizeModelSpec(token).model) {
      if (!rawModel) rawModel = token;
      hasNonEffortToken = true;
      continue;
    }

    // Bare effort token (only valid when paired with a model/exec token in the same bracket)
    const bareEffort = normalizeEffort(lower);
    if (bareEffort) {
      if (!rawEffort) rawEffort = bareEffort;
      continue;
    }

    // Any unrecognized prose word disqualifies the entire bracket from shorthand parsing
    // so titles like "[Fix mac build]" or "[WIP local test]" never false-trigger.
    return null;
  }

  // Prevent bare priority brackets like "[high] Fix crash" from overriding reasoning effort.
  if (!hasNonEffortToken) {
    return null;
  }

  return { rawModel, rawEffort, execution };
}

function parseSingleTextDirectiveRaw(text) {
  const cleaned = stripFencedCode(text);
  if (!cleaned.trim()) {
    return { rawModel: "", rawEffort: "" };
  }

  let rawModel = "";
  let rawEffort = "";

  // Match bracketed directives:
  // - Explicit keyed: [model: opus], [model: opus] [effort: low], [model: hydrogen, effort: xhigh]
  // - Shorthand: [opus], [neon:high], [neon-high], [mac, neon:high]
  for (const match of cleaned.matchAll(BRACKET_DIRECTIVE_RE)) {
    const inside = match[1];
    if (!rawModel) {
      const modelPair = inside.match(
        /\bmodel\s*[:=]\s*([A-Za-z0-9._-]+)(?=$|\s|[,;.)\]])/i
      );
      if (modelPair?.[1] && normalizeModelSpec(modelPair[1]).model) {
        rawModel = modelPair[1];
      }
    }
    if (!rawEffort) {
      const effortPair = inside.match(/\beffort\s*[:=]\s*(low|medium|high|xhigh|max)\b/i);
      if (effortPair?.[1]) {
        rawEffort = effortPair[1];
      }
    }
    if (!rawModel || !rawEffort) {
      const short = parseShorthandBracket(inside);
      if (short) {
        if (!rawModel && short.rawModel) rawModel = short.rawModel;
        if (!rawEffort && short.rawEffort) rawEffort = short.rawEffort;
      }
    }
    if (rawModel && rawEffort) {
      break;
    }
  }

  // Fallback to CLI-style flags in comment text: `--model opus --effort medium`
  if (!rawModel) {
    const flagModel = cleaned.match(
      /(?:^|\s)--model(?:=|\s+)([A-Za-z0-9._-]+)(?=$|\s|[,;.)\]])/i
    );
    if (flagModel?.[1] && normalizeModelSpec(flagModel[1]).model) {
      rawModel = flagModel[1];
    }
  }
  if (!rawEffort) {
    const flagEffort = cleaned.match(
      /(?:^|\s)--effort(?:=|\s+)(low|medium|high|xhigh|max)\b/i
    );
    if (flagEffort?.[1]) {
      rawEffort = flagEffort[1];
    }
  }

  return { rawModel, rawEffort: normalizeEffort(rawEffort) };
}

function parseLabelDirectivesRaw(labels = []) {
  const rawLabelList = Array.isArray(labels)
    ? labels
    : Array.isArray(labels?.nodes)
      ? labels.nodes
      : [];
  const normalizedLabels = rawLabelList
    .map((l) => (typeof l === "string" ? l : l?.name || ""))
    .map((s) => s.trim())
    .filter(Boolean);

  let rawModel = "";
  let rawEffort = "";
  for (const label of normalizedLabels) {
    const mMatch = label.match(/^model\s*[:=]\s*([A-Za-z0-9._-]+)$/i);
    if (mMatch?.[1] && !rawModel && normalizeModelSpec(mMatch[1]).model) {
      rawModel = mMatch[1];
    }
    const eMatch = label.match(/^effort\s*[:=]\s*(low|medium|high|xhigh|max)$/i);
    if (eMatch?.[1] && !rawEffort) {
      rawEffort = normalizeEffort(eMatch[1]);
    }
  }
  return { rawModel, rawEffort };
}

function parseModelDirectiveDetailed({ texts = [], labels = [] } = {}) {
  let rawModel = "";
  let explicitEffort = "";
  let source = null;

  for (const text of texts) {
    const parsed = parseSingleTextDirectiveRaw(text);
    if (parsed.rawModel && !rawModel) {
      rawModel = parsed.rawModel;
      source = "directive";
    }
    if (parsed.rawEffort && !explicitEffort) {
      explicitEffort = parsed.rawEffort;
      source = source || "directive";
    }
    if (rawModel && explicitEffort) {
      break;
    }
  }

  if (!rawModel || !explicitEffort) {
    const fromLabels = parseLabelDirectivesRaw(labels);
    if (fromLabels.rawModel && !rawModel) {
      rawModel = fromLabels.rawModel;
      source = "label";
    }
    if (fromLabels.rawEffort && !explicitEffort) {
      explicitEffort = fromLabels.rawEffort;
      source = source || "label";
    }
  }

  const norm = normalizeModelSpec(rawModel, explicitEffort);
  return {
    model: norm.model,
    effort: norm.effort,
    explicitEffort,
    source: norm.model || norm.effort ? source : null,
  };
}

/**
 * Extract model and reasoning effort overrides from text blocks and Linear issue labels.
 */
export function parseModelDirective({ texts = [], labels = [] } = {}) {
  const { model, effort, source } = parseModelDirectiveDetailed({ texts, labels });
  return { model, effort, source };
}

/**
 * Resolve effective `--model` and `--effort` across inline directives, WORKFLOW.md, projects.json, and env defaults.
 */
export function resolveModelSelection({
  commentText = "",
  issueTitle = "",
  issueDescription = "",
  issueLabels = undefined,
  workflowFrontmatter = {},
  project = null,
  projectsConfig = null,
  launcherConfig = null,
  existingSession = null,
  isResume = false,
} = {}) {
  const commentDirective = parseModelDirectiveDetailed({ texts: [commentText] });
  if (commentDirective.model) {
    return {
      model: commentDirective.model,
      effort: commentDirective.effort,
      source: "comment",
    };
  }

  const hasLabelSnapshot = issueLabels !== undefined && issueLabels !== null;

  if (isResume) {
    const labelDirective = hasLabelSnapshot
      ? parseModelDirectiveDetailed({ labels: issueLabels })
      : { model: "", effort: "", explicitEffort: "", source: null };
    const prevLabelModel = String(existingSession?.resolvedLabelModel || "").trim();
    const prevLabelEffort = normalizeEffort(existingSession?.resolvedLabelEffort);
    const sessionFromComment = existingSession?.resolvedModelSource === "comment";
    const labelModelChanged = Boolean(
      hasLabelSnapshot && labelDirective.model && labelDirective.model !== prevLabelModel
    );
    const labelModelCleared = Boolean(
      hasLabelSnapshot && !labelDirective.model && prevLabelModel && !sessionFromComment
    );
    const labelEffortCleared = Boolean(
      hasLabelSnapshot && !labelDirective.explicitEffort && prevLabelEffort && !sessionFromComment
    );
    const labelModelUnsetButFresh = Boolean(
      hasLabelSnapshot && labelDirective.model && !prevLabelModel
    );

    const prevModel = String(existingSession?.resolvedModel || "").trim();
    const prevEffort = normalizeEffort(existingSession?.resolvedEffort);
    const cfgModel =
      (typeof project?.model === "string" && project.model.trim()) ||
      (typeof projectsConfig?.defaultModel === "string" && projectsConfig.defaultModel.trim()) ||
      (typeof launcherConfig?.defaultModel === "string" && launcherConfig.defaultModel.trim()) ||
      "";
    const cfgEffort =
      normalizeEffort(project?.effort) ||
      normalizeEffort(projectsConfig?.defaultEffort) ||
      normalizeEffort(launcherConfig?.defaultEffort);

    const labelEffortValue = labelDirective.explicitEffort || labelDirective.effort;
    const activeLabelEffort = labelModelCleared || labelEffortCleared
      ? ""
      : labelEffortValue && (labelEffortValue !== prevLabelEffort || !sessionFromComment)
        ? labelEffortValue
        : "";
    const resumeEffort =
      commentDirective.explicitEffort ||
      activeLabelEffort ||
      (labelModelCleared || labelEffortCleared ? cfgEffort : "") ||
      prevEffort ||
      cfgEffort;

    if (
      labelDirective.model &&
      (labelModelChanged || labelModelUnsetButFresh || !sessionFromComment)
    ) {
      const targetEffort =
        commentDirective.explicitEffort ||
        labelDirective.explicitEffort ||
        labelDirective.effort ||
        resumeEffort;
      const norm = normalizeModelSpec(labelDirective.model, targetEffort);
      return {
        model: norm.model,
        effort: norm.effort,
        source: "label",
      };
    }

    if (labelModelCleared) {
      if (cfgModel) {
        const norm = normalizeModelSpec(cfgModel, resumeEffort);
        return {
          model: norm.model,
          effort: norm.effort,
          source: "default",
        };
      }
      return { model: "", effort: resumeEffort, source: resumeEffort ? "effort-only" : null };
    }

    if (prevModel) {
      const norm = normalizeModelSpec(prevModel, resumeEffort);
      const source = commentDirective.explicitEffort
        ? "comment-effort+session"
        : activeLabelEffort && activeLabelEffort !== prevEffort
          ? "label-effort+session"
          : "session";
      return {
        model: norm.model,
        effort: norm.effort,
        source,
      };
    }
    if (cfgModel) {
      const norm = normalizeModelSpec(cfgModel, resumeEffort);
      return {
        model: norm.model,
        effort: norm.effort,
        source: "default",
      };
    }
    return { model: "", effort: resumeEffort, source: resumeEffort ? "effort-only" : null };
  }

  const issueDirective = parseModelDirectiveDetailed({
    texts: [issueTitle, issueDescription],
    labels: issueLabels || [],
  });

  const fmModelRaw =
    typeof workflowFrontmatter?.model === "string" ? workflowFrontmatter.model.trim() : "";
  const fmEffortRaw =
    typeof workflowFrontmatter?.effort === "string" ? workflowFrontmatter.effort.trim() : "";

  const projModelRaw = typeof project?.model === "string" ? project.model.trim() : "";
  const projEffortRaw = typeof project?.effort === "string" ? project.effort.trim() : "";

  const cfgDefaultModelRaw =
    typeof projectsConfig?.defaultModel === "string" ? projectsConfig.defaultModel.trim() : "";
  const cfgDefaultEffortRaw =
    typeof projectsConfig?.defaultEffort === "string" ? projectsConfig.defaultEffort.trim() : "";

  const envDefaultModelRaw =
    typeof launcherConfig?.defaultModel === "string" ? launcherConfig.defaultModel.trim() : "";
  const envDefaultEffortRaw =
    typeof launcherConfig?.defaultEffort === "string" ? launcherConfig.defaultEffort.trim() : "";

  const chosenEffort =
    commentDirective.explicitEffort ||
    issueDirective.explicitEffort ||
    normalizeEffort(fmEffortRaw) ||
    normalizeEffort(projEffortRaw) ||
    normalizeEffort(cfgDefaultEffortRaw) ||
    normalizeEffort(envDefaultEffortRaw) ||
    issueDirective.effort;

  const candidates = [
    { raw: issueDirective.model, source: issueDirective.source || "issue" },
    { raw: fmModelRaw, source: "workflow" },
    { raw: projModelRaw, source: "project" },
    { raw: cfgDefaultModelRaw, source: "projects-default" },
    { raw: envDefaultModelRaw, source: "env-default" },
  ];

  for (const cand of candidates) {
    if (cand.raw) {
      const norm = normalizeModelSpec(cand.raw, chosenEffort);
      if (norm.model) {
        return {
          model: norm.model,
          effort: norm.effort,
          source: cand.source,
        };
      }
    }
  }

  return {
    model: "",
    effort: chosenEffort,
    source: chosenEffort ? "effort-only" : null,
  };
}

const REMOTE_EXEC_ALIASES = new Set([
  "remote",
  "remote-agent",
  "agy-remote",
  "agyremote",
  "ace",
  "cloud",
]);
const LOCAL_CLI_EXEC_ALIASES = new Set([
  "local-cli",
  "local_cli",
  "cli",
  "local",
  "mac",
  "mac-cli",
  "agy-cli",
]);
const LOCAL_BRIDGE_EXEC_ALIASES = new Set(["local-bridge"]);

/**
 * Normalize an execution mode alias from user directives or Linear labels.
 */
export function normalizeExecutionSpec(raw) {
  const lowered = String(raw || "")
    .trim()
    .toLowerCase();
  if (!lowered) {
    return "";
  }
  if (REMOTE_EXEC_ALIASES.has(lowered)) {
    return "remote";
  }
  if (LOCAL_CLI_EXEC_ALIASES.has(lowered)) {
    return "local-cli";
  }
  if (LOCAL_BRIDGE_EXEC_ALIASES.has(lowered)) {
    return "local";
  }
  return "";
}

function normalizeConfigExecution(raw) {
  const lowered = String(raw || "")
    .trim()
    .toLowerCase();
  if (lowered === "local" || lowered === "local-cli" || lowered === "remote") {
    return lowered;
  }
  return normalizeExecutionSpec(lowered);
}

function parseSingleExecutionTextDirective(text) {
  const cleaned = stripFencedCode(text);
  if (!cleaned.trim()) {
    return "";
  }

  for (const match of cleaned.matchAll(BRACKET_DIRECTIVE_RE)) {
    const inside = match[1];
    const execPair = inside.match(/\b(?:exec|execution)\s*[:=]\s*([A-Za-z0-9._-]+)\b/i);
    if (execPair?.[1]) {
      const normalized = normalizeExecutionSpec(execPair[1]);
      if (normalized) {
        return normalized;
      }
    }
    const short = parseShorthandBracket(inside);
    if (short?.execution) {
      return short.execution;
    }
  }

  const flagMatch = cleaned.match(/(?:^|\s)--(?:exec|execution)(?:=|\s+)([A-Za-z0-9._-]+)\b/i);
  if (flagMatch?.[1]) {
    const normalized = normalizeExecutionSpec(flagMatch[1]);
    if (normalized) {
      return normalized;
    }
  }

  if (/(?:^|\s)--remote-agent(?:\s|$)/i.test(cleaned)) {
    return "remote";
  }

  return "";
}

/**
 * Extract execution mode overrides (`local-cli` vs `remote`) from text directives and Linear labels.
 */
export function parseExecutionDirective({ texts = [], labels = [] } = {}) {
  for (const text of texts) {
    const exec = parseSingleExecutionTextDirective(text);
    if (exec) {
      return { execution: exec, source: "directive" };
    }
  }

  const rawLabelList = Array.isArray(labels)
    ? labels
    : Array.isArray(labels?.nodes)
      ? labels.nodes
      : [];
  const normalizedLabels = rawLabelList
    .map((l) => (typeof l === "string" ? l : l?.name || ""))
    .map((s) => s.trim())
    .filter(Boolean);

  for (const label of normalizedLabels) {
    const match = label.match(/^(?:exec|execution)\s*[:=]\s*([A-Za-z0-9._-]+)$/i);
    if (match?.[1]) {
      const exec = normalizeExecutionSpec(match[1]);
      if (exec) {
        return { execution: exec, source: "label" };
      }
    }
  }

  return { execution: "", source: null };
}

/**
 * Resolve effective execution mode across comment directives, issue text/labels, WORKFLOW.md, and config defaults.
 */
export function resolveExecutionSelection({
  commentText = "",
  issueTitle = "",
  issueDescription = "",
  issueLabels = [],
  workflowFrontmatter = {},
  project = null,
  projectsConfig = null,
} = {}) {
  const commentDirective = parseExecutionDirective({ texts: [commentText] });
  if (commentDirective.execution) {
    return { execution: commentDirective.execution, source: "comment" };
  }

  const issueTextDirective = parseExecutionDirective({
    texts: [issueTitle, issueDescription],
  });
  if (issueTextDirective.execution) {
    return { execution: issueTextDirective.execution, source: "issue" };
  }

  const labelDirective = parseExecutionDirective({ labels: issueLabels });
  if (labelDirective.execution) {
    return { execution: labelDirective.execution, source: "label" };
  }

  const candidates = [
    { raw: workflowFrontmatter?.execution, source: "workflow" },
    { raw: project?.execution, source: "project" },
    { raw: projectsConfig?.defaultExecution, source: "projects-default" },
  ];
  for (const cand of candidates) {
    const normalized = normalizeConfigExecution(cand.raw);
    if (normalized) {
      return { execution: normalized, source: cand.source };
    }
  }

  return { execution: "remote", source: "fallback" };
}
