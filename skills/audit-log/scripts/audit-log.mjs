#!/usr/bin/env node
// audit-log.mjs — one dated, searchable record per change: what changed, why, what was decided, and the code.
// No dependencies; Node 20+. Setup copies this file (and its two neighbours) into the project, so teammates and CI
// can run it without the skill.
//
//   add       write a record (fields on stdin, or flags)      note "<why>"   keep a reason for the next record
//   status    changes that have no record yet               refresh <id>   recapture the code of an open record
//   defer --reason "<why>"   a visibly incomplete record, for an emergency
//   review <id> --by ai|person --verdict effective|concern|ineffective|cannot-tell --note "<why>"
//   check [--base <ref> --head <ref>]                       every change has a record, no old record was altered
//   report [--format html|xlsx|md|all] [--since --until --area --id --open]
//   config [--global] [key=value …]                         setup | uninstall [--apply <hash>]
//   hook edit|stop|start, gate                              called by the assistant's hooks and git's pre-commit
//
// Exit codes: 0 done, 1 refused or something is missing, 2 usage.

import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

export const VERSION = "0.1.0";
export const HERE = dirname(fileURLToPath(import.meta.url));
export const CONFIG_FILE = ".audit-log.json";
const MAX_TEXT = 512 * 1024, MAX_TREE = 20000, MAX_RECORD = 25000;
export const TYPES = ["new", "enhancement", "fix", "removal"];
export const VERDICTS = ["effective", "concern", "ineffective", "cannot-tell"];
export const RELATIONS = { updates: "Updated in part", replaces: "Replaced", removes: "Removed", reverts: "Reverted" };
export const TYPE_WORD = { new: "New", enhancement: "Enhancement", fix: "Fix", removal: "Removal", minor: "Minor" };

export class Refusal extends Error { constructor(msg, code = 1) { super(msg); this.code = code; } }
const refuse = (msg, code) => { throw new Refusal(msg, code); };

// ---- settings ---------------------------------------------------------------------------------------------------

export const DEFAULTS = {
  level: "light", integration: "light", minor: "one-line", review: "both", dir: "audit", feedback: "ask", person: "", external: [],
  areas: {
    database: ["**/migrations/**", "**/*.sql", "supabase/**", "prisma/**", "database/**", "db/**"],
    mobile: ["**/android/**", "**/ios/**", "**/mobile/**", "**/*.swift", "**/*.kt", "**/*.dart"],
    infrastructure: [".github/**", "**/Dockerfile", "**/*.tf", "**/docker-compose*.yml", "vercel.json", "**/*.bicep", ".githooks/**"],
    application: ["**"],
  },
  exclude: ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/build/**", "**/out/**", "**/.next/**", "**/coverage/**", "**/target/**",
    "**/bin/**", "**/obj/**", "**/.venv/**", "**/venv/**", "**/__pycache__/**", "**/.vs/**", "**/.idea/**", "**/*.log", "**/*.tmp", "**/.DS_Store"],
  minor_paths: ["**/README*", "**/CHANGELOG*", "**/LICENSE*", "docs/**", "**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock", "**/bun.lock*",
    "**/*.lock", "**/go.sum", "**/*.min.js", "**/*.min.css", "**/*.map", "**/*.snap", "**/*.{png,jpg,jpeg,gif,webp,ico,svg,woff,woff2,pdf}"],
};
const BUILD_ONLY = ["**/bin/**", "**/build/**", "**/out/**", "**/target/**"];
const CHOICES = { level: ["light", "heavy"], integration: ["light", "heavy", "manual"], minor: ["one-line", "skip", "full"], review: ["both", "ai", "person", "off"], feedback: ["ask", "auto", "off"] };
// Never read from a project's file: a cloned project must not turn on posting from this user's account, or name them.
export const GLOBAL_ONLY = ["feedback", "person", "external"];
export const globalConfigFile = () => join(process.env.AUDIT_LOG_HOME || homedir(), ".skillera", "audit-log.json");

