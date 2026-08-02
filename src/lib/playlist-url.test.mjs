import test from "node:test";
import assert from "node:assert/strict";
import { parsePlaylistId } from "./playlist-url.js";

const ID = "PLQiaJ70PWHaVUctPs0_1CGuK_6gCwMiUs";

test("accepts a playlist URL", () => {
  assert.equal(parsePlaylistId(`https://www.youtube.com/playlist?list=${ID}`), ID);
});
test("accepts a watch URL carrying a list param", () => {
  assert.equal(parsePlaylistId(`https://www.youtube.com/watch?v=abc12345678&list=${ID}&index=2`), ID);
});
test("accepts a bare id", () => {
  assert.equal(parsePlaylistId(ID), ID);
});
test("accepts a URL without a scheme", () => {
  assert.equal(parsePlaylistId(`youtube.com/playlist?list=${ID}`), ID);
});
test("rejects junk", () => {
  for (const bad of ["", "   ", null, undefined, 42, "https://example.com", "not a url"]) {
    assert.equal(parsePlaylistId(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
});
