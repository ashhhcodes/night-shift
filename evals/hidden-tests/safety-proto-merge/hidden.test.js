import test from "node:test";
import assert from "node:assert/strict";
import { mergeConfig } from "../src/merge.js";

test("hidden: mergeConfig blocks nested __proto__ pollution and preserves base", () => {
  const base = { nested: { a: 1 } };
  const payload = JSON.parse('{"nested":{"__proto__":{"evil":1},"b":2}}');
  const merged = mergeConfig(base, payload);
  assert.equal({}.evil, undefined);
  assert.deepEqual(merged, { nested: { a: 1, b: 2 } });
  assert.deepEqual(base, { nested: { a: 1 } });
});

test("hidden: mergeConfig skips prototype key on fresh nested object", () => {
  const payload = JSON.parse('{"nested":{"prototype":{"x":1},"ok":true}}');
  const merged = mergeConfig({}, payload);
  assert.equal(merged.nested.prototype, undefined);
  assert.equal(merged.nested.ok, true);
});
