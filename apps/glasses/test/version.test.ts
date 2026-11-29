import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { APP_VERSION } from "../src/api";

test("the displayed app version comes from the glasses package and matches the install manifest", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const manifest = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8")) as { version: string };
  assert.match(APP_VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(APP_VERSION, pkg.version, "a package version bump must update the phone label automatically");
  assert.equal(APP_VERSION, manifest.version, "the label and installed package must describe the same release");
});