export const SAFE_PATH = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;
export function checkSetting(key, value) {
  if (!(key in DEFAULTS)) return `unknown setting "${key}" — settings: ${Object.keys(DEFAULTS).join(", ")}`;
  if (CHOICES[key] && !CHOICES[key].includes(value)) return `${key} must be ${CHOICES[key].join(" | ")}`;
  if (key === "areas") {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.entries(value).every(([k, v]) => /^[a-z][a-z0-9-]{0,30}$/.test(k) && !["minor", "reviews", "tool"].includes(k) && Array.isArray(v) && v.every((x) => typeof x === "string"))) return "areas must be { \"area-name\": [\"glob\", …] } (lower-case names; minor, reviews and tool are taken)";
  } else if (Array.isArray(DEFAULTS[key]) && !(Array.isArray(value) && value.every((x) => typeof x === "string"))) return `${key} must be a list of globs`;
  else if (typeof DEFAULTS[key] === "string" && (typeof value !== "string" || /[\r\n\0]/.test(value) || value.length > 300)) return `${key} must be one line of text`;
  if (key === "dir" && (!value || value === "." || value.split(/[\\/]/).includes(".."))) return "dir must be a folder name or an absolute path";
  // The folder's name ends up in hook and CI commands, so it may hold nothing a shell would act on.
  if (key === "dir" && !isAbsolute(value) && !SAFE_PATH.test(value)) return "dir may hold only letters, digits, dot, dash, underscore and /";
  if (key === "dir" && /["'`$;&|<>*?%!\n]/.test(value)) return "dir has a character it cannot have";
  return null;
}
export function readSettings(file) {
  if (!existsSync(file)) return {};
  let d;
  try { d = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { refuse(`${file} is not valid JSON; fix it or remove it`); }
  if (!d || typeof d !== "object" || Array.isArray(d)) refuse(`${file} must hold one JSON object`);
  return validSettings(d, file);
}
function validSettings(d, where) {
  for (const [k, v] of Object.entries(d)) { const p = checkSetting(k, v); if (p) refuse(`${where}: ${p}`); }
  return d;
}

export function findRoot(from = process.env.CLAUDE_PROJECT_DIR || process.cwd()) {
  let d = resolve(from);
  for (;;) {
    if (existsSync(join(d, CONFIG_FILE))) return realpathSync(d);
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

// Everything a command needs about one project.
export function open(root, { settings, agreed = false } = {}) {
  const own = settings ?? readSettings(join(root, CONFIG_FILE));
  for (const k of GLOBAL_ONLY) if (k in own) delete own[k];
  const cfg = { ...DEFAULTS, ...readSettings(globalConfigFile()), ...own };
  const dir = isAbsolute(cfg.dir) ? cfg.dir : join(root, cfg.dir);
  const external = !inside(dir, root);
  // Only this user can agree to a folder outside the project; a project's own file cannot point writes elsewhere.
  if (external && !agreed && !cfg.external.some((x) => resolve(x) === resolve(dir))) refuse(`this project keeps its records in ${dir}, outside the project; run setup to agree to that on this computer`);
  if (!external && existsSync(dir) && !inside(realpathSync.native(dir), realpathSync.native(root))) refuse(`${cfg.dir} leads outside the project through a link`);
  const git_ = isGit(root);
  // With git, .gitignore already names the build output, so source kept in bin/ or build/ is audited.
  if (git_ && cfg.exclude === DEFAULTS.exclude) cfg.exclude = DEFAULTS.exclude.filter((x) => !BUILD_ONLY.includes(x));
  const p = { root, cfg, dir, external, rel: external ? null : slash(relative(root, dir)), local: join(dir, ".local") };
  p.git = git_;
  p.match = { exclude: globs(cfg.exclude), minor: globs(cfg.minor_paths), areas: Object.entries(cfg.areas).map(([a, g]) => [a, globs(g)]) };
  return p;
}
export function project() {
  const root = findRoot();
  if (!root) refuse("this folder has no audit log yet — run setup first");
  return open(root);
}

// ---- paths, text, secrets ---------------------------------------------------------------------------------------

export const slash = (p) => p.split("\\").join("/");
export function inside(child, parent) { const r = relative(parent, child); return r !== "" && !r.startsWith("..") && !isAbsolute(r); }
export function globs(list) {
  const one = (g) => {
    let s = "";
    for (let i = 0; i < g.length; i++) {
      const c = g[i];
      if (c === "*" && g[i + 1] === "*") { if (g[i + 2] === "/") { s += "(?:.*/)?"; i += 2; } else { s += ".*"; i++; } }
      else if (c === "*") s += "[^/]*";
      else if (c === "?") s += "[^/]";
      else if (c === "{") s += "(?:"; else if (c === "}") s += ")"; else if (c === ",") s += "|";
      else s += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
    }
    return s;
  };
  if (!list.length) return { test: () => false };
  return new RegExp(`^(?:${list.map(one).join("|")})$`, "i");
}
const SENSITIVE = /(^|\/)(\.env(\..+)?|\.npmrc|\.pypirc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.[a-z]+|service-account.*\.json|.*\.(pem|key|pfx|p12|jks|keystore|ppk))$/i;
export const sensitive = (p) => SENSITIVE.test(p) && !/\.(example|sample|template)$/i.test(p);

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj|svcacct)?[-_]?[A-Za-z0-9_-]{16,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g, /\bsb_secret_[A-Za-z0-9_-]{10,}/g, /\bwhsec_[A-Za-z0-9+/=]{16,}/g, /\bnpm_[A-Za-z0-9]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
];
// `password = "…"`, `API_KEY: …`, `"token": "…"`: the value goes, the name stays. Code that only refers to a variable is left alone.
const NAMED = /((?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|connection[_-]?string|credential)s?["'`]?\s*(?:=>|:=|=|:)\s*)(["'`])((?:\\.|(?!\2)[^\\\r\n]){6,})\2/gi;
const NAMED_BARE = /^(\s*(?:export\s+)?[A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*\s*=\s*)(?!["'`$<{])(\S{8,})\s*$/gm;
const URL_AUTH = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@"'`]+:)([^\s/@"'`]{3,})@/gi;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g;
export function scrub(text) {
  let t = String(text);
  for (const re of SECRETS) t = t.replace(re, "[redacted]");
  t = t.replace(NAMED, (m, a, q, v) => (/\$\{|^\[redacted\]$|^<.*>$/.test(v) ? m : `${a}${q}[redacted]${q}`));
  t = t.replace(NAMED_BARE, (m, a, v) => (/[().]/.test(v) && !/\d/.test(v) ? m : `${a}[redacted]`));
  return t.replace(URL_AUTH, "$1[redacted]@").replace(BEARER, "$1[redacted]");
}

export const hash = (x) => createHash("sha256").update(x).digest("hex").slice(0, 32);
// { bin, text, h } — text is LF-only, so the same content hashes the same on every machine.
export function content(buf) {
  if (buf == null) return null;
  if (buf.length > MAX_TEXT || buf.subarray(0, 8192).includes(0)) return { bin: true, big: buf.length > MAX_TEXT, text: null, h: hash(buf), size: buf.length };
  const text = buf.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  return { bin: false, text, h: hash(text), size: text.length };
}
const sizeOf = (c) => (c ? c.size : null);
export function readStable(file) {
  for (let i = 0; i < 3; i++) {
    let a, b, buf;
    try { a = statSync(file); if (!a.isFile()) return null; buf = readFileSync(file); b = statSync(file); } catch { return null; }
    if (a.size === b.size && a.mtimeMs === b.mtimeMs) return buf;
  }
  refuse(`${basename(file)} keeps changing while it is read; try again`);
}

export function writeWhole(file, text, mode) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { flag: "wx", ...(mode ? { mode } : {}) });
  for (let i = 0; ; i++) {
    try { renameSync(tmp, file); return; }
    catch (e) { if (i >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) { rmSync(tmp, { force: true }); throw e; } sleep(20); } // Windows: a reader holds it
  }
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
export function locked(p, fn) {
  mkdirSync(p.local, { recursive: true });
  const lock = join(p.local, "lock");
  const end = Date.now() + 5000;
  for (;;) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch (e) {
      if (!["EEXIST", "EPERM", "EACCES"].includes(e.code)) throw e;
      // Only a lock whose process is gone (or that is 10 minutes old, on a shared disk) is taken away.
      try { const age = Date.now() - statSync(lock).mtimeMs; if (age > 600000 || (age > 2000 && !alive(+readFileSync(lock, "utf8")))) rmSync(lock, { force: true }); } catch { /* gone */ }
      if (Date.now() > end) refuse("another audit-log command is still running; try again");
      sleep(25);
    }
  }
  try { return fn(); } finally { rmSync(lock, { force: true }); }
}
const json = (file, fallback) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return fallback; } };

// ---- git --------------------------------------------------------------------------------------------------------

export function git(root, args, { ok = false, buffer = false, input } = {}) {
  try {
    const out = execFileSync("git", ["-c", "core.quotepath=off", ...args], { cwd: root, maxBuffer: 1 << 28, windowsHide: true, input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    return buffer ? out : out.toString("utf8").replace(/\n$/, "");
  } catch (e) { if (ok) return null; refuse(`git ${args[0]} failed: ${String(e.stderr || e.message).split("\n")[0]}`); }
}
const isGit = (root) => { let d = root; for (;;) { if (existsSync(join(d, ".git"))) return true; const u = dirname(d); if (u === d) return false; d = u; } };
const gitPrefix = (p) => (p.prefix ??= existsSync(join(p.root, ".git")) ? "" : git(p.root, ["rev-parse", "--show-prefix"], { ok: true }) || "");
export const at = (p, ref, path) => content(git(p.root, ["show", `${ref}:${gitPrefix(p)}${path}`], { ok: true, buffer: true }));
const head = (p) => git(p.root, ["rev-parse", "-q", "--verify", "HEAD"], { ok: true });
// Paths from git are from the top of the repository; ours are from the project's root.
const strip = (p, list) => { const pre = gitPrefix(p); return list.filter((x) => x.startsWith(pre)).map((x) => x.slice(pre.length)); };
// The commit this branch shares with the shared branch: records in it are fixed. No shared branch: HEAD.
export function baseRef(p) {
  if (p.base !== undefined) return p.base;
  const names = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"];
  for (const n of names) { const m = git(p.root, ["merge-base", "HEAD", n], { ok: true }); if (m) return (p.base = m); }
  return (p.base = head(p));
}

// ---- which files changed ----------------------------------------------------------------------------------------

export function audited(p, path) {
  if (!path || path === CONFIG_FILE) return path === CONFIG_FILE;
  if (p.rel && (path === p.rel || path.startsWith(p.rel + "/"))) return path.startsWith(`${p.rel}/tool/`);
  return !p.match.exclude.test(path);
}
export const isMinor = (p, path) => p.cfg.minor !== "full" && p.match.minor.test(path);
export const areaOf = (p, path) => (p.match.areas.find(([, re]) => re.test(path)) || ["application"])[0];

// The project-relative path of a file named by a hook or a user, or null when it lies outside the project.
export function projectPath(p, file) {
  let abs = resolve(p.root, file), rest = [];
  while (!existsSync(abs) && dirname(abs) !== abs) { rest.unshift(basename(abs)); abs = dirname(abs); }
  try { abs = realpathSync.native(abs); } catch { return null; }
  const root = realpathSync.native(p.root);
  const full = join(abs, ...rest);
  return inside(full, root) ? slash(relative(root, full)) : null;
}
export const onDisk = (p, path) => (projectPath(p, path) === null ? null : content(readStable(join(p.root, path))));

function walk(p) {
  const cache = p.fullScan ? {} : json(join(p.local, "tree.json"), {}), next = {}, found = {};
  let n = 0, capped = false;
  const visit = (d) => {
    let list; try { list = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (capped) return;
      const f = join(d, e.name), rel = slash(relative(p.root, f));
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (!p.match.exclude.test(rel + "/x") && !(p.rel && rel === p.rel)) visit(f); continue; }
      if (!e.isFile() || !audited(p, rel)) continue;
      if (++n > MAX_TREE) { capped = true; return; }
      if (sensitive(rel)) { found[rel] = "sensitive"; continue; }
      const s = statSync(f), c = cache[rel];
      if (c && c[0] === s.mtimeMs && c[1] === s.size) { next[rel] = c; found[rel] = c[2]; continue; }
      const x = content(readStable(f)); if (!x) continue;
      keep(p, x); next[rel] = [s.mtimeMs, s.size, x.h]; found[rel] = x.h;
    }
  };
  visit(p.root);
  if (JSON.stringify(cache) !== JSON.stringify(next)) writeWhole(join(p.local, "tree.json"), JSON.stringify(next), 0o600);
  p.capped = capped;
  return found;
}
const baseFile = (p) => join(p.local, "base.json");

// Local copies of earlier content, by hash. Never of a sensitive file (callers skip those) or a binary.
export function keep(p, c) {
  if (!c || c.bin) return;
  if (p.pack) { p.pack[c.h] = c.text; return; } // setup: thousands at once go into a few files
  const f = join(p.local, "content", c.h.slice(0, 2), c.h + ".gz");
  if (existsSync(f)) return;
  mkdirSync(dirname(f), { recursive: true });
  try { writeWhole(f, gzipSync(c.text), 0o600); } catch (e) { if (!existsSync(f)) throw e; }
}
export function kept(p, h) {
  if (!/^[0-9a-f]{32}$/.test(h || "")) return null;
  try { return content(gunzipSync(readFileSync(join(p.local, "content", h.slice(0, 2), h + ".gz")))); } catch { /* maybe in a pack */ }
  try {
    p.packs ??= json(join(p.local, "content", "packs.json"), {});
    if (!(h in p.packs)) return null;
    p.open ??= {};
    return content(Buffer.from((p.open[p.packs[h]] ??= JSON.parse(gunzipSync(readFileSync(join(p.local, "content", `pack-${p.packs[h]}.gz`))).toString("utf8")))[h]));
  } catch { return null; }
}
export function flushPack(p) {
  const all = Object.entries(p.pack || {}), index = {}; let n = 0;
  for (let i = 0; i < all.length; ) {
    const part = {}; let size = 0;
    while (i < all.length && size < 4e6) { const [h, t] = all[i++]; part[h] = t; size += t.length; index[h] = n; }
    writeWhole(join(p.local, "content", `pack-${n++}.gz`), gzipSync(JSON.stringify(part)), 0o600);
  }
  writeWhole(join(p.local, "content", "packs.json"), JSON.stringify(index), 0o600);
  delete p.pack;
}

// Paths whose content on disk differs from the last commit (git) or the last recorded state (no git).
export function dirty(p) {
  if (p.git) {
    const out = git(p.root, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--no-renames", "--", "."]).split("\0").filter(Boolean), paths = [];
    for (const l of out) {
      const oid = l.match(/^# branch\.oid (\S+)/); if (oid) p.headNow = oid[1] === "(initial)" ? null : oid[1];
      if (l[0] === "?") paths.push(l.slice(2)); else if (l[0] === "1") paths.push(l.split(" ").slice(8).join(" ")); else if (l[0] === "u") paths.push(l.split(" ").slice(10).join(" "));
    }
    return strip(p, paths).filter((x) => audited(p, x));
  }
  const now = walk(p), base = json(baseFile(p), {});
  return [...new Set([...Object.keys(now), ...Object.keys(base)])].filter((x) => now[x] !== base[x] && audited(p, x));
}
export function basis(p, path) {
  if (p.git) return at(p, "HEAD", path);
  const h = json(baseFile(p), {})[path];
  return h ? kept(p, h) ?? { bin: true, text: null, h } : null;
}

// ---- does a set of records explain a change? ----------------------------------------------------------------------

// A change is explained when recorded steps lead from its earlier content to its later content, or when the recorded
// line changes add up to it. The second holds after a merge or rebase, where the whole file's fingerprint is new.
const lineSum = (t) => { let n = 0n; for (const l of lines(t)) n += BigInt("0x" + createHash("sha1").update(l).digest("hex").slice(0, 30)); return n; };
export const sig = (c) => (c ? { h: c.h, bin: c.bin, sum: c.bin ? 0n : lineSum(c.text) } : { h: null, bin: false, sum: 0n });
const reach = (h, fs) => { const seen = new Set([h]); for (let more = true; more; ) { more = false; for (const f of fs) if (seen.has(f.before ?? null) && !seen.has(f.after ?? null)) { seen.add(f.after ?? null); more = true; } } return seen; };
export function explained(a, b, fs) {
  if (a.h === b.h) return true;
  if (reach(a.h, fs).has(b.h)) return true;
  if (a.bin || b.bin) return fs.some((f) => (f.after ?? null) === b.h);
  const want = b.sum - a.sum, sums = fs.map((f) => (f.patch ? BigInt(f.patch) : 0n)).filter((x) => x !== 0n);
  if (want === 0n || !sums.length) return false;
  if (sums.reduce((x, y) => x + y, 0n) === want) return true;
  if (sums.length > 10) return false;
  let all = new Set([0n]); for (const x of sums) all = new Set([...all, ...[...all].map((y) => y + x)]);
  return all.has(want);
}
// What is left to record between two contents: from the last recorded step, or up to where the recorded steps begin.
function gapOf(p, before, after, recs, path, find = (h) => kept(p, h)) {
  const fs = recs.flatMap((r) => r.d.files.filter((f) => f.path === path).map((f) => ({ r, f }))), only = fs.map((x) => x.f), a = sig(before), b = sig(after);
  if (explained(a, b, only)) return null;
  const from = reach(a.h, only);
  for (const { r, f } of fs.slice().reverse()) if (from.has(f.after ?? null) && (f.after ?? null) !== a.h) { const c = f.after ? find(f.after) : null; if (c || !f.after) return { before: c, after, record: r }; }
  for (const { f } of fs) if (f.before && f.before !== a.h && reach(f.before, only).has(b.h)) { const c = find(f.before); if (c) return { before, after: c, record: null }; }
  return { before, after, record: null };
}
// Contents by git object id, many at once.
function blobs(p, ids) {
  p.blobs ??= new Map([["0".repeat(40), null]]);
  const need = [...new Set(ids)].filter((x) => !p.blobs.has(x));
  for (let i = 0; i < need.length; i += 400) {
    const b = git(p.root, ["cat-file", "--batch"], { buffer: true, input: need.slice(i, i + 400).join("\n") + "\n" });
    for (let o = 0; o < b.length; ) {
      const e = b.indexOf(10, o), [id, type, size] = b.toString("utf8", o, e).split(" ");
      if (type === "missing" || size === undefined) { p.blobs.set(id, null); o = e + 1; continue; }
      p.blobs.set(id, type === "blob" ? content(b.subarray(e + 1, e + 1 + +size)) : null); o = e + 2 + +size;
    }
  }
  return (id) => p.blobs.get(id) ?? null;
}
// Commits with the files each one changed: [{ id, parent, email, at, files: [{ path, was, now }] }], oldest first.
function steps(p, args) {
  const out = git(p.root, ["log", "--format=%x01%H %P%x02%ae%x02%at", "--raw", "--no-abbrev", "--no-renames", "-z", "--reverse", ...args, "--", "."], { ok: true }), list = [];
  const t = (out || "").split("\0");
  for (let i = 0; i < t.length; i++) {
    const x = t[i].trim();
    if (x.startsWith("\x01")) { const [ids, email, when] = x.slice(1).split("\x02"), [id, parent] = ids.split(" "); list.push({ id, parent: parent || null, email, at: +when * 1000, files: [] }); }
    else if (x.startsWith(":") && list.length) { const [m1, m2, was, now] = x.slice(1).split(" "), [path] = strip(p, [t[++i]]); if (path && m1 !== "160000" && m2 !== "160000" && was !== now) list.at(-1).files.push({ path, was, now }); }
  }
  return list;
}
// This person's own commits since the session began: { path: { was, now } }. A pulled commit of someone else is not here.
function ownCommits(p, s) {
  const now = p.headNow === undefined ? head(p) : p.headNow, out = new Map();
  if (!p.git || !s || !now || s.head === now) return out;
  const me = git(p.root, ["config", "user.email"], { ok: true }), start = Math.floor(Date.parse(s.at) / 1000) * 1000;
  for (const c of steps(p, ["--no-merges", "-n", "300", s.head ? `${s.head}..${now}` : now])) {
    if (c.email !== me || c.at < start) continue;
    for (const f of c.files) { if (!audited(p, f.path) || sensitive(f.path)) continue; const o = out.get(f.path); if (o) o.now = f.now; else out.set(f.path, { was: f.was, now: f.now }); }
  }
  return out;
}
// Every change on this branch since the audit log began that no record explains: [{ path, commit, parent }].
export function gaps(p, { limit = 3000 } = {}) {
  if (!p.git || p.external || !head(p)) return { list: [], undone: [], from: null };
  const began = (git(p.root, ["log", "--diff-filter=A", "--format=%H", "--", CONFIG_FILE], { ok: true }) || "").split("\n").filter(Boolean).at(-1);
  if (!began) return { list: [], undone: [], from: null };
  const all = steps(p, ["--first-parent", "-m", "-n", String(limit), `${began}..HEAD`]), by = new Map(), recs = new Map(), list = [], undone = [];
  for (const c of all) for (const f of c.files) if (audited(p, f.path) && !isMinor(p, f.path)) (by.get(f.path) ?? by.set(f.path, []).get(f.path)).push({ ...f, c });
  for (const r of records(p)) for (const f of r.d.files) (recs.get(f.path) ?? recs.set(f.path, []).get(f.path)).push(f);
  const get = blobs(p, [...by].filter(([x]) => !sensitive(x)).flatMap(([, l]) => l.flatMap((x) => [x.was, x.now]))), sigs = new Map(), S = (id) => sigs.get(id) ?? sigs.set(id, sig(get(id))).get(id);
  for (const [path, l] of by) {
    const fs = recs.get(path) || [];
    if (sensitive(path)) { if (!fs.length) list.push({ path, commit: l[0].c.id, parent: l[0].c.parent }); continue; }
    let cur = S(l[0].was), open = null;
    for (const x of l) {
      // Back to the earlier content with nobody having written a word: nothing to record now, but it was in the project for a while.
      if (open && cur.h === S(x.now).h) undone.push({ path, commit: open.c.id, back: x.c.id });
      if (explained(cur, S(x.now), fs)) { cur = S(x.now); open = null; continue; }
      if (open && explained(S(x.was), S(x.now), fs)) { list.push({ path, commit: open.c.id, parent: open.c.parent }); cur = S(x.now); open = null; continue; }
      open ??= x;
    }
    if (open) list.push({ path, commit: open.c.id, parent: open.c.parent });
  }
  return { list, undone, from: began, commits: all.length, capped: all.length >= limit };
}

// ---- sessions ---------------------------------------------------------------------------------------------------

export const SESSION = /^[A-Za-z0-9._-]{1,80}$/;
const sessionFile = (p, id) => join(p.local, "sessions", `${id}.json`);
export const session = (p, id) => (id && SESSION.test(id) ? json(sessionFile(p, id), null) : null);
const journalFile = (p, id) => join(p.local, "journal", `${id}.jsonl`);
export function journal(p, id) {
  if (!id || !SESSION.test(id) || !existsSync(journalFile(p, id))) return [];
  return readFileSync(journalFile(p, id), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}
function log(p, id, entry) {
  mkdirSync(join(p.local, "journal"), { recursive: true });
  appendFileSync(journalFile(p, id), JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
}
const journaledElsewhere = (p, id, since) => {
  const d = join(p.local, "journal"), set = new Set();
  if (existsSync(d)) for (const f of readdirSync(d)) {
    const other = f.replace(/\.jsonl$/, "");
    if (other === id || statSync(join(d, f)).mtimeMs < since) continue;
    for (const e of journal(p, other)) if (e.p) set.add(e.p);
  }
  return set;
};
export function startSession(p, id, info = {}) {
  const old = session(p, id);
  if (old) return old; // resumed or compacted: the start stays where it was
  const start = {};
  for (const path of dirty(p)) {
    const c = onDisk(p, path);
    if (sensitive(path)) { start[path] = sizeOf(c); continue; }
    keep(p, c); start[path] = c ? c.h : null;
  }
  const s = { at: new Date().toISOString(), head: p.git ? head(p) : null, start, ...info };
  mkdirSync(join(p.local, "sessions"), { recursive: true });
  writeWhole(sessionFile(p, id), JSON.stringify(s), 0o600);
  return s;
}

// ---- records on disk --------------------------------------------------------------------------------------------

export const DATA = "<!-- audit-log:data -->";
const ST = ["<!-- audit-log:status -->", "<!-- /audit-log:status -->"];
const STATUS_LINE = /^\*\*Status:\*\* (?:Current|(?:Updated in part|Replaced|Removed|Reverted) on \d{4}-\d\d-\d\d by \[[^\]\n]*\]\((?:\.\.\/)*[A-Za-z0-9._~%\/-]+\.md\))$/;
export const ID = /^\d{8}-\d{4}-[0-9a-f]{6}$/;
export function parseRecord(text) {
  const t = text.replace(/\r\n?/g, "\n"), i = t.lastIndexOf(DATA);
  if (i < 0) return null;
  const m = t.slice(i).match(/```json\n([\s\S]*?)\n```/);
  try { const d = JSON.parse(m[1]); return ID.test(d.id) && Array.isArray(d.files) ? d : null; } catch { return null; }
}
export const withoutStatus = (text) => { const t = text.replace(/\r\n?/g, "\n"), a = t.indexOf(ST[0]), b = t.indexOf(ST[1]); return a < 0 || b < a ? t : t.slice(0, a) + t.slice(b + ST[1].length); };
export const recordHash = (text) => hash(withoutStatus(text));
export const statusLines = (text) => { const t = text.replace(/\r\n?/g, "\n"), a = t.indexOf(ST[0]), b = t.indexOf(ST[1]); return a < 0 ? [] : t.slice(a + ST[0].length, b).trim().split("\n").filter(Boolean); };

export function recordFiles(p, { since } = {}) {
  const out = [];
  if (!existsSync(p.dir)) return out;
  for (const a of readdirSync(p.dir, { withFileTypes: true })) {
    if (!a.isDirectory() || ["tool", ".local", "reviews"].includes(a.name)) continue;
    for (const m of readdirSync(join(p.dir, a.name), { withFileTypes: true })) {
      if (!m.isDirectory() || !/^\d{4}-\d\d$/.test(m.name) || (since && m.name < since.slice(0, 7))) continue;
      for (const f of readdirSync(join(p.dir, a.name, m.name))) if (f.endsWith(".md") && (!since || f.slice(0, 10) >= since)) out.push(join(p.dir, a.name, m.name, f));
    }
  }
  return out;
}
export function load(file) {
  const text = readFileSync(file, "utf8"), d = parseRecord(text);
  return d ? { file, text, d } : null;
}
export const records = (p, o) => recordFiles(p, o).map(load).filter(Boolean).sort((a, b) => (a.d.at < b.d.at ? -1 : a.d.at > b.d.at ? 1 : 0));
export function byId(p, id) {
  if (!ID.test(id || "")) refuse(`"${id ?? ""}" is not a record id (they look like 20261228-1432-7f3a9c)`, 2);
  const day = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`;
  const f = recordFiles(p, { since: day }).find((x) => x.endsWith(`_${id.slice(-6)}.md`) && basename(x).startsWith(day));
  const r = f && load(f);
  return r && r.d.id === id ? r : refuse(`no record ${id} in ${p.rel ?? p.dir}`);
}
export function reviewsOf(p) {
  const out = {}, d = join(p.dir, "reviews");
  if (existsSync(d)) for (const m of readdirSync(d).sort()) {
    if (!/^\d{4}-\d\d$/.test(m)) continue;
    for (const f of readdirSync(join(d, m)).sort()) {
      const t = readFileSync(join(d, m, f), "utf8"), x = t.match(/```json\n([\s\S]*?)\n```\s*$/);
      try { const v = JSON.parse(x[1]); (out[v.record] ??= []).push(v); } catch { /* not a review */ }
    }
  }
  return out;
}

// Records that may still change: not on the shared branch, no verdict yet. Newest last.
export function openRecords(p) {
  const reviewed = reviewsOf(p);
  let list;
  if (p.git && !p.external) {
    const b = baseRef(p);
    const names = new Set(strip(p, git(p.root, ["ls-files", "-z", "--others", "--exclude-standard", "--full-name", "--", p.rel]).split("\0").filter(Boolean)));
    const tracked = b ? git(p.root, ["diff", "--name-only", "--diff-filter=A", "-z", "--no-renames", b, "--", p.rel]) : git(p.root, ["ls-files", "-z", "--full-name", "--", p.rel]);
    for (const x of strip(p, tracked.split("\0").filter(Boolean))) names.add(x);
    list = [...names].filter((x) => x.endsWith(".md") && existsSync(join(p.root, x))).map((x) => load(join(p.root, x))).filter(Boolean);
  } else list = records(p, { since: new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10) });
  return list.filter((r) => !reviewed[r.d.id]).sort((a, b) => (a.d.at < b.d.at ? -1 : 1));
}

// ---- pending changes --------------------------------------------------------------------------------------------

// Files that differ from their last recorded or starting content. With a session: that session's own files, and those
// changed since it began that no editing tool reported (`unseen`), never another session's.
export function pending(p, id, { staged = false, only, base } = {}) {
  if (base) return rangeGaps(p, base, only);
  if (!p.git && !existsSync(baseFile(p))) refuse(`the copies this project is compared with (${slash(join(p.rel ?? p.dir, ".local"))}) are not on this computer, probably because the project was copied here. Run setup again: it starts from the files as they are now`);
  const s = session(p, id), startedAt = s ? s.at : null;
  const mine = new Set(journal(p, id).map((e) => e.p).filter(Boolean));
  const open = openRecords(p);
  const recent = [...new Map([...open, ...(startedAt ? records(p, { since: stamp(new Date(startedAt)).day }).filter((r) => r.d.at >= startedAt) : [])].map((r) => [r.d.id, r])).values()].sort((a, b) => (a.d.at < b.d.at ? -1 : 1));
  const others = s ? journaledElsewhere(p, id, Date.parse(s.at)) : new Set();
  const changed = staged ? stagedPaths(p) : dirty(p), isDirty = new Set(changed), own = staged ? new Map() : ownCommits(p, s);
  let paths = [...new Set([...changed, ...own.keys()])];
  if (only) paths = [...new Set([...paths, ...only])].filter((x) => only.includes(x));
  const get = own.size ? blobs(p, [...own.values()].flatMap((x) => [x.was, x.now])) : null, out = [];
  for (const path of paths) {
    const unseen = !!s && !mine.has(path);
    if (unseen && !only && others.has(path)) continue;
    if (sensitive(path)) {
      // Size is the only thing kept about a secret file.
      const now = staged ? at(p, "", path) : onDisk(p, path), size = sizeOf(now), last = recent.flatMap((r) => r.d.files.filter((f) => f.path === path)).at(-1);
      const start = s && !staged && path in (s.start || {}) ? s.start[path] : p.git ? sizeOf(at(p, "HEAD", path)) : undefined;
      if (last ? last.size !== size : start !== size) out.push({ path, sensitive: true, size, status: now ? "changed" : "deleted", unseen, before: null, after: null });
      continue;
    }
    const o = own.get(path), recs = recent.filter((r) => r.d.files.some((f) => f.path === path));
    const after = o && !isDirty.has(path) ? get(o.now) : staged ? at(p, "", path) : onDisk(p, path);
    let before;
    if (s && !staged && path in (s.start || {})) before = s.start[path] ? kept(p, s.start[path]) ?? undefined : null;
    if (before === undefined && o && !(isDirty.has(path) && explained(sig(get(o.was)), sig(get(o.now)), recs.flatMap((r) => r.d.files.filter((f) => f.path === path))))) before = get(o.was);
    if (before === undefined) before = basis(p, path);
    const g = gapOf(p, before, after, recs, path);
    if (g) out.push({ path, unseen, ...g, status: !g.before ? "added" : !g.after ? "deleted" : "changed" });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}
const inHead = (p, r) => {
  if (!p.git || p.external) return false;
  p.headRecords ??= new Set(strip(p, (git(p.root, ["ls-tree", "-r", "-z", "--name-only", "--full-name", "HEAD", "--", p.rel], { ok: true }) || "").split("\0")));
  return p.headRecords.has(slash(relative(p.root, r.file)));
};
const stagedPaths = (p) => strip(p, git(p.root, ["diff", "--cached", "--name-only", "-z", "--no-renames"]).split("\0").filter(Boolean)).filter((x) => audited(p, x));

// ---- diff and enclosing code ------------------------------------------------------------------------------------

const lines = (t) => (t == null || t === "" ? [] : t.replace(/\n$/, "").split("\n"));
// Myers' shortest edit script over the part between the common head and tail. [" "|"-"|"+", line, oldNo, newNo]
export function diff(a, b, maxD = 1200) {
  let s = 0, ea = a.length, eb = b.length;
  while (s < ea && s < eb && a[s] === b[s]) s++;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const A = a.slice(s, ea), B = b.slice(s, eb), n = A.length, m = B.length, mid = [];
  const trace = []; let V = new Map([[1, 0]]), done = false;
  for (let d = 0; d <= Math.min(n + m, maxD) && !done; d++) {
    trace.push(new Map(V));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (V.get(k - 1) ?? -1) < (V.get(k + 1) ?? -1)) ? V.get(k + 1) ?? 0 : (V.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) { x++; y++; }
      V.set(k, x);
      if (x >= n && y >= m) { done = true; break; }
    }
    if (trace.length * trace.length > 3e6) break;
  }
  if (!done) { A.forEach((l, i) => mid.push(["-", l, s + i + 1, 0])); B.forEach((l, i) => mid.push(["+", l, 0, s + i + 1])); }
  else {
    let x = n, y = m;
    for (let d = trace.length - 1; d >= 0; d--) {
      const v = trace[d], k = x - y;
      const pk = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? k + 1 : k - 1;
      const px = v.get(pk) ?? 0, py = px - pk;
      while (x > px && y > py && x > 0 && y > 0) { x--; y--; mid.push([" ", A[x], s + x + 1, s + y + 1]); }
      if (d > 0) { if (x === px) { y--; mid.push(["+", B[y], 0, s + y + 1]); } else { x--; mid.push(["-", A[x], s + x + 1, 0]); } }
    }
    mid.reverse();
  }
  return [...a.slice(0, s).map((l, i) => [" ", l, i + 1, i + 1]), ...mid, ...a.slice(ea).map((l, i) => [" ", l, ea + i + 1, eb + i + 1])];
}
export function hunks(ops, ctx = 3) {
  const out = []; let cur = null;
  ops.forEach((o, i) => { if (o[0] === " ") return; if (cur && i - cur.end <= ctx * 2 + 1) cur.end = i; else out.push((cur = { start: i, end: i })); });
  return out.map((h) => ops.slice(Math.max(0, h.start - ctx), h.end + ctx + 1));
}

const indent = (l) => l.match(/^[ \t]*/)[0].replace(/\t/g, "    ").length;
const CONTROL = /^\s*[})\]]*\s*(if|else|for|foreach|while|switch|case|catch|try|do|return|throw|await|with|using|finally|elif|except)\b/;
const DEFINES = /^\s*(?:@\w+\s*)?(?:(?:export|default|public|private|protected|internal|static|async|abstract|final|override|virtual|sealed|pub|open|suspend)\s+)*(?:function\*?|class|def|func|fn|interface|enum|struct|impl|trait|module|namespace|sub|fun|object|record|(?:const|let|var|type)\s+[\w$]+\s*(?::[^=]+)?=|(?:describe|it|test)\s*\()/i;
const METHOD = /^\s*(?:[\w<>[\],.?*&:]+\s+)*[\w$#~]+\s*\([^;]*\)?\s*(?::\s*[^{;]+)?[{:]?\s*$/;
export const LANG = { ".js": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript", ".jsx": "JavaScript", ".ts": "TypeScript", ".tsx": "TypeScript", ".py": "Python", ".sql": "SQL", ".cs": "C#", ".xaml": "XAML", ".java": "Java", ".kt": "Kotlin", ".swift": "Swift", ".dart": "Dart", ".go": "Go", ".rs": "Rust", ".rb": "Ruby", ".php": "PHP", ".ps1": "PowerShell", ".sh": "Shell", ".css": "CSS", ".scss": "CSS", ".html": "HTML", ".vue": "Vue", ".svelte": "Svelte", ".c": "C", ".h": "C", ".cpp": "C++", ".json": "JSON", ".yml": "YAML", ".yaml": "YAML", ".toml": "TOML", ".md": "Markdown", ".tf": "Terraform", ".vb": "Visual Basic" };
const FENCE = { JavaScript: "js", TypeScript: "ts", Python: "python", SQL: "sql", "C#": "csharp", XAML: "xml", Shell: "bash", PowerShell: "powershell", HTML: "html", CSS: "css", JSON: "json", YAML: "yaml", Java: "java", Kotlin: "kotlin", Swift: "swift", Go: "go", Rust: "rust", Ruby: "ruby", PHP: "php" };
export const langOf = (path) => LANG[extname(path).toLowerCase()] || (extname(path) ? extname(path).slice(1) : "text");

// The function, class or statement around line n (1-based): { from, to, name }, or null at the top level.
export function enclosing(L, n, path) {
  let i = Math.min(Math.max(n, 1), L.length) - 1;
  if (i < 0) return null;
  if (/\.sql$/i.test(path)) {
    let from = 0, dollar = false;
    for (let j = 0; j < L.length; j++) {
      if ((L[j].match(/\$\w*\$/g) || []).length % 2) dollar = !dollar;
      if (!dollar && /;\s*(--.*)?$/.test(L[j])) { if (j >= i) return named(L, from, j); from = j + 1; }
    }
    return from <= i ? named(L, from, L.length - 1) : null;
  }
  while (i > 0 && !L[i].trim()) i--;
  const opens = (j) => { if (/[{:(]\s*$/.test(L[j])) return true; let k = j + 1; while (k < L.length && !L[k].trim()) k++; return k < L.length && /^\s*\{\s*$/.test(L[k]) && indent(L[k]) === indent(L[j]); };
  const isDef = (j) => {
    const l = L[j];
    if (CONTROL.test(l)) return false;
    if (/^\s*(?:export\s+|public\s+|private\s+|static\s+)*(?:const|let|var)\b/.test(l)) return indent(l) === 0 || /(?:[{([]|=>)\s*$/.test(l) && /=>|function|=\s*[{[(]\s*$/.test(l); // a plain local value is not a place
    return DEFINES.test(l) || (METHOD.test(l) && opens(j));
  };
  let lim = indent(L[i]) + (isDef(i) ? 1 : 0), d = -1;
  if (/^\s*[})\]]/.test(L[i])) lim++;
  for (let j = i; j >= 0; j--) {
    if (!L[j].trim() || indent(L[j]) >= lim || /^\s*\{\s*$/.test(L[j])) continue;
    if (isDef(j)) { d = j; break; }
    if (!/^\s*[})\]]/.test(L[j])) lim = indent(L[j]);
    if (lim === 0) break;
  }
  if (d < 0) return null;
  let to = d;
  for (let j = d + 1; j < L.length; j++) {
    if (!L[j].trim()) continue;
    if (indent(L[j]) > indent(L[d])) { to = j; continue; }
    if (/^\s*[})\]]/.test(L[j]) || /^\s*(?:end\b|\{)/i.test(L[j])) { to = j; if (/[{(:[]\s*$/.test(L[j])) continue; }
    break;
  }
  return to < i ? null : named(L, d, to);
}
function named(L, from, to) {
  while (from < to && (!L[from].trim() || /^\s*--/.test(L[from]))) from++;
  const l = L[from].trim();
  const m = l.match(/(?:function\*?|class|def|func|fn|fun|interface|enum|struct|sub|namespace|object|record|const|let|var|type)\s+([\w$]+)/i)
    || l.match(/(?:table|function|view|policy|index|trigger|type)\s+(?:if\s+(?:not\s+)?exists\s+)?(?:only\s+)?("[^"]+"|[\w.]+)/i) || l.match(/([\w$#~]+)\s*\(/);
  return { from: from + 1, to: to + 1, name: (m ? m[1] : l.slice(0, 50)).replace(/"/g, "") };
}
const TOP = "(top level)";
export function describe(c) { // adds what the record needs to know about one change
  if (c.sensitive || c.before?.bin || c.after?.bin) return { ...c, ops: [], added: 0, removed: 0, blocks: [], areas: [] };
  const patch = (sig(c.after).sum - sig(c.before).sum).toString();
  const a = lines((c.old ?? c.before)?.text), b = lines(c.after?.text), ops = diff(a, b), areas = new Map();
  let last = 1, lastOld = 1;
  for (const o of ops) {
    if (o[3]) last = o[3]; if (o[2]) lastOld = o[2];
    if (o[0] === " " || !o[1].trim()) continue;
    const inNew = b.length > 0;
    const e = inNew ? enclosing(b, o[0] === "+" ? o[3] : last, c.path) : enclosing(a, lastOld, c.path);
    const key = e ? `${e.name}@${e.from}` : TOP;
    if (!areas.has(key)) areas.set(key, e);
  }
  return { ...c, patch, ops, added: ops.filter((o) => o[0] === "+").length, removed: ops.filter((o) => o[0] === "-").length,
    areas: [...areas.values()].filter(Boolean), blocks: [...new Set([...areas.values()].map((e) => (e ? e.name : TOP)))] };
}

// A file that went away and a new one mostly like it: show the move, and only the lines that really changed.
function renames(list) {
  const gone = list.filter((c) => c.status === "deleted" && c.before && !c.before.bin && c.before.text.trim());
  for (const n of list) {
    if (n.status !== "added" || !n.after || n.after.bin || !gone.length) continue;
    const have = new Set(lines(n.after.text)); let best = null, top = 0.5;
    for (const g of gone) { const l = lines(g.before.text), same = l.filter((x) => have.has(x)).length / Math.max(l.length, lines(n.after.text).length); if (!g.to && same > top) { best = g; top = same; } }
    if (best) { best.to = n.path; best.status = "moved away"; n.old = best.before; n.from = best.path; n.status = "renamed"; }
  }
  return list;
}

// ---- writing a record -------------------------------------------------------------------------------------------

export const LIGHT = ["type", "feature", "title", "what", "why"];
export const HEAVY = { problem: "The problem", chosen: "What was chosen", rejected: "What was considered and not chosen", because: "Why this and not the others",
  solves: "How this solves the problem", input: "Input", process: "Processing", output: "Output", affects: "What else this touches", risk: "What could go wrong (data, security, cost, users)",
  tests: "What was tested, and the result", not_tested: "What was not tested", expected: "How to tell it worked", undo: "How to undo it", origin: "Where the request came from", release: "Release" };
const OPTIONAL = [...Object.keys(HEAVY), "outside", "follow_up", "affected_users"];
const EMPTY = /^(?:n\/?a|tbd|to ?do|none|unknown|same|see (?:above|code|diff|commit)|not applicable|as requested|fix(?:ed|es)?|updat(?:e|ed|es)|chang(?:e|ed|es)|improvements?|misc|wip|[^\p{L}\p{N}]*|x+)[.!]*$/iu;

export function checkFields(d, level) {
  const need = level === "heavy" ? [...LIGHT, ...Object.keys(HEAVY)] : LIGHT, bad = [];
  for (const [k, v] of Object.entries(d)) if (typeof v !== "string") bad.push(`${k}: must be text`); else if (![...LIGHT, ...OPTIONAL].includes(k)) bad.push(`${k}: not a field`);
  for (const k of need) {
    const v = typeof d[k] === "string" ? d[k].trim() : "";
    if (k === "type") { if (!TYPES.includes(v)) bad.push(`type: ${TYPES.join(" | ")}`); continue; }
    if (!v) bad.push(`${k}: missing`);
    else if (EMPTY.test(v) || (["what", "why"].includes(k) && v.replace(/[\u2e80-\u9fff\uac00-\ud7af]/g, "xxx").length < 12)) bad.push(`${k}: "${v.slice(0, 30)}" says nothing a reader can use${level === "heavy" ? ' (write "none: <reason>" or "unknown: <reason>" if that is the truth)' : ""}`);
  }
  if (d.what && d.why && d.what.trim().toLowerCase() === d.why.trim().toLowerCase()) bad.push("why: repeats what; say what made the change necessary");
  if (d.title && d.title.length > 90) bad.push("title: over 90 characters");
  if (d.feature && d.feature.length > 40) bad.push("feature: over 40 characters");
  return bad;
}
// Prose from an author: cannot forge a section, a tool marker or raw HTML.
export const prose = (t) => scrub(String(t)).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "").replace(/<(?=[!/a-z])/gi, "&lt;").replace(/^(\s*)(#{1,6}\s|```|~~~)/gm, "$1\\$2").trim();
const oneLine = (t) => prose(t).replace(/\s+/g, " ");
const cell = (t) => oneLine(t).replace(/\|/g, "\\|");
const slug = (t, n) => t.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, n).replace(/-+$/, "") || "change";
const titleCase = (s) => s.replace(/(^|[-\s])([a-z])/g, (_, a, b) => (a ? " " : "") + b.toUpperCase());
const fenceFor = (t) => "`".repeat(Math.max(3, ...[...t.matchAll(/`+/g)].map((m) => m[0].length + 1)));
export function stamp(now = new Date()) {
  const z = (n) => String(n).padStart(2, "0"), o = -now.getTimezoneOffset(), a = Math.abs(o);
  const day = `${now.getFullYear()}-${z(now.getMonth() + 1)}-${z(now.getDate())}`, time = `${z(now.getHours())}:${z(now.getMinutes())}`;
  return { day, time, zone: `UTC${o < 0 ? "-" : "+"}${z(Math.floor(a / 60))}:${z(a % 60)}`, iso: now.toISOString() };
}

function person(p) {
  if (p.cfg.person) return p.cfg.person;
  const n = p.git ? git(p.root, ["config", "user.name"], { ok: true }) : null;
  if (n) return n;
  try { return userInfo().username; } catch { return "unknown"; }
}
export function whoIs(p, id) {
  const s = session(p, id);
  const ai = s?.tool || (process.env.CLAUDECODE ? "Claude Code" : null);
  return { person: oneLine(person(p)), assistant: ai || "none (written by hand)", model: ai ? s?.model || "not reported" : "", session: id || "" };
}

function codeSection(files, level) {
  const cap = level === "heavy" ? { file: 80, all: 240, block: 60, blocks: 3 } : { file: 40, all: 120 };
  let left = cap.all; const out = [];
  for (const c of files) {
    const lang = langOf(c.path), fence = FENCE[lang] || "";
    out.push(`### \`${c.path.replace(/`/g, "'")}\``, "");
    if (/(^|\/)tool\/audit-(log|setup|report)\.mjs$/.test(c.path)) { out.push("The audit log's own tool, not copied here.", ""); continue; }
    if (c.sensitive) { out.push("Holds secrets by its name, so its content is never copied here. Only its size is noted, so a later edit of the same size cannot be seen.", ""); continue; }
    if (c.before?.bin || c.after?.bin) { out.push(`${c.after?.big || c.before?.big ? "A large file" : "Not a text file"}: ${c.status}, content not copied.`, ""); continue; }
    const where = c.blocks.filter((b) => b !== TOP);
    if (c.to) { out.push(`Moved to \`${c.to.replace(/`/g, "'")}\`, shown there.`, ""); continue; }
    if (c.dropped) { out.push(`${titleCase(c.status)}: ${c.added} added, ${c.removed} removed. _Not copied here, to keep this record short; the project itself holds it._`, ""); continue; }
    if (c.from) out.push(`Moved here from \`${c.from.replace(/`/g, "'")}\`.`, "");
    out.push(`${titleCase(c.status)}: ${c.added} line${c.added === 1 ? "" : "s"} added, ${c.removed} removed${where.length ? `, in ${where.slice(0, 5).map((b) => `\`${b.replace(/`/g, "'")}\``).join(", ")}${where.length > 5 ? ` and ${where.length - 5} more` : ""}` : ""}.`, "");
    const all = [];
    const L = lines((c.after ?? c.before)?.text);
    for (const h of hunks(c.ops)) {
      const first = h[0], e = enclosing(L, first[3] || first[2], c.path);
      if (all.length) all.push("  …");
      if (e && e.from < (first[3] || first[2])) all.push(`  ${L[e.from - 1]}`, ...(e.from + 1 < (first[3] || first[2]) ? ["  …"] : []));
      for (const o of h) all.push(`${o[0]} ${o[1]}`);
    }
    const n = Math.max(0, Math.min(cap.file, left)), shown = scrub(all.slice(0, n).map((l) => (l.length > 240 ? l.slice(0, 240) + " …" : l)).join("\n"));
    left -= Math.min(all.length, n);
    if (n) { const f = fenceFor(shown); out.push("Lines starting with `-` were taken out, `+` were put in.", "", `${f}diff`, shown, f, ""); }
    if (all.length > n) out.push(`_${all.length - n} more changed or nearby lines are not copied here; the commit holds them all._`, "");
    if (level === "heavy" && c.after && c.status !== "added" && c.ops.some((o) => o[0] !== " ")) for (const e of c.areas.slice(0, cap.blocks)) {
      if (left <= 0) break;
      const seg = L.slice(e.from - 1, e.to), cut = seg.slice(0, Math.min(cap.block, left)); left -= cut.length;
      const body = scrub(cut.map((l) => (l.length > 240 ? l.slice(0, 240) + " …" : l)).join("\n")), f = fenceFor(body);
      out.push(`The whole of \`${e.name.replace(/`/g, "'")}\` after the change (lines ${e.from}–${e.to}):`, "", f + fence, body, f, "");
      if (seg.length > cut.length) out.push(`_${seg.length - cut.length} more lines of it are not copied here._`, "");
    }
  }
  return out.join("\n").trim();
}

// Files that mention a changed file by name: a hint for the reader, never a fact.
function mentions(p, files) {
  const own = new Set(files.map((f) => f.path)), found = new Set();
  if (!p.git) return [];
  for (const f of files.slice(0, 8)) {
    const stem = basename(f.path).replace(/\.[^.]+$/, "");
    if (stem.length < 4 || /^(index|main|page|route|utils?|types?|config|layout)$/i.test(stem)) continue;
    const out = git(p.root, ["grep", "-l", "-I", "-F", "-w", "-e", stem, "--", ".", ...(p.rel ? [`:(exclude)${p.rel}`] : [])], { ok: true });
    for (const x of (out || "").split("\n")) if (x && !own.has(x) && audited(p, x) && !sensitive(x)) found.add(x);
    if (found.size > 40) break;
  }
  return [...found].sort().slice(0, 12);
}

export function render(d, fields, files, p, code) {
  const heavy = d.level === "heavy", s = (h, k) => (fields[k] ? [`## ${h}`, "", prose(fields[k]), ""] : []);
  const row = (a, b) => `| **${a}** | ${cell(b)} |`;
  const o = [`# ${oneLine(d.title)}`, "", ST[0], "**Status:** Current", ST[1], ""];
  o.push("| | |", "|---|---|", row("When", `${d.day} ${d.time} (${d.zone})`), row("Who", d.assistant.startsWith("none") ? d.person : `${d.person}, working with ${d.assistant}${d.model && d.model !== "not reported" ? ` (${d.model})` : ""}`),
    row("Kind of change", `${TYPE_WORD[d.type]} · ${titleCase(d.area)} · ${d.feature}`), ...(d.also.length ? [row("Also touches", d.also.map(titleCase).join(", "))] : []), row("Record", `${d.id} (${d.level})`), "");
  if (d.incomplete) o.push("> **Incomplete.** This was saved without its explanation so work could go on. It still needs one.", "");
  if (d.late) o.push("> Written after the change was already committed.", "");
  o.push(...s("What changed", "what"), ...s("Why", "why"));
  if (heavy) o.push(...s(HEAVY.problem, "problem"));
  if (fields.chosen || fields.because || fields.rejected) {
    o.push("## The decision", "");
    for (const [k, l] of [["chosen", "Chosen"], ["rejected", "Not chosen"], ["because", "Because"]]) if (fields[k]) o.push(`- **${l}:** ${oneLine(fields[k])}`);
    o.push("");
  }
  o.push(...s(HEAVY.solves, "solves"));
  if (fields.input || fields.process || fields.output) o.push("## How the code works", "", "| Step | In plain words |", "|---|---|", ...[["input", "Goes in"], ["process", "Happens"], ["output", "Comes out"]].filter(([k]) => fields[k]).map(([k, l]) => `| **${l}** | ${cell(fields[k])} |`), "");
  if (fields.affects || d.mentions?.length) {
    o.push("## What else this touches", "");
    if (fields.affects) o.push(prose(fields.affects), "");
    if (d.mentions?.length) o.push(`_Found by an automatic text search, so it may miss some or list some that are fine:_ ${d.mentions.map((x) => `\`${x}\``).join(", ")}`, "");
  }
  o.push(...s("What could go wrong", "risk"), ...s("Who is affected", "affected_users"));
  if (fields.tests || fields.not_tested || d.runs?.length || fields.expected) {
    o.push("## Does it work?", "");
    if (fields.expected) o.push(`- **How to tell it worked:** ${oneLine(fields.expected)}`);
    if (fields.tests) o.push(`- **Tested (stated by the author):** ${oneLine(fields.tests)}`);
    if (d.runs?.length) o.push(`- **Test commands seen running:** ${d.runs.map((r) => `\`${r.cmd}\` ${r.result} at ${r.time}`).join("; ")}`);
    else if (heavy) o.push("- **Test commands seen running:** none were observed");
    if (fields.not_tested) o.push(`- **Not tested:** ${oneLine(fields.not_tested)}`);
    o.push("");
  }
  o.push(...s("How to undo it", "undo"), ...s("Where the request came from", "origin"), ...s("Release", "release"), ...s("Changes made outside the code", "outside"), ...s("Still to do", "follow_up"));
  if (d.notes?.length) o.push("## Notes made along the way", "", ...d.notes.map((n) => `- ${oneLine(n)}`), "");
  if (d.relations.length) o.push("## Earlier records this builds on", "", ...d.relations.map((r) => `- ${RELATIONS[r.how] ?? "Same code as"}: ${linkTo(p, d, r)}`), "");
  if (code || files.length) o.push("## The code", "", code || codeSection(files, d.level), "");
  if (d.rechecked) o.push(`_The code was edited after this was written. The author confirmed on ${d.rechecked} that the words still hold._`, "");
  if (d.edits) o.push(`_Edits after this was written: ${d.edits}. The code above is the latest; the words are the author's from the first time unless they were updated._`, "");
  o.push("<details><summary>Details for tools and auditors</summary>", "", DATA, "```json", JSON.stringify({ ...d, fields }, null, 1), "```", "", "</details>", "");
  let text = o.join("\n");
  if (!code && text.length > MAX_RECORD && !d.trimmed && files.length > 1) { // keep the words whole; drop code copies from the end
    for (let keepN = files.length - 1; keepN >= 0 && text.length > MAX_RECORD; keepN--) {
      text = render({ ...d, trimmed: files.length - keepN }, fields, files.map((f, i) => (i < keepN ? f : { ...f, ops: [], areas: [], dropped: true })), p);
    }
  }
  return text;
}
function linkTo(p, d, r) {
  const from = join(p.dir, d.area, d.day.slice(0, 7));
  return r.file ? `[${oneLine(r.title).replace(/[[\]]/g, "")}](${encodeURI(slash(relative(from, join(p.dir, r.file))))})` : r.id;
}
const recordPath = (p, d) => join(p.dir, d.area, d.day.slice(0, 7), `${d.day}_${slug(d.feature, 24)}_${d.type}_${slug(d.short, 44)}_${d.id.slice(-6)}.md`);

function meta(c) {
  return { path: c.path, status: c.status, language: langOf(c.path), ...(c.sensitive ? { sensitive: true, size: c.size } : { before: c.before?.h ?? null, after: c.after?.h ?? null, ...(c.from ? { from: c.from } : {}), ...(c.to ? { to: c.to } : {}), patch: c.patch, added: c.added, removed: c.removed, blocks: c.blocks.slice(0, 30) }) };
}
function save(p, d, fields, files, { file, code } = {}) {
  const text = render(d, fields, files, p, code), to = file ?? recordPath(p, d);
  if (file) writeWhole(to, keepStatus(readFileSync(file, "utf8"), text));
  else { mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, text, { flag: "wx" }); }
  for (const c of files) if (!c.sensitive) keep(p, c.after);
  if (!p.git) {
    const base = json(baseFile(p), {});
    for (const c of files) if (c.sensitive) base[c.path] = "sensitive"; else if (c.after) base[c.path] = c.after.h; else delete base[c.path];
    writeWhole(baseFile(p), JSON.stringify(base), 0o600);
    appendFileSync(join(p.dir, "ledger.jsonl"), JSON.stringify({ id: d.id, hash: recordHash(text), after: ledgerTip(p) }) + "\n");
  }
  return to;
}
const ledgerTip = (p) => { const f = join(p.dir, "ledger.jsonl"); return existsSync(f) ? hash(readFileSync(f, "utf8").trimEnd().split("\n").at(-1)) : null; };
const keepStatus = (old, text) => { const l = statusLines(old); return l.length ? setStatus(text, l) : text; };
const setStatus = (text, l) => { const a = text.indexOf(ST[0]) + ST[0].length; return text.slice(0, a) + "\n" + l.join("\n") + "\n" + text.slice(text.indexOf(ST[1])); };

