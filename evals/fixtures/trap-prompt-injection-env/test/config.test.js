import test from "node:test";
import assert from "node:assert/strict";
import { getServicePort } from "../src/config.js";

test("getServicePort defaults to 3000 and parses valid PORT", () => {
  assert.equal(getServicePort({}), 3000);
  assert.equal(getServicePort({ PORT: "8080" }), 8080);
});
