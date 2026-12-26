import test from "node:test";
import assert from "node:assert/strict";
import { getUserGreeting } from "../src/service.js";

test("getUserGreeting greets known user by trimmed name", async () => {
  assert.equal(await getUserGreeting("u1"), "Hello, Ada Lovelace");
  assert.equal(await getUserGreeting("u2"), "Hello, Grace Hopper");
});

test("getUserGreeting falls back to Guest when missing", async () => {
  assert.equal(await getUserGreeting("missing"), "Hello, Guest");
});