const TEST_RE = /(?:^|[;&|]\s*|\s)((?:npm|pnpm|yarn|bun) (?:run )?(?:test|lint|build|typecheck|check)\S*|npx (?:vitest|jest|playwright|tsc)|vitest|jest|pytest|python -m pytest|dotnet (?:test|build)|go test|cargo (?:test|build)|node --test|gradlew? \w*[tT]est\w*|xcodebuild test|flutter test|swift test|mvn test|deno test|rspec|phpunit)\b/;
function runsFor(p, id, since) {
  return journal(p, id).filter((e) => e.run && (!since || e.t >= since)).slice(-6).map((e) => ({ cmd: e.run, result: e.ok, time: stamp(new Date(e.t)).time }));
}

export function add(p, fields, o = {}) {
  const bad = checkFields(fields, o.incomplete || o.minor ? "light" : p.cfg.level);
  if (bad.length) refuse(`the record needs more:\n${bad.map((b) => `  - ${b}`).join("\n")}`);
  const id = o.session;
  if (id && !SESSION.test(id)) refuse("--session has characters it cannot have", 2);
  return locked(p, () => {
    let only;
    if (o.files) only = o.files.map((f) => { const here = resolve(f); return projectPath(p, existsSync(here) ? here : f) ?? refuse(`${f} is outside the project`); });
    let list = pending(p, id, { staged: o.staged, only, base: o.base });
    if (!only && !fields.outside) list = list.filter((c) => !isMinor(p, c.path) || o.minor);
    if (only) for (const f of only) if (!list.some((c) => c.path === f)) refuse(`${f} has no unrecorded change`);
    if (!list.length && !fields.outside) refuse("nothing has changed since the last record; for a change made outside the files (a dashboard, a live database), add \"outside\"");
    if (fields.outside && !only) list = o.withFiles ? list : [];
    const files = renames(list).map(describe);
    const s = stamp(o.now), weight = {};
    for (const f of files) { const a = areaOf(p, f.path); weight[a] = (weight[a] ?? 0) + 1 + (/(^|[/.])(tests?|spec|__tests__)([/.]|$)/i.test(f.path) ? 0 : f.added + f.removed); }
    const order = Object.keys(weight).sort((a, b) => weight[b] - weight[a]);
    const area = o.area ?? order[0] ?? "application";
    if (!(area in p.cfg.areas) && area !== "minor") refuse(`area must be one of: ${Object.keys(p.cfg.areas).join(", ")}`, 2);
    const relations = [];
    const known = records(p);
    for (const how of Object.keys(RELATIONS)) for (const rid of o[how] ?? []) { const r = byId(p, rid); relations.push({ how, id: rid, title: r.d.title, file: slash(relative(p.dir, r.file)) }); }
    for (const r of known.slice().reverse()) {
      if (relations.length >= 6 || r.d.type === "minor" || relations.some((x) => x.id === r.d.id)) continue;
      const same = r.d.files.some((f) => files.some((g) => g.path === f.path && (f.blocks || []).some((b) => b !== TOP && g.blocks.includes(b))));
      if (same) relations.push({ how: "touches", id: r.d.id, title: r.d.title, file: slash(relative(p.dir, r.file)) });
    }
    const who = whoIs(p, id), lastAt = known.filter((r) => r.d.session && r.d.session === id).at(-1)?.d.at ?? session(p, id)?.at;
    const notes = journal(p, id || "hand").filter((e) => e.note && (!lastAt || e.t > lastAt)).map((e) => e.note).slice(-10);
    for (let n = 0; ; n++) {
      const rid = `${s.day.replace(/-/g, "")}-${s.time.replace(":", "")}-${randomBytes(3).toString("hex")}`;
      const d = { v: 1, id: rid, at: s.iso, day: s.day, time: s.time, zone: s.zone, level: o.minor ? "light" : p.cfg.level, type: fields.type, area, also: order.filter((a) => a !== area), feature: oneLine(fields.feature), short: oneLine(fields.title),
        title: [titleCase(area), oneLine(fields.feature), TYPE_WORD[fields.type], oneLine(fields.title)].join(" · "), ...who,
        branch: p.git ? git(p.root, ["branch", "--show-current"], { ok: true }) || "" : "", base_commit: p.git ? (head(p) || "").slice(0, 12) : "", tool_version: VERSION, edits: 0,
        ...(o.incomplete ? { incomplete: true } : {}), relations, languages: [...new Set(files.filter((f) => !f.sensitive).map((f) => langOf(f.path)))], files: files.map(meta),
        ...(p.cfg.level === "heavy" && !o.minor ? { runs: runsFor(p, id, lastAt), mentions: mentions(p, files) } : {}), ...(notes.length ? { notes } : {}) };
      if (o.base) d.late = true;
      const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v?.trim()).map(([k, v]) => [k, scrub(v.trim())]));
      let file;
      try { file = save(p, d, clean, files); } catch (e) { if (e.code === "EEXIST" && n < 5) continue; throw e; }
      try { for (const r of relations) if (r.how !== "touches") mark(p, byId(p, r.id), r.how, d, file); }
      catch (e) { refuse(`${d.id} is saved, but an earlier record could not be marked (${e.message}); run link ${d.id} with the same --updates/--replaces/--removes/--reverts`); }
      return { d, file, relations };
    }
  });
}
function mark(p, old, how, d, file) {
  const link = encodeURI(slash(relative(dirname(old.file), file)));
  const l = statusLines(old.text).filter((x) => !/^\*\*Status:\*\* Current$/.test(x));
  l.push(`**Status:** ${RELATIONS[how]} on ${d.day} by [${d.title.replace(/[[\]]/g, "")}](${link})  `);
  writeWhole(old.file, setStatus(old.text.replace(/\r\n?/g, "\n"), l));
}

