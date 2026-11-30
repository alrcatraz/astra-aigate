/**
 * Regression: reactive context compaction must keep the SENT prompt a stable
 * prefix across turns, otherwise an upstream prompt cache (DeepSeek/OpenAI
 * automatic prefix caching, `cache_control` breakpoints) never hits.
 *
 * The old `purifyHistory` used `nonSystem.slice(-keep)` — a sliding window whose
 * first element advanced by one every appended message, and it stamped a marker
 * line containing a per-turn dropped-count. Both forced a full cache miss on
 * every request. These tests pin the fixed contract:
 *   1. the previous turn's output is a byte-prefix of the next turn's output;
 *   2. the compaction marker carries no per-turn number.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-anchored-purify-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;

const { compressContext } = await import("../../../open-sse/services/contextManager.ts");
const core = await import("../../../src/lib/db/core.ts");

test.after(async () => {
  await core.resetDbInstanceDrained();
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

type Msg = Record<string, unknown>;

/** ~500 estimated tokens per message (≈2000 ASCII chars / 4). */
function body(text: string): string {
  return "x".repeat(2000) + " " + text;
}

function conversation(turns: number): Msg[] {
  const messages: Msg[] = [{ role: "system", content: "You are a careful agent." }];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ role: "user", content: body(`question ${i}`) });
    messages.push({ role: "assistant", content: body(`answer ${i}`) });
  }
  return messages;
}

const MARKER = "[Context compressed: earlier messages removed to fit context window]";

test("anchored compaction: the sent prompt is a byte-prefix of the previous turn's", async () => {
  // 20 turns → 40 non-system messages ≈ 20k tokens vs a 17k target budget, so
  // purifyHistory runs. The drop boundary then sits mid-bucket, leaving room for
  // several appended turns before it has to advance.
  let messages = conversation(20);

  const first = await compressContext({ model: "anchor-test", messages }, { maxTokens: 20000 });
  assert.equal(first.compressed, true);
  const baseline = first.body!.messages as Msg[];

  // Marker must be present and carry no per-turn number (a number would rewrite
  // this line every request and invalidate everything after it).
  const marker = baseline.find((m) => m.role === "system" && m.content === MARKER);
  assert.ok(marker, "expected the stable compaction marker");
  assert.ok(
    !baseline.some(
      (m) => typeof m.content === "string" && /Context compressed: \d+/.test(m.content)
    ),
    "marker must not embed a dropped-message count"
  );

  let previous = baseline;
  for (let turn = 0; turn < 3; turn += 1) {
    messages = [
      ...messages,
      { role: "user", content: body(`follow-up ${turn}`) },
      { role: "assistant", content: body(`reply ${turn}`) },
    ];
    const next = await compressContext({ model: "anchor-test", messages }, { maxTokens: 20000 });
    assert.equal(next.compressed, true);
    const current = next.body!.messages as Msg[];

    // The prompt must still be under budget…
    assert.ok(current.length < messages.length, "expected head messages to be dropped");

    // …and the previous prompt must be an exact prefix of it, so the provider can
    // reuse its cached prefix instead of re-reading the whole conversation.
    assert.ok(current.length >= previous.length);
    assert.deepEqual(
      current.slice(0, previous.length),
      previous,
      `turn ${turn}: sent prompt must begin with the previous turn's prompt (cacheable prefix)`
    );
    previous = current;
  }
});
