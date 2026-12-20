import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import ts from "typescript";

// Exercise the same pure functions used by App and OnboardingView. TypeScript
// is already a project dependency; no browser, Tauri runtime or test package is needed.
const sourceUrl = new URL("../src/lib/setup.ts", import.meta.url);
const source = readFileSync(sourceUrl, "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const mod = { exports: {} };
new Function("exports", "module", "require", compiled)(mod.exports, mod, createRequire(sourceUrl));
const {
  hasMeetingConnection,
  isCloudConnection,
  shouldOpenSetup,
  restoreSetupProgress,
  canAdvanceSetup,
} = mod.exports;

const config = (url, api_key = "") => ({ url, api_key, workspace: "default" });
const cases = [
  ["new install placeholder", () => hasMeetingConnection(config("http://127.0.0.1:8040/")), false],
  ["explicitly saved localhost", () => hasMeetingConnection(config("http://127.0.0.1:8040/"), true), true],
  ["new localhost alias", () => hasMeetingConnection(config("http://localhost:8040")), false],
  ["missing config", () => hasMeetingConnection(null), false],
  ["malformed saved address", () => hasMeetingConnection(config("not-a-url"), true), false],
  ["non-web address", () => hasMeetingConnection(config("javascript:alert(1)"), true), false],
  ["self hosted", () => hasMeetingConnection(config("https://own-server.example")), true],
  ["paired cloud", () => isCloudConnection(config("https://api.lavox.cloud", "test-token")), true],
  ["cloud token missing", () => isCloudConnection(config("https://api.lavox.cloud")), false],
  ["lookalike cloud domain", () => isCloudConnection(config("https://api.lavox.cloud.attacker.example", "test-token")), false],
  ["insecure cloud origin", () => isCloudConnection(config("http://api.lavox.cloud", "test-token")), false],
  ["new user enters setup", () => shouldOpenSetup(null, false, false, false), true],
  ["existing model bypasses setup", () => shouldOpenSetup(null, true, false, false), false],
  ["existing server bypasses setup", () => shouldOpenSetup(null, false, true, false), false],
  ["existing recordings bypass setup", () => shouldOpenSetup(null, false, false, true), false],
  ["dismissed setup does not trap user", () => shouldOpenSetup("dismissed", false, false, false), false],
  ["completed setup does not reopen", () => shouldOpenSetup("complete", true, true, true), false],
  ["interrupted setup resumes", () => shouldOpenSetup("in-progress", true, false, false), true],
  ["empty progress", () => restoreSetupProgress(null, false, false), { path: "dictation", step: 0 }],
  ["damaged progress", () => restoreSetupProgress("{", false, false), { path: "dictation", step: 0 }],
  ["out of range step", () => restoreSetupProgress('{"path":"dictation","step":9}', true, false), { path: "dictation", step: 0 }],
  ["unknown path", () => restoreSetupProgress('{"path":"other","step":2}', true, false), { path: "dictation", step: 0 }],
  ["model removed before resume", () => restoreSetupProgress('{"path":"dictation","step":3}', false, false), { path: "dictation", step: 2 }],
  ["downloaded model survives restart", () => restoreSetupProgress('{"path":"dictation","step":3}', true, false), { path: "dictation", step: 3 }],
  ["meeting config removed", () => restoreSetupProgress('{"path":"meeting","step":3}', false, false), { path: "meeting", step: 2 }],
  ["saved meeting connection survives restart", () => restoreSetupProgress('{"path":"meeting","step":3}', false, true), { path: "meeting", step: 3 }],
  ["welcome does not require download", () => canAdvanceSetup(0, "dictation", false, false, false), true],
  ["permissions can be reviewed later", () => canAdvanceSetup(1, "dictation", false, false, false), true],
  ["dictation download gates first try", () => canAdvanceSetup(2, "dictation", false, true, false), false],
  ["download complete unlocks first try", () => canAdvanceSetup(2, "dictation", true, false, false), true],
  ["meeting requires explicit connection", () => canAdvanceSetup(2, "meeting", true, false, false), false],
  ["paired meeting needs no local model", () => canAdvanceSetup(2, "meeting", false, true, false), true],
  ["recording prevents navigation", () => canAdvanceSetup(1, "dictation", true, true, true), false],
];

for (const [name, actual, expected] of cases) {
  test(name, () => assert.deepEqual(actual(), expected));
}