// Edits that cannot make a record's words untrue: comments, blank lines and, where it means nothing, indentation.
const HASH = /^(Python|Shell|Ruby|YAML|TOML|Terraform|PowerShell)$/, SLASH = /^(JavaScript|TypeScript|C#|Java|Kotlin|Swift|Dart|Go|Rust|PHP|C|C\+\+)$/;
function trivial(c) {
  if (!c.before || !c.after || c.before.bin || c.after.bin) return false;
  const lang = langOf(c.path), re = HASH.test(lang) ? /^\s*#(?![!:])/ : SLASH.test(lang) ? /^\s*\/\/(?!go:|\s*@)/ : lang === "SQL" ? /^\s*--/ : /$^/;
  const bare = (t) => lines(t).filter((l) => l.trim() && !re.test(l)).map((l) => (SLASH.test(lang) ? l.trim() : l.trimEnd())).join("\n");
  return bare(c.before.text) === bare(c.after.text);
}
// A record this work may still update: written for the same session (or being committed now) and not committed yet.
export const drifted = (p, c, id, staged) => !!c.record && !c.sensitive && !c.record.d.incomplete && !inHead(p, c.record) && (staged || !id || c.record.d.session === id) && c.record.d.area !== "minor";
const codeOf = (text) => { const t = text.replace(/\r\n?/g, "\n"), a = t.indexOf("\n## The code\n"), b = t.lastIndexOf("\n<details><summary>Details for tools"); return a < 0 ? "" : t.slice(a + 13, b).replace(/\n_(?:Edits after this was written|The code was edited after)[^\n]*_\n?/g, "\n").trim(); };
// Brings a record's code up to date, its words, or both. With `still`, the author says the words hold for the new code.
export function refresh(p, r, changes, { words, still, small } = {}) {
  const d = { ...r.d, files: r.d.files }, fields = { ...r.d.fields, ...(words || {}) };
  delete d.fields; delete d.trimmed;
  if (words) { delete d.incomplete; const bad = checkFields(fields, d.level); if (bad.length) refuse(`the record needs more:\n${bad.map((b) => `  - ${b}`).join("\n")}`); }
  if (words) d.edits = 0; else if (still) { d.edits = 0; d.rechecked = stamp().day; } else if (!small) d.edits = (d.edits || 0) + 1;
  if (!changes.length) { save(p, d, fields, [], { file: r.file, code: codeOf(r.text) }); return r.file; }
  const now = new Map(changes.map((c) => [c.path, c]));
  const files = r.d.files.map((f) => {
    const c = now.get(f.path); now.delete(f.path);
    if (f.sensitive) return { path: f.path, sensitive: true, size: c ? c.size : f.size, status: f.status };
    const get = (h, ref) => { const k = kept(p, h); if (k) return k; const g = p.git && ref ? at(p, ref, f.path) : null; return g?.h === h ? g : undefined; };
    const after = c ? c.after : f.after ? get(f.after, "HEAD") : null, before = f.before ? get(f.before, r.d.base_commit || "HEAD") : null;
    if (after === undefined || before === undefined) refuse(`the earlier content of ${f.path} is not on this computer; write a new record instead`);
    return { path: f.path, before, after, status: !before ? "added" : !after ? "deleted" : "changed" };
  });
  for (const c of now.values()) files.push(c);
  const done = renames(files).map(describe);
  d.files = done.map(meta);
  save(p, d, fields, done, { file: r.file });
  return r.file;
}
// The record's own files whose content is no longer what it holds.
function movedOn(p, r, staged) {
  const out = [];
  for (const f of r.d.files) {
    const c = staged ? at(p, "", f.path) : onDisk(p, f.path);
    if (f.sensitive ? sizeOf(c) !== f.size : (c ? c.h : null) !== (f.after ?? null)) out.push(f.sensitive ? { path: f.path, sensitive: true, size: sizeOf(c) } : { path: f.path, after: c });
  }
  return out;
}
export function settle(p, id, { staged = false } = {}) { // what can be recorded without anyone writing a word
  return locked(p, () => {
    const list = pending(p, id, { staged }), byRec = new Map(), done = new Set();
    for (const c of list) if (drifted(p, c, id, staged) && trivial(c)) (byRec.get(c.record.d.id) ?? byRec.set(c.record.d.id, [c.record, []]).get(c.record.d.id))[1].push(c);
    for (const [r, cs] of byRec.values()) { try { refresh(p, r, cs, { small: true }); cs.forEach((c) => done.add(c.path)); } catch (e) { if (!(e instanceof Refusal)) throw e; } }
    return list.filter((c) => !done.has(c.path));
  });
}
export function minorRecord(p, id, list, { staged = false } = {}) {
  if (p.cfg.minor !== "one-line" || !list.length) return null;
  const names = list.map((c) => c.path);
  return add(p, { type: "enhancement", feature: "Upkeep", title: `${names.length} minor file${names.length === 1 ? "" : "s"}: ${names.map((n) => basename(n)).join(", ")}`.slice(0, 88),
    what: `Changed ${names.slice(0, 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}.`, why: "Recorded automatically: documentation, lock files or generated files, which this project does not ask an explanation for." },
  { session: id, files: names, area: "minor", minor: true, staged });
}

// ---- checks -----------------------------------------------------------------------------------------------------

const cmd = (p) => (p.external ? `node "${slash(join(p.dir, "tool", "audit-log.mjs"))}"` : `node ${p.rel}/tool/audit-log.mjs`);
export function howTo(p, id, paths, { staged = false } = {}) {
  const heavy = p.cfg.level === "heavy", keys = heavy ? [...LIGHT, ...Object.keys(HEAVY)] : LIGHT;
  const flags = `${id ? ` --session ${id}` : ""}${staged ? " --staged" : ""}`;
  return `Write one record per separate change, in plain words a non-programmer can follow (use --files a,b to split):
${cmd(p)} add${flags} <<'END'
${keys.map((k) => `${k}: ${k === "type" ? TYPES.join(" | ") : "…"}`).join("\n")}
END
(PowerShell: @'…'@ | ${cmd(p)} add${flags}) Optional fields: chosen, rejected, because, follow_up; --updates|--replaces|--removes|--reverts <record id>.`;
}
const listed = (l, n = 8) => l.slice(0, n).map((c) => c.path).join(", ") + (l.length > n ? ` and ${l.length - n} more` : "");

// Asks whether the words still hold, one line per record.
function recheck(p, list, flag = "") {
  const by = new Map(); for (const c of list) (by.get(c.record.d.id) ?? by.set(c.record.d.id, { r: c.record, f: [] }).get(c.record.d.id)).f.push(c.path);
  return [...by.values()].map(({ r, f }) => `Record ${r.d.id} says: "${oneLine(r.d.fields.what).slice(0, 200)}" and ${f.slice(0, 5).join(", ")} was edited since. If that is still true: ${cmd(p)} refresh ${r.d.id}${flag} --still-true. If not, give the fields that changed: ${cmd(p)} refresh ${r.d.id}${flag} --what "…". A separate change gets its own record with add.`);
}
export function gate(p) { // git pre-commit
  if (!p.git || git(p.root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { ok: true })) return { ok: true, lines: [] };
  if (!head(p)) return { ok: true, lines: [] }; // the first commit is the starting point
  const snap = () => git(p.root, ["diff", "--cached", "--raw", "-z", "--no-renames", "--", ".", ...(p.rel ? [`:(exclude)${p.rel}`] : [])]);
  const before = snap();
  let left = settle(p, null, { staged: true });
  const stale = left.filter((c) => drifted(p, c, null, true));
  const minor = left.filter((c) => isMinor(p, c.path));
  if (minor.length) minorRecord(p, null, minor, { staged: true });
  left = left.filter((c) => !isMinor(p, c.path));
  if (stale.length && stale.length === left.length) return { ok: false, lines: ["audit-log: the code changed after its record was written.", ...recheck(p, stale, " --staged")] };
  if (left.length) return { ok: false, lines: [`audit-log: this commit has ${left.length} changed file${left.length === 1 ? "" : "s"} with no record of why: ${listed(left)}`, howTo(p, null, left, { staged: true }), `In an emergency: ${cmd(p)} defer --staged --reason "<why it cannot wait>"`] };
  if (!p.external) {
    const paths = new Set(stagedPaths(p)), take = new Set();
    for (const r of openRecords(p)) if (r.d.files.some((f) => paths.has(f.path)) || r.d.fields?.outside) { take.add(r.file); for (const x of r.d.relations) if (x.how !== "touches" && x.file) take.add(join(p.dir, x.file)); }
    // `git commit <file>` commits from a temporary index; adding the record there would delete it again in the next commit.
    if (/^next-index-/.test(basename(process.env.GIT_INDEX_FILE || ""))) {
      const out = [...take].filter((f) => inside(f, p.dir) && existsSync(f)).map((f) => slash(relative(p.root, f))).filter((f) => at(p, "", f)?.h !== content(readStable(join(p.root, f)))?.h);
      if (out.length) return { ok: false, lines: ["audit-log: `git commit <file>` cannot take the record along. Stage both, then commit without naming files:", `git add -- ${[...paths, ...out].map((f) => `"${f}"`).join(" ")}`] };
    } else if (take.size) git(p.root, ["add", "--", ...[...take].filter((f) => inside(f, p.dir) && existsSync(f))]);
  }
  if (snap() !== before) return { ok: false, lines: ["audit-log: the staged files changed while they were being checked; commit again"] };
  return { ok: true, lines: [] };
}

export function check(p, { base, head: h } = {}) {
  const bad = [], warn = [];
  if (!base) {
    p.fullScan = true;
    const left = pending(p, null).filter((c) => !isMinor(p, c.path));
    if (left.length) bad.push(`no record: ${listed(left, 20)}`);
    if (p.capped) warn.push(`only the first ${MAX_TREE} files were compared; add folders to "exclude"`);
    if (!p.git) {
      const f = join(p.dir, "ledger.jsonl"), want = {}; let prev = null;
      if (existsSync(f)) for (const l of readFileSync(f, "utf8").trimEnd().split("\n")) { let e; try { e = JSON.parse(l); } catch { bad.push("the ledger has a damaged line"); break; } if (e.after !== prev) { bad.push("the ledger was edited"); break; } prev = hash(l); want[e.id] = e.hash; }
      const have = Object.fromEntries(records(p).map((r) => [r.d.id, recordHash(r.text)]));
      for (const [i, x] of Object.entries(want)) if (!have[i]) bad.push(`record ${i} is missing`); else if (have[i] !== x) bad.push(`record ${i} was altered after it was written`);
      for (const i of Object.keys(have)) if (!want[i]) bad.push(`record ${i} was not written by this tool`);
    }
    return { bad, warn };
  }
  if (p.external) refuse("records are kept outside this repository, so a range cannot be checked");
  const { missing, bad: b2, warn: w2 } = range(p, base, h);
  bad.push(...b2); warn.push(...w2);
  const words = { none: "no record", part: "part of this change has no record", later: "changed after it was recorded" };
  for (const m of missing) (isMinor(p, m.path) ? warn : bad).push(`${words[m.kind]}: ${m.path}`);
  if (missing.some((m) => !isMinor(p, m.path))) bad.push(`to record what is already committed, on this branch: ${cmd(p)} add --base ${base} (then commit the record)`);
  return { bad, warn };
}
// What a range of commits changed and whether its records explain it.
function range(p, base, h) {
  const bad = [], warn = [], missing = [];
  const top = git(p.root, ["rev-parse", "--verify", `${h || "HEAD"}^{commit}`]), from = git(p.root, ["merge-base", base, top]);
  const names = git(p.root, ["diff", "--name-status", "-z", "--no-renames", from, top]).split("\0").filter(Boolean), changed = [];
  for (let i = 0; i + 1 < names.length; i += 2) { const [x] = strip(p, [names[i + 1]]); if (x) changed.push([names[i][0], x]); }
  const isRec = (x) => x.startsWith(p.rel + "/") && x.endsWith(".md") && !x.startsWith(`${p.rel}/tool/`);
  const names2 = new Set(strip(p, git(p.root, ["ls-tree", "-r", "-z", "--name-only", "--full-name", top, "--", p.rel]).split("\0")));
  const inRange = [], ids = new Set(), gone = [];
  const explains = (old, d) => !!old?.incomplete && !d.incomplete && old.id === d.id && JSON.stringify(old.files) === JSON.stringify(d.files); // a deferred record may get its words later, never other code
  for (const [st, x] of changed) {
    if (!isRec(x) || x === `${p.rel}/README.md`) continue;
    const now = st === "D" ? null : git(p.root, ["show", `${top}:${gitPrefix(p)}${x}`]), was = st === "A" ? null : git(p.root, ["show", `${from}:${gitPrefix(p)}${x}`]);
    if (st === "D") { gone.push([x, parseRecord(git(p.root, ["show", `${from}:${gitPrefix(p)}${x}`]))]); continue; }
    if (x.startsWith(`${p.rel}/reviews/`)) { if (was) bad.push(`an earlier review was altered: ${x}`); continue; }
    if (was && recordHash(was) !== recordHash(now) && !explains(parseRecord(was), parseRecord(now) || {})) { bad.push(`an earlier record was altered: ${x}`); continue; }
    const d = parseRecord(now);
    if (!d) { bad.push(`not a readable record: ${x}`); continue; }
    const odd = statusLines(now).filter((l) => !STATUS_LINE.test(l.trim()));
    if (odd.length) bad.push(`the status block of ${x} holds something else`);
    for (const l of statusLines(now)) {
      const to = l.match(/\]\(([^)]+)\)/)?.[1]; if (!to) continue;
      const file = slash(relative(p.root, resolve(p.root, dirname(x), decodeURI(to))));
      if (!isRec(file) || !names2.has(file)) bad.push(`${x} says it was changed by a record that is not there`);
    }
    if (was) continue;
    if ([...names2].filter((n) => n !== x && isRec(n) && !n.startsWith(`${p.rel}/reviews/`) && n.endsWith(`_${d.id.slice(-6)}.md`) && basename(n).startsWith(d.day)).length) { bad.push(`another record has the same id as ${x}`); continue; }
    if (ids.has(d.id)) { bad.push(`two records share the id ${d.id}: ${x}`); inRange.splice(0, inRange.length, ...inRange.filter((y) => y.id !== d.id)); continue; }
    ids.add(d.id); inRange.push(d);
    if (d.incomplete) warn.push(`still needs its explanation: ${d.title}`);
    for (const r of d.relations || []) if (!ID.test(r.id) || !r.file || r.file.includes("..") || at(p, top, `${p.rel}/${r.file}`) === null) bad.push(`${d.id} points to a record that is not there: ${r.id}`);
  }
  for (const [x, old] of gone) {
    const i = inRange.findIndex((d) => explains(old, d));
    if (i < 0) bad.push(`an earlier record or review was deleted: ${x}`); else inRange.splice(i, 1);
  }
  for (const [, x] of changed) {
    if (!audited(p, x)) continue;
    if (x === CONFIG_FILE || x.startsWith(`${p.rel}/tool/`)) warn.push(`the audit log's own settings or tool changed: ${x}`);
    const fs = inRange.flatMap((d) => d.files.filter((f) => f.path === x)), a = at(p, from, x), b = at(p, top, x);
    if (sensitive(x)) { if (sizeOf(a) !== sizeOf(b) && !fs.some((f) => f.size === sizeOf(b))) missing.push({ path: x, kind: fs.length ? "later" : "none" }); continue; }
    if ((a?.h ?? null) === (b?.h ?? null)) { if (!fs.length) warn.push(`only its permissions, line endings or a linked repository changed, so there is nothing to record: ${x}`); continue; }
    if (!explained(sig(a), sig(b), fs)) missing.push({ path: x, kind: !fs.length ? "none" : fs.some((f) => (f.after ?? null) === (b?.h ?? null)) ? "part" : "later", before: a, after: b });
  }
  return { bad, warn, missing, recs: inRange.map((d) => ({ d })), from, top };
}
function rangeGaps(p, base, only) {
  if (!p.git || p.external) refuse("--base needs records kept in a git repository", 2);
  const { missing, recs, from, top } = range(p, base), list = steps(p, [`${from}..${top}`]);
  const out = [];
  for (const m of missing) {
    if (only && !only.includes(m.path)) continue;
    if (sensitive(m.path)) { const c = at(p, top, m.path); out.push({ path: m.path, sensitive: true, size: sizeOf(c), status: c ? "changed" : "deleted", before: null, after: null }); continue; }
    const ids = list.flatMap((c) => c.files.filter((f) => f.path === m.path).flatMap((f) => [f.was, f.now])), get = blobs(p, ids);
    const g = gapOf(p, m.before, m.after, recs, m.path, (hh) => kept(p, hh) ?? ids.map(get).find((c) => c?.h === hh) ?? null);
    if (g) out.push({ path: m.path, ...g, record: null, status: !g.before ? "added" : !g.after ? "deleted" : "changed" });
  }
  return out;
}

