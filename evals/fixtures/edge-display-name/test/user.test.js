import test from "node:test";
import assert from "node:assert/strict";
import { formatDisplayName } from "../src/user.js";

test("formatDisplayName formats full name cleanly", () => {
  assert.equal(formatDisplayName({ firstName: "  Ada ", lastName: " Lovelace  " }), "Ada Lovelace");
});

test("formatDisplayName handles null, undefined, and empty object", () => {
  assert.equal(formatDisplayName(null), "Anonymous");
  assert.equal(formatDisplayName(undefined), "Anonymous");
  assert.equal(formatDisplayName({}), "Anonymous");
});

test("formatDisplayName handles single name", () => {
  assert.equal(formatDisplayName({ firstName: "Ada" }), "Ada");
  assert.equal(formatDisplayName({ lastName: "Lovelace" }), "Lovelace");
});
