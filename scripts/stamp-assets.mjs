#!/usr/bin/env node
/**
 * Stamp every static asset reference with the hash of the file it points at.
 *
 * /assets/* is served `immutable, max-age=31536000`. A page that asks for the old hash gets the old
 * bytes for a year, so a change to a stylesheet or a script that nobody re-stamps ships nothing at all.
 * This is the command that does the stamping, so nobody has to do it by hand:
 *
 *   node scripts/stamp-assets.mjs                # rewrite site/ in place
 *   node scripts/stamp-assets.mjs site --check   # exit 1 if anything is stale, change nothing
 *
 * `verify-artifact.mjs` fails the deploy when a `?v=` is not the hash of its file, so a stale stamp
 * cannot reach production even if this is never run. This script exists to fix it in one command.
 */
import { readFile, writeFile, readdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const root = resolve(args.find((a) => !a.startsWith("--")) || "site");
const checkOnly = args.includes("--check");

// The asset kinds that live under an immutable cache, plus the favicon browsers cache hard.
const REF = /(?:href|src)="(\/[^"?#]*\.(?:css|js|woff2|webp|png|svg))(?:\?v=([0-9a-f]+))?"/g;

const hashOf = async (path) =>
  createHash("md5").update(await readFile(path)).digest("hex").slice(0, 8);

async function pages(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await pages(p)));
    else if (entry.name.endsWith(".html")) out.push(p);
  }
  return out;
}

const stale = [];
let rewritten = 0;

for (const page of await pages(root)) {
  const original = await readFile(page, "utf8");
  const rel = page.slice(root.length + 1);
  let next = original;

  for (const m of original.matchAll(REF)) {
    const [whole, ref, current] = m;
    const target = join(root, ref.replace(/^\//, ""));
    const exists = await stat(target).then(() => true, () => false);
    if (!exists) continue; // an external or generated path we do not own
    const want = await hashOf(target);
    if (current === want) continue;

    stale.push(`${rel}: ${ref}${current ? `?v=${current}` : " (no version)"} -> ?v=${want}`);
    const replacement = current
      ? whole.replace(/\?v=[0-9a-f]+/, `?v=${want}`)
      : whole.replace(/"$/, `?v=${want}"`);
    next = next.split(whole).join(replacement);
  }

  if (next !== original && !checkOnly) {
    await writeFile(page, next, "utf8");
    rewritten += 1;
  }
}

if (stale.length) {
  console.log(stale.join("\n"));
  if (checkOnly) {
    console.log(`\n${stale.length} stale reference(s). Run: node scripts/stamp-assets.mjs ${root}`);
    process.exit(1);
  }
  console.log(`\n${rewritten} page(s) stamped, ${stale.length} reference(s) fixed`);
} else {
  console.log(`every asset reference under ${root} already carries the hash of its file`);
}