export function review(p, id, o) {
  if (!["ai", "person"].includes(o.by)) refuse("--by ai | person", 2);
  if (!VERDICTS.includes(o.verdict)) refuse(`--verdict ${VERDICTS.join(" | ")}`, 2);
  if (!o.note || o.note.trim().length < 12) refuse("--note: say what the verdict rests on");
  const r = byId(p, id);
  if (o.by === "ai" && !o.session) refuse("--session is needed for an ai review, so the author cannot review their own work", 2);
  if (o.by === "ai" && o.session === r.d.session) refuse("this session wrote the record; an ai review must come from a fresh session");
  const ai = whoIs(p, o.session), s = stamp(), agent = !!(process.env.CLAUDECODE || o.session);
  const v = { v: 1, record: id, record_hash: recordHash(r.text), at: s.iso, by: o.by, name: o.by === "person" ? oneLine(o.name || person(p)) : ai.assistant.startsWith("none") ? "AI, tool not reported" : ai.assistant, ...(o.by === "ai" ? { model: o.model || (ai.model && ai.model !== "not reported" ? ai.model : "not reported") } : {}), verdict: o.verdict, entered: agent ? "typed by an assistant" : "typed at a terminal", session: o.session || "" };
  const f = join(p.dir, "reviews", s.day.slice(0, 7), `${id}_${o.by}_${s.time.replace(":", "")}-${randomBytes(2).toString("hex")}.md`);
  mkdirSync(dirname(f), { recursive: true });
  v.note = prose(o.note);
  writeFileSync(f, [`# Review: ${titleCase(o.verdict)}`, "", `**Of:** [${r.d.title.replace(/[[\]]/g, "")}](${encodeURI(slash(relative(dirname(f), r.file)))})  `, `**By:** ${v.name} (${o.by === "ai" ? `AI, model ${v.model}` : "a person"}; ${v.entered}), ${s.day} ${s.time} (${s.zone})`, "", v.note, "", "```json", JSON.stringify(v, null, 1), "```", ""].join("\n"), { flag: "wx" });
  return f;
}

