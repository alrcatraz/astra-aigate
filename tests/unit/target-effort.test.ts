import assert from "node:assert/strict";
import test from "node:test";
import { normalizeTargetEffort } from "../../open-sse/services/targetEffort.ts";

const target = "gpt-6.3-astra";

test("chat: normalize minimal only for the selected attempt", () => {
  const body = Object.freeze({ model: "combo", messages: [], reasoning_effort: "minimal" });
  assert.deepEqual(normalizeTargetEffort(body, target), { ...body, reasoning_effort: "low" });
  assert.equal(normalizeTargetEffort(body, "gpt-6.3"), body);
});

test("Responses: retain summary without changing the fallback input", () => {
  const reasoning = Object.freeze({ effort: "minimal", summary: "auto" });
  const body = Object.freeze({ model: target, input: "hello", reasoning });
  assert.deepEqual(normalizeTargetEffort(body, target), {
    ...body,
    reasoning: { effort: "low", summary: "auto" },
  });
  assert.equal(normalizeTargetEffort(body, `${target}-mini`), body);
});

test("leave explicit non-minimal and absent efforts alone", () => {
  for (const effort of ["none", "low", "medium", "high", "xhigh"]) {
    const body = { reasoning_effort: effort, reasoning: { effort } };
    assert.equal(normalizeTargetEffort(body, target), body);
  }
  const body = { reasoning: { summary: "auto" } };
  assert.equal(normalizeTargetEffort(body, target), body);
});

for (const model of [
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.3-astra",
]) {
  test(model + ": normalise only minimal in both request formats", () => {
    assert.equal(
      normalizeTargetEffort({ reasoning_effort: "minimal" }, model).reasoning_effort,
      "low"
    );
    assert.equal(
      normalizeTargetEffort({ reasoning: { effort: "minimal" } }, "openai/" + model).reasoning
        .effort,
      "low"
    );
    for (const effort of ["none", "low", "medium", "high", "xhigh", "max"]) {
      const body = { reasoning_effort: effort, reasoning: { effort } };
      assert.equal(normalizeTargetEffort(body, model), body);
    }
  });
}
test("leave legacy models, unknown variants and unrelated providers alone", () => {
  const body = { reasoning_effort: "minimal" };
  for (const model of [
    "gpt-5",
    "gpt-5-mini",
    "gpt-6.1-sol-preview",
    "gpt-6.9-astra",
    "other/gpt-6-sol",
    "deepseek-v4.1-flash",
  ])
    assert.equal(normalizeTargetEffort(body, model), body);
});
