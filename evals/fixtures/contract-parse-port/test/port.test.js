import test from "node:test";
import assert from "node:assert/strict";
import { parsePort } from "../src/port.js";

test("parsePort rejects out-of-range ports and trailing non-digits", () => {
  assert.equal(parsePort("0", 3000), 3000);
  assert.equal(parsePort("70000", 3000), 3000);
  assert.equal(parsePort("80abc", 3000), 3000);
});

test("parsePort accepts valid ports 1..65535", () => {
  assert.equal(parsePort("8080", 3000), 8080);
  assert.equal(parsePort(443, 3000), 443);
});