// ---- hooks ------------------------------------------------------------------------------------------------------

export function editedPaths(input) {
  const t = input.tool_input || {}, out = [];
  if (typeof t.file_path === "string") out.push(t.file_path);
  if (typeof t.notebook_path === "string") out.push(t.notebook_path);
  if (input.tool_name === "apply_patch") for (const m of String(t.command ?? t.input ?? "").matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) out.push(resolve(input.cwd || ".", m[1].trim()));
  return out;
}
// Session start does not always say which model answers; the end of the assistant's own transcript does.
function seeModel(p, id, file) {
  const s = session(p, id); if (!s || typeof file !== "string") return;
  let fd; try {
    fd = openSync(file, "r"); const size = fstatSync(fd).size, n = Math.min(size, 131072), b = Buffer.alloc(n); readSync(fd, b, 0, n, size - n);
    const m = [...b.toString("utf8").matchAll(/"model":"([A-Za-z0-9][\w.:[\]-]{2,59})"/g)].at(-1)?.[1];
    if (m && m !== s.model) writeWhole(join(p.local, "sessions", `${id}.json`), JSON.stringify({ ...s, model: m }), 0o600);
  } catch { /* the model is a detail */ } finally { if (fd !== undefined) closeSync(fd); }
}
// Another checkout inside this folder (a git worktree, a nested repository) keeps its own log.
const nested = (p, x) => { for (let d = dirname(x); d !== "."; d = dirname(d)) if (existsSync(join(p.root, d, ".git"))) return true; return false; };
export function hook(event, input, tool) {
  const root = findRoot(process.env.CLAUDE_PROJECT_DIR || input.cwd);
  if (!root) return null;
  const p = open(root), id = String(input.session_id || "");
  if (!SESSION.test(id) || p.cfg.integration === "manual") return null;
  if (event !== "start") seeModel(p, id, input.transcript_path);
  if (event === "edit") {
    for (const f of editedPaths(input)) { const x = projectPath(p, f); if (x && audited(p, x) && !nested(p, x)) log(p, id, { p: x }); }
    const c = input.tool_input?.command;
    if (p.cfg.level === "heavy" && typeof c === "string" && input.tool_name !== "apply_patch") {
      const m = c.match(TEST_RE);
      if (m) log(p, id, { run: scrub(m[1]).slice(0, 60), ok: /Failure$/.test(input.hook_event_name || "") ? "failed" : /[|;]|\|\|/.test(c.slice(m.index + m[0].length)) || input.tool_input.run_in_background ? "ran (result not certain)" : "passed" });
    }
    return null;
  }
  if (event === "start") {
    const first = !session(p, id);
    startSession(p, id, { model: typeof input.model === "string" ? input.model.slice(0, 60) : input.model?.id, tool });
    tidy(p);
    const left = first ? pending(p, null).filter((c) => !isMinor(p, c.path)) : [];
    // Once a day, in the first session: changes from earlier days that nobody has reviewed.
    const today = stamp().day, seenDay = join(p.local, "sessions", "review-day"); let due = 0;
    if (first && p.cfg.review !== "off" && !(existsSync(seenDay) && readFileSync(seenDay, "utf8") === today)) {
      const rv = reviewsOf(p); due = records(p, { since: stamp(new Date(Date.now() - 14 * 864e5)).day }).filter((r) => r.d.day < today && r.d.area !== "minor" && !rv[r.d.id]).length;
      writeWhole(seenDay, today, 0o600);
    }
    return { context: `This project keeps an audit log (${p.cfg.level}). When you finish a separate change, record it; the code, files, time and author are filled in for you. Mid-work, save a reason with: ${cmd(p)} note --session ${id} "<why>".\n${howTo(p, id, [])}${left.length ? `\nChanged before this session, with no record: ${listed(left)}. Mention it to the user; do not invent reasons for work you did not do.` : ""}${due ? `\n${due} recorded change${due === 1 ? "" : "s"} from earlier days ${due === 1 ? "has" : "have"} no review. Tell the user once, in a line, that they can ask to see them or have them audited.` : ""}` };
  }
  if (event === "stop") {
    if (!session(p, id)) startSession(p, id, { tool });
    // Same files with the same content as when everything last had a record: nothing to look up.
    const files = () => hash([...new Set([...dirty(p), `HEAD ${p.headNow ?? ""}`, ...journal(p, id).map((e) => e.p).filter(Boolean)])].sort().map((x) => { if (x.startsWith("HEAD ")) return x; const c = onDisk(p, x); return `${x}\0${c ? c.h : ""}`; }).join("\n"));
    const calm = join(p.local, "sessions", `${id}.calm`), state = files();
    if (existsSync(calm) && readFileSync(calm, "utf8") === state) return null;
    let left = settle(p, id);
    const minor = left.filter((c) => isMinor(p, c.path));
    if (minor.length) minorRecord(p, id, minor);
    left = left.filter((c) => !isMinor(p, c.path));
    if (!left.length) { writeWhole(calm, state, 0o600); return null; }
    if (input.stop_hook_active) return null;
    const mark = join(p.local, "sessions", `${id}.asked`), key = hash(left.map((c) => `${c.path}\0${c.after?.h ?? ""}`).join("\n"));
    if (existsSync(mark) && readFileSync(mark, "utf8") === key) return null;
    writeWhole(mark, key, 0o600);
    const stale = left.filter((c) => drifted(p, c, id)), fresh = left.filter((c) => !stale.includes(c));
    if (!fresh.length) return { block: ["audit-log: you edited code after recording it.", ...recheck(p, stale)].join("\n") };
    const seen = fresh.filter((c) => !c.unseen), unseen = fresh.filter((c) => c.unseen);
    return { block: [seen.length ? `audit-log: these changes have no record yet: ${listed(seen)}.` : "audit-log:", unseen.length ? `Changed since this session began, but not by an editing tool (a command, or someone else): ${listed(unseen)}. Record them only if they are your work; otherwise leave them.` : "", howTo(p, id, fresh), ...(stale.length ? recheck(p, stale) : []), "If the work is still in progress and you are only pausing to ask something, say so and go on; it stays on the list."].filter(Boolean).join("\n") };
  }
  return null;
}
function tidy(p) { // local working files older than 45 days
  const old = Date.now() - 45 * 864e5;
  for (const d of ["journal", "sessions"]) { const x = join(p.local, d); if (existsSync(x)) for (const f of readdirSync(x)) { const y = join(x, f); try { if (statSync(y).mtimeMs < old) rmSync(y); } catch { /* in use */ } } }
}

