import test from "node:test";
import assert from "node:assert/strict";
import { estimateTokens } from "../../../open-sse/services/contextManager.ts";
import {
  calibratedPromptTokenEstimate,
  recordSessionPromptTokens,
  clearSessionTokenCalibration,
} from "../../../open-sse/services/compression/sessionTokenCalibration.ts";

// Adaptive-budget calibration: the flat chars/4 heuristic underestimated CJK-heavy
// prompts 2-3x, so the escalation ladder stopped early and the 256K budget was not
// enforced (observed 2026-11: estimate said fit, actual prompt 568K). Two layers:
// 1. script-aware heuristic (CJK ≈ 1 token/char, latin ≈ 4 chars/token);
// 2. measured feedback — the provider's real prompt tokens for the session's last
//    turn override the heuristic entirely (agent loops share the whole prefix).

test("CJK text estimates at ~1 token per character, not chars/4", () => {
  const hanzi = "测".repeat(400);
  const est = estimateTokens(hanzi);
  assert.ok(est >= 380 && est <= 420, `expected ~400, got ${est}`);
});

test("latin text keeps the chars/4 baseline", () => {
  const est = estimateTokens("a".repeat(400));
  assert.equal(est, 100);
});

test("mixed content counts each script by its own ratio", () => {
  const est = estimateTokens("测".repeat(400) + "a".repeat(400));
  assert.ok(est >= 480 && est <= 520, `expected ~500, got ${est}`);
});

test("structured (object) path is script-aware too", () => {
  const body = { messages: [{ role: "user", content: "测".repeat(400) }] };
  const est = estimateTokens(body);
  assert.ok(est >= 380 && est <= 430, `expected ~400, got ${est}`);
});

test("measured prompt tokens override the heuristic for the same session", () => {
  clearSessionTokenCalibration();
  recordSessionPromptTokens("session-A", 500_000);
  const result = calibratedPromptTokenEstimate("session-A", 1_000);
  assert.equal(result.tokens, 500_000);
  assert.equal(result.measured, true);
});

test("cold session falls back to the heuristic estimate", () => {
  clearSessionTokenCalibration();
  const result = calibratedPromptTokenEstimate("session-B", 1_234);
  assert.equal(result.tokens, 1_234);
  assert.equal(result.measured, false);
});

test("clearSessionTokenCalibration drops all bindings", () => {
  recordSessionPromptTokens("session-C", 42_000);
  clearSessionTokenCalibration();
  const result = calibratedPromptTokenEstimate("session-C", 7);
  assert.equal(result.tokens, 7);
  assert.equal(result.measured, false);
});
