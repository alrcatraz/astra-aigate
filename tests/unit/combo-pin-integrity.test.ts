import assert from "node:assert/strict";
import { test } from "node:test";
import {
  pinIsDurablyUnhealthy,
  tryPinnedModelDispatch,
} from "../../open-sse/services/combo/dispatchPrelude.ts";
import { resolveComboTargets } from "../../open-sse/services/combo/comboStructure.ts";

async function dispatch(ids: string[], pinnedModel = "pin-test", allowlists?: string[][]) {
  const combo = {
    name: "test-combo",
    models: ids.map((connectionId, i) => ({
      kind: "model" as const,
      id: `step-${i}`,
      model: "pin-test",
      connectionId,
      ...(allowlists && { allowedConnectionIds: allowlists[i] }),
    })),
  };
  const calls: unknown[] = [];
  const response = Response.json({ choices: [{ message: { content: "ok" } }] });
  const result = await tryPinnedModelDispatch({
    combo,
    allCombos: [combo],
    body: {},
    config: {},
    pinnedModel,
    clientRequestedStream: false,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    async handleSingleModelWithTimeout(_, model, target) {
      calls.push({ model, target });
      return response;
    },
  });
  return { calls, result, response, combo };
}

test("pin forwards the resolved step and its connection", async () => {
  const { calls, result, response, combo } = await dispatch(["account-a"]);
  const [target] = resolveComboTargets(combo, [combo]);
  assert.equal(target.connectionId, "account-a");
  assert.deepEqual(calls, [{ model: "pin-test", target: { ...target, modelPinned: true } }]);
  assert.equal(result, response);
});

test("same model on different connections falls through without dispatch", async () => {
  const { calls, result } = await dispatch(["account-a", "account-b"]);
  assert.deepEqual(calls, []);
  assert.equal(result, null);
});

test("stale model falls through without dispatch", async () => {
  const { calls, result } = await dispatch(["account-a"], "removed");
  assert.deepEqual(calls, []);
  assert.equal(result, null);
});

test("pin tolerates brief cooldowns but not an open circuit", () => {
  const connections = [{ rateLimitedUntil: new Date(1000).toISOString() }];
  assert.equal(pinIsDurablyUnhealthy("CLOSED", connections, 0, { graceMs: 2000 }), false);
  assert.equal(pinIsDurablyUnhealthy("OPEN", connections, 0), true);
});

test("a model-only pin cannot choose between different step allowlists", async () => {
  const { calls, result } = await dispatch(["", ""], "pin-test", [["a"], ["b"]]);
  assert.deepEqual(calls, []);
  assert.equal(result, null);
});