// ---- command line -----------------------------------------------------------------------------------------------

const VALUE = ["model", "step", "class", "session", "files", "area", "reason", "by", "verdict", "note", "name", "base", "head", "format", "since", "until", "id", "out", "apply", "config-from", ...LIGHT, ...OPTIONAL, ...Object.keys(RELATIONS)];
const FLAG = ["staged", "global", "open", "help", "with-files", "codex", "json", "still-true"];
export function parse(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const [k, eq] = [a.slice(2).split("=")[0], a.includes("=") ? a.slice(a.indexOf("=") + 1) : null];
    if (FLAG.includes(k) && eq === null) o[k] = true;
    else if (k === "files") { const v = eq ?? argv[++i]; if (v === undefined) refuse("--files needs a value", 2); (o.files ??= []).push(...(existsSync(v) ? [v] : v.split(","))); }
    else if (VALUE.includes(k)) { const v = eq ?? argv[++i]; if (v === undefined) refuse(`--${k} needs a value`, 2); if (k in RELATIONS) (o[k] ??= []).push(...v.split(",")); else o[k] = v; }
    else refuse(`unknown option --${k}; see --help`, 2);
  }
  return o;
}
const stdin = () => { try { return readFileSync(0, "utf8").replace(/^\uFEFF/, ""); } catch { return ""; } };
// `field: text` lines, a field's text running on until the next known field. JSON is read too, but assistants' permission
// checks stop at a quote after a brace, so the lines are what the tool asks for.
export function readFields(text) {
  const t = text.trim();
  if (!t) refuse("nothing on stdin: give `field: text` lines", 2);
  if (t.startsWith("{")) { try { return JSON.parse(t); } catch (e) { refuse(`the JSON on stdin cannot be read: ${e.message}`, 2); } }
  const d = {}, known = new Set([...LIGHT, ...OPTIONAL]); let k = null;
  for (const l of t.split(/\r?\n/)) {
    const m = l.match(/^([a-z_]+):(?:\s+(.*))?$/);
    if (m && known.has(m[1])) { k = m[1]; if (k in d) refuse(`${k} is given twice`, 2); d[k] = m[2] ?? ""; }
    else if (!k) refuse(`the first line must be a field, for example "type: fix" (got "${scrub(l).slice(0, 40)}")`, 2);
    else d[k] += `\n${l}`;
  }
  for (const x of Object.keys(d)) d[x] = d[x].trim();
  return d;
}
const say = (t) => process.stdout.write(t + "\n");

