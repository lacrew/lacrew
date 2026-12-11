import assert from "node:assert/strict";
import { test } from "node:test";
import { withIntentIdForVerdict } from "./proposeOutput.js";

test("an ALLOW opened no intent, so the router's placeholder 0 is not printed", () => {
  const out = withIntentIdForVerdict({ intentId: "0", verdict: "ALLOW", txHash: "0xabc" });
  assert.deepEqual(out, { intentId: null, verdict: "ALLOW", txHash: "0xabc" });
});

test("an ESCALATE keeps the id the contract assigned", () => {
  const out = withIntentIdForVerdict({ intentId: "1", verdict: "ESCALATE", txHash: "0xabc" });
  assert.equal(out.intentId, "1");
});
