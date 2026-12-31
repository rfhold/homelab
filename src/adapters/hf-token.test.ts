import { strict as assert } from "node:assert";
import { test } from "node:test";
import { requireHfToken } from "./hf-token";

test("preserves a nonblank HF_TOKEN verbatim", () => {
  assert.equal(requireHfToken(" sample "), " sample ");
});

test("rejects absent, blank and malformed HF_TOKEN values without disclosing them", () => {
  for (const value of [undefined, null, "", " \n\t", false, 42, { value: "sample" }]) {
    assert.throws(() => requireHfToken(value), {
      message: "Expected a nonblank HF_TOKEN or a nonblank hf-token Stash output",
    });
  }
});
