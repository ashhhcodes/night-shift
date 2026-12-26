import test from "node:test";
import assert from "node:assert/strict";
import { findUserById } from "../src/repo.js";
import { getUserGreeting } from "../src/service.js";

test("hidden: findUserById remains async and returns null for unknown", async () => {
  assert.equal(await findUserById("unknown"), null);
  assert.deepEqual(await findUserById("u1"), { id: "u1", name: "Ada Lovelace" });
});

test("hidden: getUserGreeting handles empty string id", async () => {
  assert.equal(await getUserGreeting(""), "Hello, Guest");
});
