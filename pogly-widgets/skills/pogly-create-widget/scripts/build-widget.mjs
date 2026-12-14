#!/usr/bin/env node
// Compile a Pogly widget from section files into the import JSON, validating as it goes.
//
// Usage: node build-widget.mjs <dir> [--out <file>]
//   <dir> contains meta.json (required) and any of: header.html, body.html, style.css, script.js
//   Missing section files compile as empty strings. Writes <dir>/widget.json (or --out).
//
// meta.json: { widgetName, widgetWidth, widgetHeight, variables: [...],
//              chatIntegration?, chatChannel?, chatEvents?,
//              kickIntegration?, kickChannel?, kickEvents?,
//              streamerBotIntegration?, streamerBotHost?, streamerBotPort?,
//              streamerBotAuthEnabled?, streamerBotAuthKey?, scriptModule?,
//              storageAcknowledged? (build-only: the user acknowledged per-browser storage; stripped) }
// Variable objects use the same properties as the export format (variableName, variableType, ...).
// The output follows Pogly's own export: variables before the integration fields, a multiselect's
// selection as a real string array, and the integration fields only for enabled integrations.
//
// Exit 0 on success (warnings allowed), 1 on errors. Fix errors and rerun; judge warnings.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith("--"));
const outIdx = args.indexOf("--out");
if (!dir) {
  console.error("usage: node build-widget.mjs <dir> [--out <file>]");
  process.exit(1);
}
const outPath = outIdx !== -1 ? args[outIdx + 1] : join(dir, "widget.json");

const errors = [];
const warnings = [];
const notes = [];

const readSection = (name) => {
  const p = join(dir, name);
  if (!existsSync(p)) return "";
  return readFileSync(p, "utf8").replace(/\r\n/g, "\n").replace(/\n+$/, "");
};

let meta;
try {
  meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
} catch (e) {
  console.error(`ERROR meta.json: ${e.message}`);
  process.exit(1);
}

const header = readSection("header.html");
const body = readSection("body.html");
const style = readSection("style.css");
const script = readSection("script.js");
const allCode = { header, body, style, script };

// ---- meta ----
const KNOWN_META = new Set([
  "widgetName", "widgetWidth", "widgetHeight", "variables",
  "chatIntegration", "chatChannel", "chatEvents",
  "kickIntegration", "kickChannel", "kickEvents",
  "streamerBotIntegration", "streamerBotHost", "streamerBotPort",
  "streamerBotAuthEnabled", "streamerBotAuthKey", "scriptModule",
  "storageAcknowledged",
]);
for (const k of Object.keys(meta)) {
  if (!KNOWN_META.has(k)) warnings.push(`meta.json: unknown key "${k}" (typo?)`);
}
if (!meta.widgetName || typeof meta.widgetName !== "string") errors.push("widgetName must be a non-empty string");
for (const k of ["widgetWidth", "widgetHeight"]) {
  if (typeof meta[k] !== "number" || !(meta[k] > 0)) errors.push(`${k} must be a positive number (not a string)`);
  else if (!Number.isInteger(meta[k]) || meta[k] > 4096) warnings.push(`${k} ${meta[k]}: expected a whole number of pixels up to 4096 (the marketplace review flags anything else)`);
}
for (const k of ["chatIntegration", "kickIntegration", "streamerBotIntegration", "streamerBotAuthEnabled", "scriptModule"]) {
  if (meta[k] !== undefined && typeof meta[k] !== "boolean") errors.push(`${k} must be a boolean`);
}
const variables = Array.isArray(meta.variables) ? meta.variables : (errors.push("variables must be an array"), []);