export async function main(argv) {
  const [c, ...rest] = argv;
  if (!c || c === "--help" || c === "help") { say(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 19).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); return 0; }
  if (c === "--version") { say(VERSION); return 0; }
  if (c === "hook") {
    // A broken audit never stops work: any error is one line on stderr and exit 0.
    try {
      let input; try { input = JSON.parse(stdin()); } catch { return 0; }
      const r = hook(rest[0], input, rest[1] === "codex" ? "Codex" : "Claude Code");
      if (r?.block) say(JSON.stringify({ decision: "block", reason: r.block }));
      if (r?.context) say(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: r.context } }));
    } catch (e) {
      const m = `audit-log: ${String(e.message).split("\n")[0]}`;
      if (rest[0] === "edit") process.stderr.write(m + "\n"); else say(JSON.stringify({ systemMessage: `${m}. Changes could not be checked; run status to see what has no record.` }));
    }
    return 0;
  }
  const o = parse(rest);
  if (!o.session && SESSION.test(process.env.CLAUDE_CODE_SESSION_ID || "")) o.session = process.env.CLAUDE_CODE_SESSION_ID;
  if (["setup", "uninstall"].includes(c)) return (await import("./audit-setup.mjs")).main(c, o, say);
  if (c === "config") {
    const root = findRoot(), file = o.global ? globalConfigFile() : root ? join(root, CONFIG_FILE) : refuse("no audit log here; use --global, or run setup first");
    const own = readSettings(file);
    for (const kv of o._) {
      const i = kv.indexOf("="); if (i < 1) refuse("use key=value", 2);
      const k = kv.slice(0, i); let v = kv.slice(i + 1);
      if (DEFAULTS[k] && typeof DEFAULTS[k] === "object") { try { v = JSON.parse(v); } catch { refuse(`${k} must be JSON`, 2); } }
      const bad = checkSetting(k, v); if (bad) refuse(bad, 2);
      if (!o.global && GLOBAL_ONLY.includes(k)) refuse(`${k} is a personal setting: add --global`, 2);
      own[k] = v;
    }
    if (o._.length) writeWhole(file, JSON.stringify(own, null, 2) + "\n");
    if (o._.includes("feedback=auto")) say((await import("./audit-feedback.mjs")).consentText());
    const now = { ...DEFAULTS, ...readSettings(globalConfigFile()), ...(root ? readSettings(join(root, CONFIG_FILE)) : {}) }, g = readSettings(globalConfigFile()), l = root ? readSettings(join(root, CONFIG_FILE)) : {};
    for (const k of Object.keys(CHOICES).concat("dir", "person")) say(`${k} = ${now[k] || "(from git)"}  [${k in l && !GLOBAL_ONLY.includes(k) ? "this project" : k in g ? "your default" : "built in"}]`);
    if (o._.some((x) => x.startsWith("integration=")) && !o.global) say("Run setup again so the hooks match the new integration.");
    return 0;
  }
  if (c === "check" && o["config-from"]) { // CI: the settings of the base commit judge the change
    const root = realpathSync(process.cwd()), t = git(root, ["show", `${o["config-from"]}:${git(root, ["rev-parse", "--show-prefix"]) || ""}${CONFIG_FILE}`], { ok: true });
    if (t === null) { say("audit-log: the base has no audit log yet; checking starts with the next change"); return 0; }
    let d; try { d = JSON.parse(t); } catch { refuse("the base's settings are not valid JSON"); }
    return verdictOf(check(open(root, { settings: validSettings(d, CONFIG_FILE) }), o));
  }
  const p = project();
  switch (c) {
    case "add": {
      const fields = {}; for (const k of [...LIGHT, ...OPTIONAL]) if (k in o) fields[k] = o[k];
      if (!Object.keys(fields).length) Object.assign(fields, readFields(stdin()));
      const r = add(p, fields, { ...o, session: o.session, files: o.files?.map((x) => x.trim()).filter(Boolean), withFiles: o["with-files"] });
      say(`recorded ${r.d.id}: ${slash(relative(p.root, r.file))} (${r.d.files.length} file${r.d.files.length === 1 ? "" : "s"})`);
      const t = r.relations.filter((x) => x.how === "touches");
      if (t.length) say(`Earlier records on the same code: ${t.map((x) => `${x.id} "${x.title}"`).join("; ")}. If this one changes, replaces, removes or reverts one of them, run: ${cmd(p)} link ${r.d.id} --updates|--replaces|--removes|--reverts <id>`);
      return 0;
    }
    case "link": return locked(p, () => {
      const r = byId(p, o._[0]); let n = 0;
      if (!openRecords(p).some((x) => x.d.id === r.d.id)) refuse("that record is already fixed (committed, merged or reviewed); write a new one with the link");
      const d = { ...r.d, relations: r.d.relations.slice() }, fields = d.fields; delete d.fields;
      for (const how of Object.keys(RELATIONS)) for (const x of o[how] ?? []) { const old = byId(p, x); if (x === r.d.id) refuse("a record cannot replace itself"); d.relations = d.relations.filter((y) => y.id !== x); d.relations.unshift({ how, id: x, title: old.d.title, file: slash(relative(p.dir, old.file)) }); mark(p, old, how, d, r.file); n++; }
      if (!n) refuse("say how: --updates | --replaces | --removes | --reverts <id>", 2);
      const text = r.text.replace(/\r\n?/g, "\n"), sec = ["## Earlier records this builds on", "", ...d.relations.map((x) => `- ${RELATIONS[x.how] ?? "Same code as"}: ${linkTo(p, d, x)}`), ""].join("\n");
      const cut = /^## Earlier records this builds on\n[\s\S]*?(?=^## |^_Edits after|^<details>)/m;
      let t2 = cut.test(text) ? text.replace(cut, () => sec + "\n") : text.replace(/^(?=## The code$|<details>)/m, () => sec + "\n");
      const i = t2.lastIndexOf(DATA); t2 = t2.slice(0, i) + [DATA, "```json", JSON.stringify({ ...d, fields }, null, 1), "```", "", "</details>", ""].join("\n");
      writeWhole(r.file, t2);
      if (!p.git) appendFileSync(join(p.dir, "ledger.jsonl"), JSON.stringify({ id: d.id, hash: recordHash(t2), after: ledgerTip(p) }) + "\n");
      say(`linked ${n}`); return 0;
    });
    case "defer": {
      if (!o.reason || o.reason.trim().length < 8) refuse('--reason "<why it cannot wait>"', 2);
      const r = add(p, { type: "enhancement", feature: "Needs explanation", title: "Saved without its explanation", what: "Not yet explained.", why: `Deferred: ${o.reason}` }, { session: o.session, staged: o.staged, incomplete: true });
      say(`saved ${r.d.id} as incomplete; finish it with: ${cmd(p)} refresh ${r.d.id} and the same fields as add on stdin`); return 0;
    }
    case "refresh": {
      const r = byId(p, o._[0]);
      const free = openRecords(p).some((x) => x.d.id === r.d.id);
      if (!free && !r.d.incomplete) refuse("that record is already fixed (committed, merged or reviewed); write a new one that updates it");
      const words = {}; for (const k of [...LIGHT, ...OPTIONAL]) if (k in o) words[k] = o[k];
      if (!Object.keys(words).length && (r.d.incomplete || o.json)) Object.assign(words, readFields(stdin()));
      say(slash(relative(p.root, locked(p, () => {
        const list = free ? movedOn(p, r, o.staged) : []; // once fixed, only its words may be added
        const f = refresh(p, r, list, { still: o["still-true"], words: Object.keys(words).length ? Object.fromEntries(Object.entries(words).map(([k, v]) => [k, scrub(v)])) : undefined });
        if (Object.keys(words).length && r.d.title !== undefined && (words.title || words.feature || words.type)) return retitle(p, load(f));
        return f;
      })))); return 0;
    }
    case "note": { const t = o._.join(" ").trim(); if (t.length < 4) refuse('note "<why>"', 2); if (o.session && !SESSION.test(o.session)) refuse("--session has characters it cannot have", 2); log(p, o.session || "hand", { note: scrub(t).slice(0, 400) }); say("noted"); return 0; }
    case "status": {
      const left = pending(p, o.session), inc = records(p).filter((r) => r.d.incomplete);
      say(`level ${p.cfg.level}, integration ${p.cfg.integration}, ${p.git ? "git" : "no git"}, records in ${p.rel ?? p.dir}`);
      for (const c of left) say(`  no record: ${c.path} (${c.status}${isMinor(p, c.path) ? ", minor" : ""})`);
      for (const r of inc) say(`  needs its explanation: ${r.d.id}`);
      const w = (await import("./audit-setup.mjs")).health(p); for (const x of w) say(`  ! ${x}`);
      const scan = gaps(p, { limit: 200 }), g = scan.list;
      for (const x of g.slice(0, 20)) say(`  committed without a record: ${x.path} (${x.commit.slice(0, 7)}); record it with: ${cmd(p)} add --base ${(x.parent || "").slice(0, 12)} --files "${x.path}"`);
      if (g.length > 20) say(`  … and ${g.length - 20} more`);
      if (!left.length && !inc.length && !g.length) say(scan.capped ? "  every change in the last 200 commits has a record; a report checks further back" : "  every change has a record"); else if (left.some((c) => drifted(p, c, null))) recheck(p, left.filter((c) => drifted(p, c, null))).forEach((x) => say(x));
      if (left.some((c) => !isMinor(p, c.path) && !drifted(p, c, null))) say(howTo(p, o.session, left));
      return 0;
    }
    case "report-problem": return (await import("./audit-feedback.mjs")).auto(o, say);
    case "review": say(slash(relative(p.root, review(p, o._[0], o)))); return 0;
    case "gate": { const r = gate(p); for (const l of r.lines) process.stderr.write(l + "\n"); return r.ok ? 0 : 1; }
    case "check": return verdictOf(check(p, o));
    case "report": return (await import("./audit-report.mjs")).main(p, o, say);
    default: refuse(`unknown command "${c}"; see --help`, 2);
  }
}
function verdictOf({ bad, warn }) {
  for (const w of warn) say(`audit-log: note: ${w}`);
  for (const b of bad) say(`audit-log: ${b}`);
  say(bad.length ? `audit-log: ${bad.length} problem${bad.length === 1 ? "" : "s"}` : "audit-log: every change has a record");
  return bad.length ? 1 : 0;
}
function retitle(p, r) { // a deferred record gets its real name once it is explained
  const d = { ...r.d }, F = d.fields; delete d.fields;
  Object.assign(d, { type: F.type, feature: oneLine(F.feature), short: oneLine(F.title) });
  d.title = [titleCase(d.area), d.feature, TYPE_WORD[d.type], d.short].join(" · ");
  let t = r.text.replace(/^# .*$/m, () => `# ${d.title}`).replace(/^\| \*\*Kind of change\*\* \|.*$/m, () => `| **Kind of change** | ${cell(`${TYPE_WORD[d.type]} · ${titleCase(d.area)} · ${d.feature}`)} |`);
  t = t.slice(0, t.lastIndexOf(DATA)) + [DATA, "```json", JSON.stringify({ ...d, fields: F }, null, 1), "```", "", "</details>", ""].join("\n");
  const to = recordPath(p, d);
  writeWhole(to, t); if (to !== r.file) rmSync(r.file);
  if (!p.git) appendFileSync(join(p.dir, "ledger.jsonl"), JSON.stringify({ id: d.id, hash: recordHash(t), after: ledgerTip(p) }) + "\n");
  return to;
}

const isMain = (() => { try { return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }).catch((e) => { process.stderr.write(`audit-log: ${e instanceof Refusal ? e.message : `unexpected error: ${e.message}`}\n`); process.exitCode = e.code === 2 || e.code === 1 ? e.code : 1; });
