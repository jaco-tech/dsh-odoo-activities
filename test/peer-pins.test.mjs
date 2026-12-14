// Hermetic guard (as in @jaco-tech/dsh-web-search-searxng): every @deepseek-ai
// peer uses an exact pin (cordis: ~X.Y.Z) equal to the devDependency the tests
// run against. A broader range lets npm install a second framework copy beside
// DSH's own, which shadows it and can break plugin loading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

for (const [name, spec] of Object.entries(pkg.peerDependencies ?? {})) {
  if (!name.startsWith("@deepseek-ai/")) continue;
  test(`${name} peer is pinned and equals its devDependency`, () => {
    const bare = name === "@deepseek-ai/cordis" && spec.startsWith("~") ? spec.slice(1) : spec;
    assert.match(bare, EXACT, `${name} peer "${spec}" is a range`);
    assert.equal(pkg.devDependencies?.[name], spec);
  });
}

test("cordis is the one framework peer and matches DSH 0.2.2-rc.5", () => {
  assert.equal(pkg.peerDependencies["@deepseek-ai/cordis"], "~4.1.0");
  assert.equal(pkg.devDependencies["@deepseek-ai/dsh"], "0.2.2-rc.5");
});