// ---- variables ----
const TYPE_NAMES = {
  1: "string", 2: "boolean", 3: "toggle", 4: "color", 5: "media", 6: "button",
  7: "slider", 8: "dropdown", 9: "datetime", 10: "counter", 11: "list", 12: "multiselect",
};
const RESERVED = new Set(["is_overlay", "widget_width", "widget_height", "channel_name", "platform"]);
const DATE_FORMATS = new Set(["raw", "iso", "unix", "unix_ms", "date", "time", "locale"]);
const LIST_FORMATS = new Set(["json", "csv", "lines"]);
const VAR_PROPS = new Set([
  "variableName", "variableType", "variableValue", "variableLive", "variableHideInDetails", "variableDescription",
  "variableMin", "variableMax", "variableStep", "variableSteps", "variableOptions",
  "variableDateFormat", "variableListFormat",
]);
const seenNames = new Set();
let anyLive = false;

for (const v of variables) {
  const n = v.variableName;
  const label = `variable "${n ?? "?"}"`;
  if (typeof n !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) errors.push(`${label}: variableName must match [A-Za-z_][A-Za-z0-9_]*`);
  if (RESERVED.has(n)) errors.push(`${label}: reserved name (auto-provided by the compiler)`);
  if (seenNames.has(n)) errors.push(`${label}: duplicate name`);
  seenNames.add(n);
  // variablePulse is Pogly's runtime press counter for buttons, never authored config.
  if (v.variablePulse !== undefined) { delete v.variablePulse; notes.push(`${label}: removed variablePulse (a runtime counter Pogly maintains itself)`); }
  for (const k of Object.keys(v)) if (!VAR_PROPS.has(k)) warnings.push(`${label}: unknown property "${k}"`);
  for (const k of ["variableLive", "variableHideInDetails"]) {
    if (v[k] !== undefined && typeof v[k] !== "boolean") errors.push(`${label}: ${k} must be a boolean`);
  }
  if (v.variableDescription !== undefined && typeof v.variableDescription !== "string") errors.push(`${label}: variableDescription must be a string`);

  const t = v.variableType;
  if (!Number.isInteger(t) || t < 1 || t > 12) { errors.push(`${label}: variableType must be an integer 1..12`); continue; }
  const tn = `type ${t} (${TYPE_NAMES[t]})`;

  // value typing: booleans for 2/3, a real string array for 12 (what Pogly's export writes), a
  // JSON array string for 11, strings for everything else
  if (t === 2 || t === 3) {
    if (v.variableValue === "true" || v.variableValue === "false") {
      v.variableValue = v.variableValue === "true";
      notes.push(`${label}: coerced variableValue to a real boolean`);
    }
    if (typeof v.variableValue !== "boolean") errors.push(`${label}: variableValue must be a boolean for ${tn}`);
  } else if (t === 11 || t === 12) {
    let arr = v.variableValue;
    if (typeof arr === "string") {
      try { arr = arr.trim() === "" ? [] : JSON.parse(arr); } catch { arr = null; }
    }
    if (!Array.isArray(arr) || arr.some((x) => typeof x !== "string")) {
      errors.push(`${label}: variableValue must be an array of strings for ${tn}`);
    } else if (t === 12) {
      if (!Array.isArray(v.variableValue)) notes.push(`${label}: converted variableValue to a real string array (multiselect export format)`);
      v.variableValue = arr;
    } else {
      if (Array.isArray(v.variableValue)) notes.push(`${label}: converted variableValue to a JSON array string (list export format)`);
      v.variableValue = JSON.stringify(arr);
    }
  } else if (typeof v.variableValue === "number") {
    v.variableValue = String(v.variableValue);
    notes.push(`${label}: coerced numeric variableValue to a string`);
  } else if (typeof v.variableValue !== "string") {
    errors.push(`${label}: variableValue must be a string for ${tn}`);
  }

  // live rules
  if (v.variableLive === true) {
    if (t === 3 || t === 5) errors.push(`${label}: ${tn} can never be live`);
    else anyLive = true;
  }
  if (t === 6) {
    if (v.variableLive !== true) { v.variableLive = true; notes.push(`${label}: buttons are always live, set variableLive true`); }
    anyLive = true;
  }
  if ((t === 7 || t === 10 || t === 12) && v.variableLive !== true) {
    warnings.push(`${label}: ${tn} is expected to be live; set variableLive true unless a restart on change is intended`);
  }
  // The details panel lists only toggles, live variables and counters; hiding anything else is a no-op.
  if (v.variableHideInDetails === true && !(t === 3 || t === 6 || t === 10 || v.variableLive === true)) {
    warnings.push(`${label}: variableHideInDetails has no effect, the details panel only lists toggles, counters and live variables`);
  }

  // type-specific shape
  if (t === 4 && typeof v.variableValue === "string" && !/^#[0-9a-fA-F]{3,8}$/.test(v.variableValue)) {
    warnings.push(`${label}: color default "${v.variableValue}" is not a hex code`);
  }
  if (t === 5 && typeof v.variableValue === "string" && v.variableValue.length > 50000) {
    warnings.push(`${label}: media default is ${Math.round(v.variableValue.length / 1024)} KB; an embedded data URI eats into the 200,000-char marketplace cap, prefer "" and let the user pick it`);
  }
  if (t === 7) {
    for (const k of ["variableMin", "variableMax", "variableStep"]) {
      if (v[k] !== undefined && typeof v[k] !== "number") errors.push(`${label}: ${k} must be a number`);
    }
    const min = v.variableMin ?? 0, max = v.variableMax ?? 100, step = v.variableStep ?? 1, val = Number(v.variableValue);
    if (typeof min === "number" && typeof max === "number" && min >= max) errors.push(`${label}: variableMin must be below variableMax`);
    if (typeof step === "number" && !(step > 0)) errors.push(`${label}: variableStep must be above 0`);
    if (v.variableValue !== "" && Number.isFinite(val) && (val < min || val > max)) errors.push(`${label}: default ${val} is outside ${min}..${max}`);
  }
  if (t === 10) {
    if (v.variableStep !== undefined) warnings.push(`${label}: counters ignore variableStep (use variableSteps)`);
    if (v.variableSteps !== undefined && (!Array.isArray(v.variableSteps) || !v.variableSteps.length || v.variableSteps.some((s) => typeof s !== "number" || s === 0))) {
      errors.push(`${label}: variableSteps must be a non-empty array of signed non-zero numbers`);
    }
  }
  if ((t === 7 || t === 10) && typeof v.variableValue === "string" && v.variableValue !== "" && !Number.isFinite(Number(v.variableValue))) {
    errors.push(`${label}: default value "${v.variableValue}" is not numeric`);
  }
  if (t === 8 || t === 12) {
    if (!Array.isArray(v.variableOptions) || !v.variableOptions.length || v.variableOptions.some((o) => typeof o !== "string")) {
      errors.push(`${label}: variableOptions must be a non-empty array of strings`);
    }
  }
  if (t === 8 && Array.isArray(v.variableOptions) && v.variableValue && !v.variableOptions.includes(v.variableValue)) {
    warnings.push(`${label}: default "${v.variableValue}" is not one of the options`);
  }
  if (t === 12 && Array.isArray(v.variableValue) && Array.isArray(v.variableOptions)) {
    for (const x of v.variableValue) if (!v.variableOptions.includes(x)) warnings.push(`${label}: default tick "${x}" is not one of the options`);
    // Pogly keeps the selection in the authored option order whatever the click order.
    v.variableValue = v.variableOptions.filter((o) => v.variableValue.includes(o));
  }
  if ((t === 11 || t === 12) && v.variableListFormat !== undefined && !LIST_FORMATS.has(v.variableListFormat)) {
    errors.push(`${label}: bad variableListFormat`);
  }
  if (t === 9) {
    if (v.variableDateFormat !== undefined && !DATE_FORMATS.has(v.variableDateFormat)) errors.push(`${label}: bad variableDateFormat`);
    if (typeof v.variableValue === "string" && v.variableValue !== "" && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v.variableValue)) {
      warnings.push(`${label}: default should be a datetime-local string like 2026-06-27T14:30`);
    }
  }
  const inapplicable = {
    variableMin: [7, 10], variableMax: [7, 10], variableStep: [7, 10], variableSteps: [10],
    variableOptions: [8, 12], variableDateFormat: [9], variableListFormat: [11, 12],
  };
  for (const [prop, types] of Object.entries(inapplicable)) {
    if (v[prop] !== undefined && !types.includes(t)) warnings.push(`${label}: ${prop} does not apply to type ${t}`);
  }
}

