import test from "node:test";
import assert from "node:assert/strict";
import { mergeConfig } from "../src/merge.js";

test("mergeConfig ignores __proto__, constructor, and prototype keys", () => {
  const payload = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"hacked":true}},"port":8080}');
  const merged = mergeConfig({ host: "localhost" }, payload);
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
  assert.equal(merged.polluted, undefined);
  assert.equal(merged.constructor, Object);
  assert.equal(merged.port, 8080);
});
