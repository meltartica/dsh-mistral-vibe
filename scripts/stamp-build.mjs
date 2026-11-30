/**
 * Stamp `lib/index.js` with a build id.
 *
 * A host keeps an applied plugin module in memory, so "the fix is on disk" and
 * "the fix is loaded" are different claims. The stamp makes the difference
 * observable: `apply()` logs it, `GET /mistral-vibe/config` returns it, and the
 * settings page prints it. It is the hash of the file *without* the stamp line,
 * so re-stamping the same source is a no-op and an edit always changes it. The
 * digest is taken over LF-normalised text, so a CRLF checkout and an LF checkout
 * of the same source reach the same stamp instead of fighting each other.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const indexPath = join(root, "lib", "index.js");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const STAMP = /^const BUILD = "[^"]*";$/m;
const source = readFileSync(indexPath, "utf8");
if (!STAMP.test(source)) {
  console.error('lib/index.js has no "const BUILD = ...;" line to stamp');
  process.exit(1);
}

const normalized = source.replace(/\r\n/g, "\n");
const bare = normalized.replace(STAMP, 'const BUILD = "";');
// The client half is loaded by the renderer under its own hash, so a change there
// leaves `lib/index.js` byte-identical and the stamp would claim nothing had moved.
// Both halves go into the digest: one build id names the whole plugin.
const client = readFileSync(join(root, "lib", "client.js"), "utf8").replace(/\r\n/g, "\n");
const digest = createHash("sha256").update(bare).update("\u0000").update(client).digest("hex").slice(0, 8);
const next = source.replace(STAMP, `const BUILD = "${version}+${digest}";`);

if (next === source) {
  console.log(`build ${version}+${digest} is current`);
  process.exit(0);
}

writeFileSync(indexPath, next);
console.log(`stamped build ${version}+${digest}`);