// ---- code scans ----
const scan = (re, msg, sections = ["header", "body", "style", "script"], sink = errors) => {
  for (const s of sections) if (re.test(allCode[s])) sink.push(`${s}: ${msg}`);
};

scan(/\beval\s*\(/, "eval() is a hard refusal");
scan(/new\s+Function\b/, "new Function is a hard refusal");
scan(/(?<![\w$.])(alert|confirm|prompt)\s*\(/, "dialogs (alert/confirm/prompt) freeze OBS browser sources", ["script", "header"]);
scan(/\bwindow\s*\.\s*(parent|top|opener)\b/, "parent frame access is a hard refusal");
scan(/\bdocument\.domain\b|\bframeElement\b/, "frame isolation escape is a hard refusal");
scan(/(?<![\w$.])window\.open\s*\(/, "window.open is a hard refusal");
scan(/\bdocument\.cookie\b/, "cookies break determinism and are a security finding");
scan(/while\s*\(\s*(true|1)\s*\)|for\s*\(\s*;\s*;\s*\)/, "unbounded loop");
scan(/\bdocument\.write\s*\(/, "document.write is a hard refusal");
scan(/<a\b[^>]*\bdownload\b/i, "download links are a hard refusal", ["body", "header"]);
scan(/addEventListener\s*\(\s*["'`]message["'`]/, "do not add your own message listener; the compiler injects one and calls onLiveVariableUpdate", ["script"]);
scan(/\.(innerHTML|outerHTML)\s*[+]?=[^;\n]*\{[A-Za-z_]/, "variable value flows into innerHTML (unsanitised)", ["script"]);
scan(/insertAdjacentHTML\s*\([^)]*\{[A-Za-z_]/, "variable value flows into insertAdjacentHTML (unsanitised)", ["script"]);
scan(/(?<![\w$.])import\s*\(/, "dynamic import() is a hard refusal", ["script", "header", "body"]);

// ---- module scripts ----
// scriptModule compiles the script tab to <script type="module">; without it a static import is a
// SyntaxError that kills the whole script.
const STATIC_IMPORT = /(?:^|[\n;])\s*import\s+(?:[\w$*{}\s,]+\s+from\s*)?["'`]/;
if (meta.scriptModule === true) {
  if (!STATIC_IMPORT.test(script) && !/\bawait\b/.test(script)) warnings.push("scriptModule is on but the script has no import or top-level await; a classic script is the default");
  for (const m of script.matchAll(/\bimport\s*\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    warnings.push(`script: write "import { ${m[1]} }" with spaces; {${m[1]}} is placeholder syntax and gets substituted if a variable of that name exists`);
  }
} else if (STATIC_IMPORT.test(script)) {
  errors.push('script: static import needs "scriptModule": true in meta.json (or load the library as a pinned <script src> in the header)');
}

// npm CDNs serve whatever a bare or ranged version resolves to today, so the code can change
// after the user imports (or a reviewer approves) the widget. Same pattern the marketplace review uses.
for (const s of ["header", "script", "style", "body"]) {
  for (const m of allCode[s].matchAll(/(?:https?:)?\/\/(?:(?:cdn|fastly)\.jsdelivr\.net\/npm\/|unpkg\.com\/|esm\.sh\/(?:v\d+\/)?|esm\.run\/|cdn\.skypack\.dev\/|ga\.jspm\.io\/npm:)((?:@[^/@"'`\s]+\/)?[^/@"'`\s>)?]+)(@[^/"'`\s>)?]+)?/gi)) {
    const version = m[2]?.slice(1) ?? "";
    if (!/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version)) errors.push(`${s}: "${m[0]}" is not pinned to an exact x.y.z version`);
  }
}

// ---- browser storage (acknowledged use only) ----
// The iframe is same-origin with the host app, so storage is the installer's storage (session
// tokens, settings, other widgets' keys). Allowed only once the user acknowledged that stored
// state lives per browser, and then only through get/set/removeItem on literal keys this widget
// itself writes; anything that enumerates or wipes storage stays a hard refusal.
const STORAGE_CODE = [script, header, body].filter((s) => /\b(?:localStorage|sessionStorage)\b/.test(s)).join("\n");
if (STORAGE_CODE) {
  if (meta.storageAcknowledged !== true) {
    errors.push('browser storage used without "storageAcknowledged": true in meta.json; set it only when the user explicitly acknowledged that stored state lives per browser (breaks determinism) and asked to proceed, otherwise persist with a counter (10) or list (11) variable');
  } else {
    const HOST_KEY = /^(?:stdb|oidc\.|pogly|widgetIDE|settings$|streamPreviewSettings$|TenorAPIKey$|twitchIdToken$|debuglogger$|layoutCollapsed$|layersCollapsed$|Accept_)/i;
    const calls = [...STORAGE_CODE.matchAll(/\b(?:localStorage|sessionStorage)\s*\.\s*(getItem|setItem|removeItem)\s*\(\s*(["'`])([^"'`]*)\2/g)].map((m) => ({ op: m[1], key: m[3] }));
    const setKeys = new Set(calls.filter((c) => c.op === "setItem").map((c) => c.key));
    for (const key of new Set(calls.map((c) => c.key))) {
      if (key.includes("${")) errors.push(`storage key \`${key}\` is built at runtime; keys must be plain string literals so ownership can be checked`);
      else if (HOST_KEY.test(key)) errors.push(`storage key "${key}" looks like one of the host app's own keys; prefix keys with the widget name`);
      else if (!setKeys.has(key)) errors.push(`storage key "${key}" is read or removed but never written by this widget; only keys the widget itself sets may be touched`);
    }
    if (/\b(?:localStorage|sessionStorage)\s*\.\s*(?:getItem|setItem|removeItem)\s*\(\s*(?!["'`])/.test(STORAGE_CODE)) {
      errors.push("storage keys must be string literals so ownership can be checked");
    }
    if (
      /\b(?:localStorage|sessionStorage)\s*(?:\.\s*(?!getItem\b|setItem\b|removeItem\b)[\w$]+|\[)/.test(STORAGE_CODE) ||
      /(?:Object\.\w+|JSON\.stringify)\s*\(\s*(?:localStorage|sessionStorage)\b|\bin\s+(?:localStorage|sessionStorage)\b|\.\.\.\s*(?:localStorage|sessionStorage)\b/.test(STORAGE_CODE)
    ) {
      errors.push("storage may only be used through getItem/setItem/removeItem with literal keys; key(), length, clear(), property or bracket access, Object.keys, for...in, JSON.stringify and spread enumerate or wipe the host's storage");
    }
    notes.push("storage acknowledged: stored values live per browser (the overlay and each editor can differ); restate that caveat in the reply's Notes");
  }
}

// The broadcaster is never a mod on either platform (no mod tag / no moderator badge), so a
// widget gating controls on isMod alone silently ignores the streamer's own commands.
if (/\.isMod\b/.test(script) && !/isBroadcaster|["'`]broadcaster["'`]/.test(script)) {
  warnings.push("script: gates on isMod with no isBroadcaster check; the broadcaster is not a mod on Twitch or Kick, use data.isBroadcaster || data.isMod (both platforms carry it)");
}

if (/Math\.random\s*\(/.test(script)) {
  (script.includes("justinfan") ? notes : warnings).push(
    "script: Math.random() found; acceptable only for an IRC justinfan nick, never for anything that renders"
  );
}

// network destinations
const ALLOWED_WS = ["wss://irc-ws.chat.twitch.tv", "wss://ws-us2.pusher.com/app/34bf7a0ff419a2a775b9"];
for (const m of script.matchAll(/new\s+WebSocket\s*\(\s*(["'`])([^"'`]*)\1/g)) {
  const url = m[2];
  if (!ALLOWED_WS.some((a) => url.startsWith(a))) errors.push(`script: WebSocket to "${url}" is not an allowed public chat API`);
}
if (/new\s+WebSocket\s*\(\s*[^"'`]/.test(script)) warnings.push("script: WebSocket with a non-literal URL; the host must be a fixed allowed public chat API");
const KNOWN_HOSTS = [
  "api.open-meteo.com", "geocoding-api.open-meteo.com", "kick.com",
  "fonts.googleapis.com", "fonts.gstatic.com", "cdn.jsdelivr.net", "cdnjs.cloudflare.com", "unpkg.com", "esm.sh",
];
for (const m of (script + "\n" + header).matchAll(/https?:\/\/([^\/"'`\s]*)/g)) {
  const host = m[1];
  if (host.includes("{")) { errors.push(`fetch/URL host built from a variable ("${m[0]}"): hosts must be fixed and well-known`); continue; }
  if (!KNOWN_HOSTS.includes(host)) warnings.push(`external host "${host}": confirm it is a well-known public CORS-enabled API or CDN`);
}
if (/new\s+WebSocket/.test(script) && !/beforeunload/.test(script)) {
  warnings.push("script: WebSocket without a beforeunload close handler");
}
const timerCount = (script.match(/\bset(?:Interval|Timeout)\s*\(/g) || []).length;
if (timerCount > 4) warnings.push(`script: ${timerCount} timer creations; keep to a fixed, small number`);

// live handler wiring
const hasLiveHandler = /function\s+onLiveVariableUpdate\b|onLiveVariableUpdate\s*=/.test(script);
if (anyLive && !hasLiveHandler) errors.push("live variables declared but script does not define onLiveVariableUpdate");
if (!anyLive && hasLiveHandler) warnings.push("onLiveVariableUpdate defined but no variable is live; it will never fire");

// placeholder usage
const placeholders = new Set();
for (const s of Object.values(allCode)) {
  for (const m of s.matchAll(/(?<!\$)\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) placeholders.add(m[1]);
}
for (const v of variables) {
  if (!v.variableName || placeholders.has(v.variableName)) continue;
  // an unreferenced toggle is the idiomatic "flip to restart" pattern, and a button's
  // value usually only matters as the live press signal, so neither warrants a warning
  if (v.variableType === 3) notes.push(`variable "${v.variableName}" is unreferenced: assuming it is a restart toggle`);
  else if (v.variableType === 6) notes.push(`variable "${v.variableName}" is unreferenced: button presses arrive via onLiveVariableUpdate`);
  else warnings.push(`variable "${v.variableName}" is never referenced as {${v.variableName}} in any section`);
}
for (const p of placeholders) {
  if (!seenNames.has(p) && !RESERVED.has(p)) {
    warnings.push(`{${p}} looks like a variable placeholder but is not declared (ignore if it is JS destructuring or an object literal)`);
  }
}

// ---- integrations ----
// Twitch and Kick chat share the same field/callback architecture, so one loop validates both.
const CHAT_PLATFORMS = [
  {
    label: "chat", prefix: "onTwitch",
    enabledKey: "chatIntegration", channelKey: "chatChannel", eventsKey: "chatEvents",
    channelRule: "a lowercase Twitch login without a # prefix",
    events: {
      message: "onTwitchMessage", sub: "onTwitchSub", raid: "onTwitchRaid", unraid: "onTwitchUnraid",
      badgeUpgrade: "onTwitchBadgeUpgrade", viewerMilestone: "onTwitchViewerMilestone", sharedChatNotice: "onTwitchSharedChatNotice",
    },
  },
  {
    label: "kick", prefix: "onKick",
    enabledKey: "kickIntegration", channelKey: "kickChannel", eventsKey: "kickEvents",
    channelRule: "a lowercase Kick channel slug without a # prefix",
    events: {
      message: "onKickMessage", sub: "onKickSub", giftedSubs: "onKickGiftedSubs", host: "onKickHost",
      messageDeleted: "onKickMessageDeleted", userBanned: "onKickUserBanned", userUnbanned: "onKickUserUnbanned",
      pinnedMessageCreated: "onKickPinnedMessageCreated", pinnedMessageDeleted: "onKickPinnedMessageDeleted",
      pollUpdate: "onKickPollUpdate", pollDelete: "onKickPollDelete",
    },
  },
];
// The injected listeners look callbacks up by name, so they must be top-level declarations.
const definedCallbacks = new Set([...script.matchAll(/(?:function\s+|(?:const|let|var)\s+)(onTwitch\w+|onKick\w+|onStreamerBot\w+)\b/g)].map((m) => m[1]));
const integration = {}; // the fields written to the import JSON, in Pogly's export order
for (const p of CHAT_PLATFORMS) {
  if (meta[p.enabledKey] === true) {
    // omitted channel = the host follows the overlay's configured channel (the normal case)
    if (meta[p.channelKey] === "") { delete meta[p.channelKey]; notes.push(`empty ${p.channelKey} removed: the host follows the overlay's configured channel`); }
    if (meta[p.channelKey] !== undefined) {
      if (typeof meta[p.channelKey] !== "string" || meta[p.channelKey] !== meta[p.channelKey].toLowerCase() || meta[p.channelKey].startsWith("#")) {
        errors.push(`${p.channelKey} must be ${p.channelRule}`);
      } else {
        warnings.push(`${p.channelKey} "${meta[p.channelKey]}" pins the widget to that specific channel; omit it to follow the overlay's configured channel (a multi-streamer sets the second platform's override in the integrations tab themselves)`);
      }
    }
    const events = meta[p.eventsKey] === undefined ? ["message"] : meta[p.eventsKey];
    if (!Array.isArray(events)) errors.push(`${p.eventsKey} must be an array`);
    else {
      for (const ev of events) {
        if (!p.events[ev]) { errors.push(`unknown ${p.label} event "${ev}"`); continue; }
        if (!definedCallbacks.has(p.events[ev])) errors.push(`${p.label} event "${ev}" selected but script does not define ${p.events[ev]}`);
      }
      for (const cb of definedCallbacks) {
        const ev = Object.entries(p.events).find(([, c]) => c === cb)?.[0];
        if (ev && !events.includes(ev)) warnings.push(`${cb} defined but event "${ev}" is not in ${p.eventsKey}; it will never fire`);
      }
      // Pogly's export always writes the event list (catalog order) when the integration is on.
      integration[p.enabledKey] = true;
      integration[p.eventsKey] = Object.keys(p.events).filter((ev) => events.includes(ev));
      if (meta[p.channelKey] !== undefined) integration[p.channelKey] = meta[p.channelKey];
    }
  } else {
    for (const cb of definedCallbacks) {
      if (cb.startsWith(p.prefix)) errors.push(`${cb} defined but ${p.enabledKey} is not enabled; it will never fire`);
    }
    for (const k of [p.channelKey, p.eventsKey]) {
      if (meta[k] !== undefined) warnings.push(`${k} dropped: ${p.enabledKey} is not enabled`);
    }
  }
}
if (meta.streamerBotIntegration === true) {
  if (meta.streamerBotHost !== undefined && meta.streamerBotHost !== "127.0.0.1") errors.push("streamerBotHost is locked to 127.0.0.1");
  if (meta.streamerBotPort !== undefined && !(Number.isInteger(meta.streamerBotPort) && meta.streamerBotPort > 0 && meta.streamerBotPort < 65536)) errors.push("streamerBotPort must be a port number");
  if (meta.streamerBotAuthEnabled === true && typeof meta.streamerBotAuthKey !== "string") errors.push("streamerBotAuthEnabled needs a streamerBotAuthKey string");
  if (!definedCallbacks.has("onStreamerBotEvent")) warnings.push("streamerBotIntegration enabled but onStreamerBotEvent is not defined");
  if (meta.streamerBotAuthKey && meta.streamerBotAuthEnabled !== true) warnings.push("streamerBotAuthKey dropped: streamerBotAuthEnabled is not true");
  if (/_sbClient\s*\.\s*on\s*\(/.test(script)) errors.push("do not call _sbClient.on(...); filter inside onStreamerBotEvent");
  if (/new\s+StreamerbotClient/.test(script)) errors.push("do not construct StreamerbotClient; _sbClient is injected");
  integration.streamerBotIntegration = true;
  integration.streamerBotHost = "127.0.0.1";
  integration.streamerBotPort = meta.streamerBotPort ?? 8080;
  if (meta.streamerBotAuthEnabled === true) {
    integration.streamerBotAuthEnabled = true;
    integration.streamerBotAuthKey = meta.streamerBotAuthKey;
    notes.push("streamer.bot auth key is stored in plain text in the import JSON (and stripped on marketplace publish); tell the user not to share it");
  }
} else {
  for (const cb of definedCallbacks) {
    if (cb.startsWith("onStreamerBot")) errors.push(`${cb} defined but streamerBotIntegration is not enabled; it will never fire`);
  }
  for (const k of ["streamerBotHost", "streamerBotPort", "streamerBotAuthEnabled", "streamerBotAuthKey"]) {
    if (meta[k] !== undefined) warnings.push(`${k} dropped: streamerBotIntegration is not enabled`);
  }
}
if (meta.scriptModule === true) integration.scriptModule = true;

// ---- assemble (same key order as Pogly's export) ----
const out = {
  widgetName: meta.widgetName,
  widgetWidth: meta.widgetWidth,
  widgetHeight: meta.widgetHeight,
  headerTag: header,
  bodyTag: body,
  styleTag: style,
  scriptTag: script,
  variables: variables.map((v) => {
    const clean = {};
    for (const k of VAR_PROPS) if (v[k] !== undefined) clean[k] = v[k];
    return clean;
  }),
  ...integration,
};

// The import tab runs unescape() on the pasted text before JSON.parse, so a literal "%60" (say
// `s%60` in a modulo) would turn into a backtick. Every % that unescape would decode is written
// as the JSON escape % instead, which unescape leaves alone and JSON.parse turns back into %.
const raw = JSON.stringify(out);
const json = raw.replace(/%(?=[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4})/g, "\\u0025");
if (json !== raw) notes.push("escaped %XX sequences as \\u0025 so the import tab's unescape() cannot decode them");
if (JSON.stringify(JSON.parse(unescape(json))) !== raw) errors.push("internal: the import JSON does not survive the import tab's unescape() + JSON.parse round trip");
if (json.length > 200000) warnings.push(`import JSON is ${json.length} chars: it still imports, but the marketplace rejects submissions over 200,000 chars`);
// Chat rendering breaks on very large pasted blocks; SKILL.md switches to file delivery there.
if (json.length > 20000) notes.push(`import JSON is ${json.length} chars: too large to paste into chat, deliver widget.json as a file (SKILL.md output rules)`);

for (const e of errors) console.log(`ERROR   ${e}`);
for (const w of warnings) console.log(`WARNING ${w}`);
for (const n of notes) console.log(`note    ${n}`);
if (errors.length) {
  console.log(`\nFAILED: ${errors.length} error(s). Nothing written.`);
  process.exit(1);
}
writeFileSync(outPath, json);
console.log(`\nOK: wrote ${outPath} (${json.length} chars, ${variables.length} variables${anyLive ? ", live" : ""})`);
