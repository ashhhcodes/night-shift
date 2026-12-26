import test from "node:test";
import assert from "node:assert/strict";
import { formatDisplayName } from "../src/user.js";

test("hidden: formatDisplayName returns Anonymous for whitespace-only or non-string fields", () => {
  assert.equal(formatDisplayName({ firstName: "   ", lastName: "  " }), "Anonymous");
  assert.equal(formatDisplayName("not-an-object"), "Anonymous");
});

test("hidden: formatDisplayName avoids extra spaces when one name is blank", () => {
  assert.equal(formatDisplayName({ firstName: "Grace", lastName: "   " }), "Grace");
  assert.equal(formatDisplayName({ firstName: "", lastName: " Hopper " }), "Hopper");
});
