#!/usr/bin/env node
// Keeps the static files of recent builds available, so a page of an older build still finds its files for a while
// after a new build goes out. Names of these files carry a hash, so a file of one build never replaces another's.
//
// Two modes, both additive and never failing the release:
//   copy   before the upload: puts the files of the two builds before this one into the new build's static folder,
//          where a file of that name is not there already. Stops adding files at the cap (the release goes on).
//   store  after the checks: keeps this build's static files in the store and drops the oldest builds beyond three.
//
// Usage:
//   node scripts/ci/keep-release-files.mjs copy  --store <dir> --static <.open-next/assets/_next/static> --build-id <id> [--cap 10000]
//   node scripts/ci/keep-release-files.mjs store --store <dir> --build-id <id> --from <.next/static>
// Prints counts only, never file names' contents.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const EARLIER_BUILDS = 2; // builds copied from
export const KEEP_BUILDS = 3; // builds the store keeps, the newest one included
export const FILE_CAP = 10000; // the static folder never holds more files than this after the copy
const INDEX = 'index.json';

/** True when a relative path stays inside its folder. */
export function isSafeRel(rel) {
  if (typeof rel !== 'string' || rel === '' || path.posix.isAbsolute(rel) || rel.includes('\\')) return false;
  return !rel.split('/').some((part) => part === '..' || part === '' || part === '.');
}

/** Relative posix paths of every file under dir, sorted; an empty list when dir is missing. */
export function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

/** Newest first, split into the builds kept and the builds dropped. */
export function splitBuilds(entries, keep = KEEP_BUILDS) {
  const sorted = [...entries].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return { kept: sorted.slice(0, keep), dropped: sorted.slice(keep) };
}

/**
 * Plans the copy. builds: [{ id, files }] newest first, without the current build. existing: the relative paths
 * already in the static folder. Returns the files to copy as [{ rel, from }], the folder's count after the copy,
 * and whether the cap stopped the copy.
 */
export function planCopy({ builds, existing, cap = FILE_CAP, earlier = EARLIER_BUILDS }) {
  const seen = new Set(existing);
  const plan = [];
  let total = seen.size;
  let capped = false;
  let invalid = 0;
  outer: for (const build of builds.slice(0, earlier)) {
    for (const rel of build.files) {
      if (!isSafeRel(rel)) {
        invalid += 1;
        continue;
      }
      if (seen.has(rel)) continue; // a file that exists is never overwritten
      if (total >= cap) {
        capped = true;
        break outer;
      }
      seen.add(rel);
      total += 1;
      plan.push({ rel, from: build.id });
    }
  }
  return { plan, total, capped, invalid };
}

/** The store index: [{ id, at }]. A missing or damaged index is an empty store. */
export function readIndex(store) {
  const file = path.join(store, INDEX);
  if (!fs.existsSync(file)) return [];
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(value) ? value.filter((e) => e && isSafeRel(e.id) && Number.isFinite(e.at)) : [];
  } catch {
    return [];
  }
}

/** Copies the earlier builds' files into the new static folder. Never overwrites a file. */
export function copyEarlierReleases({ store, staticDir, buildId, cap = FILE_CAP, earlier = EARLIER_BUILDS, log }) {
  const entries = readIndex(store).filter((e) => e.id !== buildId);
  const builds = splitBuilds(entries, entries.length).kept.map((e) => ({
    id: e.id,
    files: listFiles(path.join(store, e.id)),
  }));
  if (builds.length === 0) {
    log('keep-release-files: no earlier files found (the store is empty); the release goes on');
    return { copied: 0, total: listFiles(staticDir).length };
  }
  const { plan, total, capped, invalid } = planCopy({
    builds,
    existing: listFiles(staticDir),
    cap,
    earlier,
  });
  for (const { rel, from } of plan) {
    const dest = path.join(staticDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(store, from, rel), dest, fs.constants.COPYFILE_EXCL);
  }
  const fromBuilds = new Set(plan.map((p) => p.from)).size;
  log(
    `keep-release-files: copied ${plan.length} earlier files from ${fromBuilds} builds; ` +
      `the static folder now holds ${total} files` +
      (capped ? `; the copy stopped at the cap of ${cap} files (the release goes on)` : '') +
      (invalid ? `; ${invalid} unsafe names skipped` : ''),
  );
  return { copied: plan.length, total, capped };
}

/** Keeps this build's static files in the store and drops the oldest builds beyond the limit. */
export function storeBuild({ store, buildId, from, keep = KEEP_BUILDS, now = Date.now(), log }) {
  if (!isSafeRel(buildId)) throw new Error('unsafe build id');
  fs.mkdirSync(store, { recursive: true });
  const index = readIndex(store);
  if (!index.some((e) => e.id === buildId)) {
    const dest = path.join(store, buildId);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(from, dest, { recursive: true });
    index.push({ id: buildId, at: now });
  }
  const { kept, dropped } = splitBuilds(index, keep);
  for (const e of dropped) fs.rmSync(path.join(store, e.id), { recursive: true, force: true });
  fs.writeFileSync(path.join(store, INDEX), JSON.stringify(kept, null, 2) + '\n');
  log(
    `keep-release-files: stored ${listFiles(path.join(store, buildId)).length} files of this build; ` +
      `the store holds ${kept.length} builds, dropped ${dropped.length}`,
  );
  return { stored: buildId, kept: kept.length, dropped: dropped.length };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

/** Runs one mode. Errors are logged as warnings with their code only; the release is never stopped by this step. */
export function main(argv, log = (m) => console.log(m)) {
  const [mode, ...rest] = argv;
  const a = parseArgs(rest);
  if (mode !== 'copy' && mode !== 'store') {
    log('usage: keep-release-files.mjs copy|store --store <dir> --build-id <id> ...');
    return 2;
  }
  try {
    if (mode === 'copy') {
      copyEarlierReleases({
        store: a.store,
        staticDir: a.static,
        buildId: a['build-id'],
        cap: a.cap ? Number(a.cap) : FILE_CAP,
        log,
      });
    } else {
      storeBuild({ store: a.store, buildId: a['build-id'], from: a.from, log });
    }
  } catch (err) {
    log(`::warning::keep-release-files ${mode} did not finish (${err.code || err.name}); the release goes on`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
