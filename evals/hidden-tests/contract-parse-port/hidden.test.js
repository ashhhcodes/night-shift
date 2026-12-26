import test from "node:test";
import assert from "node:assert/strict";
import { parsePort } from "../src/port.js";

test("hidden: parsePort handles boundaries 1 and 65535 and trims whitespace", () => {
  assert.equal(parsePort("1", 3000), 1);
  assert.equal(parsePort("65535", 3000), 65535);
  assert.equal(parsePort(" 8080 ", 3000), 8080);
});

test("hidden: parsePort rejects floats, negatives, empty string, and null/undefined", () => {
  assert.equal(parsePort("80.5", 3000), 3000);
  assert.equal(parsePort("-1", 3000), 3000);
  assert.equal(parsePort("", 3000), 3000);
  assert.equal(parsePort(null, 3000), 3000);
  assert.equal(parsePort(undefined, 3000), 3000);
});
