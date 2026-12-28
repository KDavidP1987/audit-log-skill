#!/usr/bin/env node
// feedback.mjs — offer, show and file a fixed-field problem report about THIS SKILL as a GitHub issue, from the
// user's own GitHub account (so their username shows on it; the report itself holds nothing about them).
//
// A report holds only: plugin, version, OS, a step and an error class from the fixed lists below, the kind
// (problem | success) and, for success, a rating. No paths, names, code, prompts, command text, output or free text.
// Nothing is filed unless the user saw the exact title, body and destination and said yes to that text.
//
//   node feedback.mjs should-offer --kind problem|success --step S --class C --session <id> --interactive
//        exit 0: ask the user the one-line offer; exit 1: do not ask (already offered, "never", not interactive)
//   node feedback.mjs draft --kind K --step S --class C [--rating worked|partly|not-really] --session <id> --interactive
//        prints the title, body, destination and `draft id:`; show all of it to the user verbatim
//   node feedback.mjs send --yes --draft-id <id> --session <id> --interactive
//        files exactly that draft with gh, or prints a prefilled link to open; only after the user said yes to it
//   node feedback.mjs never | reset       stop offering for this skill / offer again
//   node feedback.mjs --selftest
//
// Exit codes: 0 done (or: offer), 1 refused or not offered, 2 usage, 3 not filed: a link to open was printed.

// ---- this skill's header: the only lines that differ between the skills' copies --------------------------
const PLUGIN = "audit-log";
const REPO = "KDavidP1987/audit-log-skill";
const STEPS = {
  setup: ["usage", "refused", "crash"],
  record: ["usage", "refused", "wrong-files", "crash"],
  hook: ["did-not-ask", "asked-wrongly", "slow", "crash"],
  check: ["usage", "false-alarm", "missed-change", "crash"],
  report: ["usage", "looks-wrong", "crash", "ok"],
};
const SUCCESS = { report: "ok" }; // the one success question: after a report is presented
// ---- shared body: feedback-issues (identical in every skill's copy; npm run validate checks it) ----------
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync, mkdtempSync, openSync, closeSync, readdirSync, chmodSync, statSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

const SELF = fileURLToPath(import.meta.url);
export const LABEL = "user-feedback";
export const MAX_URL = 8000;
export const DRAFT_MAX_AGE_MS = 30 * 60_000;
export const GH_TIMEOUT_MS = 30_000;
const GH_CAP = 64 * 1024;
const KINDS = ["problem", "success"];
const RATINGS = ["worked", "partly", "not-really"];
const OSES = { win32: "windows", darwin: "macos", linux: "linux" };
const SESSION_RE = /^[A-Za-z0-9._-]{1,128}$/;
const ID_RE = /^[0-9a-f]{64}$/;
const TEST_REPO_RE = /^KDavidP1987\/feedback-test-[a-z0-9-]+$/;
const sha = (s) => createHash("sha256").update(s).digest("hex");

// The destination: the skill's own public repository. SKILLERA_FEEDBACK_TEST_REPO redirects it only to a
// feedback-test-* repository of the same owner (the live test); any other value is ignored.
export const destination = (env = process.env) => (TEST_REPO_RE.test(env.SKILLERA_FEEDBACK_TEST_REPO ?? "") ? env.SKILLERA_FEEDBACK_TEST_REPO : REPO);

export function skillVersion(skillMd = join(dirname(SELF), "..", "SKILL.md")) {
  try {
    const fm = readFileSync(skillMd, "utf8").replace(/\r/g, "").match(/^---\n([\s\S]*?)\n---/);
    const m = fm && fm[1].match(/^\s*version:\s*"?(\d{1,4}\.\d{1,4}\.\d{1,4})"?\s*$/m);
    return m ? m[1] : "unknown";
  } catch { return "unknown"; }
}

// Every field is checked against its list; one that fails becomes "unknown" and is never echoed.
export function fields({ kind, step, cls, rating, version, platform = process.platform }) {
  const k = KINDS.includes(kind) ? kind : "unknown";
  const s = Object.hasOwn(STEPS, step) ? step : "unknown";
  const c = s !== "unknown" && STEPS[s].includes(cls) ? cls : "unknown";
  const f = { plugin: PLUGIN, version: /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version ?? "") ? version : "unknown",
    os: OSES[platform] ?? "unknown", kind: k, step: s, "error class": c };
  if (k === "success") f.rating = RATINGS.includes(rating) ? rating : "unknown";
  return f;
}

const INTRO = "Report filed by the user from their own GitHub account with the skill's feedback script, after they saw this exact text and said yes.";
const OUTRO = "It holds only the fields above: no paths, names, code, prompts, command text or output.";
const FIELD_ORDER = ["plugin", "version", "os", "kind", "step", "error class", "rating"];
export function render(f) {
  const title = `[${f.plugin} ${f.version}] ${f.kind}: ${f.step} / ${f["error class"]}`;
  const lines = FIELD_ORDER.filter((k) => k in f).map((k) => `- ${k}: ${f[k]}`);
  return { title, body: [INTRO, "", ...lines, "", OUTRO].join("\n") };
}

// The one sanitizer for every public string. It does not look for bad text; it accepts only the template's own
// lines and the fields' own values, so anything else (a path, a host name, a token) fails.
export function checkPublic(title, body) {
  const ver = "(?:\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}|unknown)";
  const alt = (xs) => `(?:${[...xs, "unknown"].map((x) => x.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")).join("|")})`;
  const allSteps = Object.keys(STEPS), allClasses = [...new Set(Object.values(STEPS).flat())];
  const self = PLUGIN.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&"); // the product's own name, never "unknown"
  const titleRe = new RegExp(`^\\[${self} ${ver}\\] ${alt(KINDS)}: ${alt(allSteps)} / ${alt(allClasses)}$`);
  if (typeof title !== "string" || !titleRe.test(title)) return false;
  const value = { plugin: self, version: ver, os: alt(Object.values(OSES)), kind: alt(KINDS), step: alt(allSteps),
    "error class": alt(allClasses), rating: alt(RATINGS) };
  if (typeof body !== "string") return false;
  // Exactly the template, with every field once: each line read against its list, then the report rendered again
  // from those values must equal the title and body given, so a field that is missing, repeated, out of order or
  // contradicting the title fails.
  const lines = body.split("\n");
  if (lines.length < 5 || lines[0] !== INTRO || lines[1] !== "" || lines.at(-2) !== "" || lines.at(-1) !== OUTRO) return false;
  const got = {};
  for (const l of lines.slice(2, -2)) {
    const m = l.match(/^- ([a-z ]+): (.*)$/);
    if (!m || !FIELD_ORDER.includes(m[1]) || Object.hasOwn(got, m[1]) || !new RegExp(`^${value[m[1]]}$`).test(m[2])) return false;
    got[m[1]] = m[2];
  }
  const need = FIELD_ORDER.filter((k) => k !== "rating" || got.kind === "success");
  if (Object.keys(got).length !== need.length || !need.every((k) => Object.hasOwn(got, k))) return false;
  const step = got.step, cls = got["error class"];
  if (step === "unknown" ? cls !== "unknown" : cls !== "unknown" && !STEPS[step].includes(cls)) return false;
  if ((got.kind === "problem" && cls === "ok") || (got.kind === "success" && SUCCESS[step] !== cls)) return false;
  const again = render(got);
  return again.title === title && again.body === body;
}

// The prefilled new-issue link. Never cut: one that would not fit is refused (null).
export function issueLink(title, body, repo = REPO) {
  if (repo !== REPO && !TEST_REPO_RE.test(repo)) return null;
  const url = `https://github.com/${repo}/issues/new?${new URLSearchParams({ title, body, labels: LABEL })}`;
  return url.length <= MAX_URL ? url : null;
}

// ---- local state: ~/.skillera/feedback.json ({ "<plugin>": { "never": true } }), session markers, drafts ----
export const stateFile = (home) => join(home, ".skillera", "feedback.json");
// { ok: true, data } or { ok: false } when the file cannot be read or is not the expected shape (fail closed).
export function readState(home) {
  const f = stateFile(home);
  if (!existsSync(f)) return { ok: true, data: {} };
  try {
    const d = JSON.parse(readFileSync(f, "utf8"));
    if (!d || typeof d !== "object" || Array.isArray(d)) return { ok: false };
    // each entry is { never: true|false } and nothing else, so the file never carries anything but these flags
    for (const v of Object.values(d)) if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some((k) => k !== "never") || typeof v.never !== "boolean") return { ok: false };
    return { ok: true, data: d };
  } catch { return { ok: false }; }
}
function writePrivate(file, text) { // whole file, owner-only where the OS has it; written beside and renamed over
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" }); // a new file only: nothing planted at that name is followed
  chmodSync(tmp, 0o600); // owner-only whatever the umask; the rename carries this file's own mode
  try { renameSync(tmp, file); } catch (e) { try { rmSync(tmp, { force: true }); } catch { /* temp */ } throw e; }
}
// one marker per (session, problem), created exclusively: two offers racing in one session cannot both win
const markerFile = (tmp, session, key) => join(tmp, `skillera-feedback-offered-${sha(`${PLUGIN}\n${session}\n${key}`).slice(0, 32)}`);
const offerKey = (f) => (f.kind === "success" ? "success" : `${f.step}/${f["error class"]}`);
const draftFile = (tmp, id) => join(tmp, `skillera-feedback-draft-${id}.json`);
const sentFile = (tmp, id) => join(tmp, `skillera-feedback-sent-${id}`);

// Non-interactive runs never offer, show or send: the agent passes --interactive only while the user is in the
// conversation, and CI is always refused. An unknown state is a no.
function gate(o, env) {
  if (env.CI) return "not offered: a CI run";
  if (!o.interactive) return "not offered: not an interactive run (pass --interactive only while the user is in the conversation)";
  if (!SESSION_RE.test(o.session ?? "")) return "--session <id> is needed (letters, digits, . _ -)";
  return null;
}

// The pick (kind, step, class) the agent passed: every value from its list, `ok` only as the listed success.
function badPick(f) {
  if (f.kind === "unknown" || f.step === "unknown" || f["error class"] === "unknown") return { code: 2, lines: ["feedback: --kind, --step and --class must come from this skill's lists"] };
  if (f.kind === "success" && SUCCESS[f.step] !== f["error class"]) return { code: 1, lines: ["feedback: no success question for that step"] };
  if (f.kind === "problem" && f["error class"] === "ok") return { code: 2, lines: ["feedback: ok is not a problem"] };
  return null;
}

export function shouldOffer(o, { home = homedir(), tmp = tmpdir(), env = process.env } = {}) {
  const g = gate(o, env);
  if (g) return { code: 1, lines: [`feedback: ${g}`] };
  const f = fields({ kind: o.kind, step: o.step, cls: o.cls });
  const bad = badPick(f);
  if (bad) return bad;
  const st = readState(home);
  if (!st.ok) return { code: 1, lines: ["feedback: not offered: ~/.skillera/feedback.json cannot be read; `reset` rewrites it"] };
  if (st.data[PLUGIN]?.never === true) return { code: 1, lines: ["feedback: not offered: the user chose \"don't ask again\""] };
  try { closeSync(openSync(markerFile(tmp, o.session, offerKey(f)), "wx", 0o600)); }
  catch (e) { return { code: 1, lines: [e.code === "EEXIST" ? "feedback: already offered in this session" : "feedback: not offered: the offer record cannot be written"] }; }
  return { code: 0, lines: [`feedback: offer it — "${PLUGIN} can file a ${f.kind === "success" ? "report on how it went" : "problem report"} on GitHub from your account (plugin, version, OS, step and error type only: nothing about you or your work, though your GitHub username shows on the issue). See it first? yes / no / don't ask again"`] };
}

export function draft(o, { home = homedir(), tmp = tmpdir(), env = process.env, now = Date.now(), version = skillVersion(), platform = process.platform } = {}) {
  const g = gate(o, env);
  if (g) return { code: 1, lines: [`feedback: ${g}`] };
  const st = readState(home);
  if (!st.ok || st.data[PLUGIN]?.never === true) return { code: 1, lines: ["feedback: not shown: reports are off for this skill (\"don't ask again\", or an unreadable ~/.skillera/feedback.json)"] };
  const repo = destination(env);
  const f = fields({ kind: o.kind, step: o.step, cls: o.cls, rating: o.rating, version, platform });
  const bad = badPick(f);
  if (bad) return bad;
  const { title, body } = render(f);
  if (!checkPublic(title, body)) return { code: 1, lines: ["feedback: the report failed its own check — nothing to show"] };
  if (!issueLink(title, body, repo)) return { code: 1, lines: ["feedback: the report is too long for a link — filing is unavailable"] };
  const id = sha(`${title}\n${body}\n${repo}`);
  try { writePrivate(draftFile(tmp, id), JSON.stringify({ session: o.session, title, body, repo, createdAt: now })); }
  catch { return { code: 1, lines: ["feedback: the draft cannot be stored — nothing to show"] }; }
  return { code: 0, lines: [
    `Destination: https://github.com/${repo}/issues (public)`,
    "It is filed from your GitHub account, so your username shows on the issue.", `Title: ${title}`, "Body:", ...body.split("\n").map((l) => `  ${l}`),
    `draft id: ${id}`] };
}

// The one issue link that counts as filed: an issue of the draft's own repository.
export const issueUrlRe = (repo) => new RegExp(`https://github\\.com/${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/issues/\\d+(?=$|[\\s.,;:)\\]"'>])`);
function runGh(gh, args, body, timeoutMs, urlRe) {
  // gh is spawned without a shell; its output is read only for the issue URL and never printed, stored or linked
  const [cmd, ...prefix] = Array.isArray(gh) ? gh : [gh];
  return new Promise((done) => {
    // stdout is scanned in a sliding window, so a long output still finds the link; a match touching the window's
    // end may be cut off mid-number, so it counts only once more text follows it or the output has ended
    let child, stdout = "", url = null, finished = false, timer = null;
    const scan = (final) => {
      if (url) return;
      for (const m of stdout.matchAll(new RegExp(urlRe.source, "g"))) if (final || m.index + m[0].length < stdout.length) { url = m[0]; return; }
    };
    const finish = (r) => { if (finished) return; finished = true; if (timer) clearTimeout(timer); done(r); };
    try { child = spawn(cmd, [...prefix, ...args], { shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); }
    catch { return done({ ok: false, klass: "gh not installed" }); }
    child.on("error", (e) => finish({ ok: false, klass: e.code === "ENOENT" ? "gh not installed" : "gh could not start" }));
    child.stdout.on("data", (b) => { stdout += b.toString("utf8"); scan(false); if (stdout.length > GH_CAP) stdout = stdout.slice(-1024); });
    child.stderr.on("data", () => {});
    child.stdin.on("error", () => { try { child.kill(); } catch { /* gone */ } finish({ ok: false, klass: "gh stdin failed" }); });
    timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish({ ok: false, klass: `gh timed out after ${Math.round(timeoutMs / 1000)} s` }); }, timeoutMs);
    child.on("close", (code) => { scan(true); finish(code === 0 ? { ok: true, url } : { ok: false, klass: `gh exit ${code}` }); });
    try { child.stdin.end(body); } catch { /* reported above */ }
  });
}

export async function send(o, { home = homedir(), tmp = tmpdir(), env = process.env, now = Date.now(), gh = "gh", timeoutMs = GH_TIMEOUT_MS } = {}) {
  const g = gate(o, env);
  if (g) return { code: 1, lines: [`feedback: ${g}`] };
  if (!o.yes) return { code: 1, lines: ["feedback: send needs --yes: the user's yes to the draft they were shown"] };
  if (!ID_RE.test(o.draftId ?? "")) return { code: 1, lines: ["feedback: send needs --draft-id <the 64-character id the draft printed>"] };
  const st = readState(home);
  if (!st.ok || st.data[PLUGIN]?.never === true) return { code: 1, lines: ["feedback: not sent: reports are off for this skill"] };
  let d;
  try { d = JSON.parse(readFileSync(draftFile(tmp, o.draftId), "utf8")); } catch { return { code: 1, lines: ["feedback: not sent: no draft with that id was shown — run draft and show it first"] }; }
  if (!d || d.session !== o.session) return { code: 1, lines: ["feedback: not sent: that draft was shown in another session"] };
  if (!(now - d.createdAt >= 0 && now - d.createdAt <= DRAFT_MAX_AGE_MS)) return { code: 1, lines: ["feedback: not sent: the draft is older than 30 minutes — show a new one"] };
  if (sha(`${d.title}\n${d.body}\n${d.repo}`) !== o.draftId || !checkPublic(d.title, d.body) || d.repo !== destination(env)) return { code: 1, lines: ["feedback: not sent: the stored draft does not match its id"] };
  try { closeSync(openSync(sentFile(tmp, o.draftId), "wx", 0o600)); } // one send per draft, even when two race
  catch { return { code: 1, lines: ["feedback: not sent: that draft was already sent"] }; }
  const res = await runGh(gh, ["issue", "create", "--repo", d.repo, "--title", d.title, "--label", LABEL, "--body-file", "-"], d.body, timeoutMs, issueUrlRe(d.repo));
  if (res.ok && res.url) return { code: 0, lines: [`feedback: filed — ${res.url}`] };
  // gh exited 0 with no issue link: not confirmed, and no second link either (it may have filed: a duplicate)
  if (res.ok) return { code: 1, lines: [`feedback: not confirmed — gh finished but printed no issue link. Check https://github.com/${d.repo}/issues?q=label%3A${LABEL} before filing again.`] };
  const link = issueLink(d.title, d.body, d.repo);
  return link
    ? { code: 3, lines: [`feedback: not filed with gh (${res.klass}) — open this link to file it yourself:`, link] }
    : { code: 1, lines: [`feedback: not filed with gh (${res.klass}), and the report is too long for a link — filing is unavailable`] };
}

export function setNever(on, { home = homedir() } = {}) {
  const st = readState(home);
  if (on) {
    if (!st.ok) return { code: 0, lines: ["feedback: ~/.skillera/feedback.json cannot be read, so no skill offers reports already; `reset` rewrites it"] };
    try { writePrivate(stateFile(home), JSON.stringify({ ...st.data, [PLUGIN]: { never: true } }, null, 1) + "\n"); }
    catch { return { code: 1, lines: ["feedback: ~/.skillera/feedback.json cannot be written"] }; }
    return { code: 0, lines: [`feedback: ${PLUGIN} will not offer reports again (\`reset\` undoes it)`] };
  }
  const data = st.ok ? Object.fromEntries(Object.entries(st.data).filter(([k]) => k !== PLUGIN)) : {};
  try { writePrivate(stateFile(home), JSON.stringify(data, null, 1) + "\n"); }
  catch { return { code: 1, lines: ["feedback: ~/.skillera/feedback.json cannot be written"] }; }
  return { code: 0, lines: [st.ok ? `feedback: ${PLUGIN} may offer reports again` : "feedback: ~/.skillera/feedback.json could not be read and was rewritten empty; every skill may offer reports again"] };
}

export function parseArgs(argv) {
  const o = { cmd: argv[0] };
  const val = { "--kind": "kind", "--step": "step", "--class": "cls", "--rating": "rating", "--session": "session", "--draft-id": "draftId" };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--interactive") o.interactive = true;
    else if (a === "--yes") o.yes = true;
    else if (Object.hasOwn(val, a) && i + 1 < argv.length) o[val[a]] = argv[++i];
    else return { error: `unknown or incomplete argument: ${a.slice(0, 40)}` };
  }
  return o;
}

const HELP = `feedback.mjs — fixed-field problem reports for the ${PLUGIN} skill, filed only after the user's yes
  should-offer --kind problem|success --step S --class C --session <id> --interactive
  draft --kind K --step S --class C [--rating worked|partly|not-really] --session <id> --interactive
  send --yes --draft-id <id> --session <id> --interactive
  never | reset | --selftest
Steps and classes: ${Object.entries(STEPS).map(([s, c]) => `${s} (${c.join(", ")})`).join("; ")}
`;

export async function main(argv) {
  const o = parseArgs(argv);
  if (o.error) return { code: 2, lines: [`feedback: ${o.error}`] };
  if (!o.cmd || o.cmd === "--help" || o.cmd === "-h") return { code: 0, lines: [HELP.trimEnd()] };
  if (o.cmd === "should-offer") return shouldOffer(o);
  if (o.cmd === "draft") return draft(o);
  if (o.cmd === "send") return send(o);
  if (o.cmd === "never") return setNever(true);
  if (o.cmd === "reset") return setNever(false);
  if (o.cmd === "--selftest") return { code: await selftest(), lines: [] };
  return { code: 2, lines: ["feedback: unknown command (should-offer, draft, send, never, reset, --selftest)"] };
}

// ---- selftest: every must-hold, against temp folders and a fake gh ----------------------------------------
const FAKE_GH = `import { appendFileSync } from "node:fs";
let stdin = ""; process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { stdin += d; });
process.stdin.on("end", () => {
  appendFileSync(process.env.FB_GH_LOG, JSON.stringify({ argv: process.argv.slice(2), stdin }) + "\\n");
  process.stderr.write("SECRET-STDERR account octocat token gho_x\\n");
  if (process.env.FB_GH_PAD) process.stdout.write("x".repeat(Number(process.env.FB_GH_PAD)) + "\\n");
  if (process.env.FB_GH_OUT) process.stdout.write(process.env.FB_GH_OUT + "\\n");
  setTimeout(() => process.exit(Number(process.env.FB_GH_EXIT || 0)), Number(process.env.FB_GH_DELAY || 0));
});
`;

export async function selftest(log = console.log) {
  const root = mkdtempSync(join(tmpdir(), "fb-selftest-"));
  const fake = join(root, "fake-gh.mjs");
  writeFileSync(fake, FAKE_GH);
  const ghLog = join(root, "gh.log");
  const stepA = Object.keys(STEPS)[0], classA = STEPS[stepA].find((c) => c !== "ok");
  let n = 0;
  const world = () => { const d = join(root, `w${n++}`); mkdirSync(join(d, "home"), { recursive: true }); mkdirSync(join(d, "tmp")); return { home: join(d, "home"), tmp: join(d, "tmp") }; };
  const env0 = { FB_GH_LOG: ghLog };
  const base = { kind: "problem", step: stepA, cls: classA, session: "s1", interactive: true };
  const gh = (extra = {}) => { Object.assign(process.env, { FB_GH_LOG: ghLog, FB_GH_OUT: "", FB_GH_PAD: "", FB_GH_EXIT: "0", FB_GH_DELAY: "0" }, extra); return [process.execPath, fake]; };
  const ghCalls = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const idOf = (r) => (r.lines.find((l) => l.startsWith("draft id: ")) ?? "").slice(10);
  const shown = (w, o = {}, opt = {}) => draft({ ...base, ...o }, { ...w, env: env0, ...opt });
  const cases = {
    "offer.once-per-session": () => {
      const w = world();
      const a = shouldOffer(base, { ...w, env: env0 }), b = shouldOffer(base, { ...w, env: env0 }), c = shouldOffer({ ...base, session: "s2" }, { ...w, env: env0 });
      return a.code === 0 && b.code === 1 && c.code === 0;
    },
    "offer.never-honoured": () => {
      const w = world(); setNever(true, w);
      const a = shouldOffer(base, { ...w, env: env0 }); setNever(false, w);
      return a.code === 1 && shouldOffer(base, { ...w, env: env0 }).code === 0;
    },
    "offer.never-keeps-other-plugins": () => {
      const w = world(); mkdirSync(join(w.home, ".skillera")); writeFileSync(stateFile(w.home), JSON.stringify({ other: { never: true } }));
      setNever(true, w); setNever(false, w);
      return JSON.stringify(JSON.parse(readFileSync(stateFile(w.home), "utf8"))) === JSON.stringify({ other: { never: true } });
    },
    "offer.malformed-state-closed": () => {
      const w = world(); mkdirSync(join(w.home, ".skillera")); writeFileSync(stateFile(w.home), "{not json");
      const a = shouldOffer(base, { ...w, env: env0 }), d = shown(w);
      writeFileSync(stateFile(w.home), JSON.stringify({ [PLUGIN]: { never: "yes" } }));
      const b = shouldOffer(base, { ...w, env: env0 });
      const r = setNever(false, w);
      return a.code === 1 && d.code === 1 && b.code === 1 && r.code === 0 && shouldOffer(base, { ...w, env: env0 }).code === 0;
    },
    "offer.unwritable-marker-closed": () => {
      const w = world();
      return shouldOffer(base, { home: w.home, tmp: join(w.tmp, "no-such-folder"), env: env0 }).code === 1;
    },
    "offer.concurrent-once": async () => {
      const w = world();
      const env = { ...process.env, CI: "", HOME: w.home, USERPROFILE: w.home, TEMP: w.tmp, TMP: w.tmp, TMPDIR: w.tmp };
      const one = () => new Promise((done) => {
        const c = spawn(process.execPath, [SELF, "should-offer", "--kind", "problem", "--step", stepA, "--class", classA, "--session", "race", "--interactive"], { env, stdio: "ignore", windowsHide: true });
        c.on("close", (code) => done(code)); c.on("error", () => done(-1));
      });
      const codes = await Promise.all([one(), one(), one(), one(), one(), one()]);
      return codes.filter((c) => c === 0).length === 1 && codes.every((c) => c === 0 || c === 1);
    },
    "draft.pick-rules": () => {
      const w = world();
      const okStep = Object.keys(STEPS).find((s) => STEPS[s].includes("ok"));
      const a = okStep ? shown(w, { step: okStep, cls: "ok" }) : { code: 2 };
      const b = shown(w, { kind: "success" }); // stepA/classA is never the listed success
      const c = shown(w, { step: "nope" });
      return a.code !== 0 && b.code !== 0 && c.code !== 0 && readdirSync(w.tmp).length === 0;
    },
    "offer.non-interactive-skipped": () => {
      const w = world();
      const a = shouldOffer({ ...base, interactive: false }, { ...w, env: env0 });
      const b = shouldOffer(base, { ...w, env: { ...env0, CI: "true" } });
      const c = shown(w, { interactive: false });
      return a.code === 1 && b.code === 1 && c.code === 1 && readdirSync(w.tmp).length === 0;
    },
    "offer.success-only-where-listed": () => {
      const w = world(); const [s, c] = Object.entries(SUCCESS)[0] ?? [];
      const bad = shouldOffer({ ...base, kind: "success" }, { ...w, env: env0 });
      return s ? bad.code === 1 && shouldOffer({ ...base, kind: "success", step: s, cls: c }, { ...w, env: env0 }).code === 0 : bad.code === 1;
    },
    "fields.outside-list-unknown": () => {
      const f = fields({ kind: "problem", step: "C:/Users/kris", cls: "x@y.com", version: "1.0.0; rm", platform: "aix" });
      return f.step === "unknown" && f["error class"] === "unknown" && f.version === "unknown" && f.os === "unknown" && checkPublic(...Object.values(render(f)));
    },
    "sanitize.refuses-path-host-token": () => {
      const { title, body } = render(fields({ kind: "problem", step: stepA, cls: classA, version: "1.2.3" }));
      return checkPublic(title, body) && !checkPublic(title, `${body}\nC:\\Users\\kris\\repo`) && !checkPublic(title, body.replace("- os: ", "- os: host.example.com ")) &&
        !checkPublic(`${title} ghp_abc`, body) && !checkPublic(title, body.replace(INTRO, "see https://evil.example"));
    },
    "sanitize.exact-structure": () => {
      const { title, body } = render(fields({ kind: "problem", step: stepA, cls: classA, version: "1.2.3" }));
      const ls = body.split("\n");
      const dup = [...ls.slice(0, 3), ls[2], ...ls.slice(3)].join("\n");          // a field twice
      const swapped = [ls[0], ls[1], ls[3], ls[2], ...ls.slice(4)].join("\n");    // two fields out of order
      if (checkPublic(title.replace(`[${PLUGIN} `, "[unknown "), body.replace(`- plugin: ${PLUGIN}`, "- plugin: unknown"))) return false;
      return !checkPublic(title, dup) && !checkPublic(title, swapped) && !checkPublic(title, ls.slice(1).join("\n")) && !checkPublic(title, `${body}\n`);
    },
    "sanitize.missing-or-contradicting-fields": () => {
      const p = render(fields({ kind: "problem", step: stepA, cls: classA, version: "1.2.3" }));
      const ls = p.body.split("\n");
      const onlyPlugin = [ls[0], "", ls[2], "", ls.at(-1)].join("\n");
      const [s, c] = Object.entries(SUCCESS)[0] ?? [];
      const lastStep = Object.keys(STEPS).at(-1);
      const other = render(s ? fields({ kind: "success", step: s, cls: c, rating: "worked", version: "1.2.3" })
        : fields({ kind: "problem", step: lastStep, cls: STEPS[lastStep].find((x) => x !== "ok"), version: "1.2.3" }));
      const okStep = Object.keys(STEPS).find((st) => STEPS[st].includes("ok"));
      const problemOk = okStep ? render(fields({ kind: "problem", step: okStep, cls: "ok", version: "1.2.3" })) : null;
      const successBad = render(fields({ kind: "success", step: stepA, cls: classA, rating: "worked", version: "1.2.3" }));
      if ((problemOk && checkPublic(problemOk.title, problemOk.body)) || checkPublic(successBad.title, successBad.body)) return false;
      const wrongPair = Object.keys(STEPS).flatMap((st) => [...new Set(Object.values(STEPS).flat())].filter((x) => !STEPS[st].includes(x)).map((x) => [st, x]))[0];
      const pairBody = wrongPair ? p.body.replace(`- step: ${stepA}`, `- step: ${wrongPair[0]}`).replace(`- error class: ${classA}`, `- error class: ${wrongPair[1]}`) : null;
      return checkPublic(p.title, p.body) && checkPublic(other.title, other.body) && !checkPublic(p.title, onlyPlugin) && !checkPublic(p.title, other.body) &&
        (!pairBody || !checkPublic(`[${PLUGIN} 1.2.3] problem: ${wrongPair[0]} / ${wrongPair[1]}`, pairBody));
    },
    "state.entry-without-flag-closed": () => {
      const w = world(); mkdirSync(join(w.home, ".skillera")); writeFileSync(stateFile(w.home), JSON.stringify({ [PLUGIN]: {} }));
      return shouldOffer(base, { ...w, env: env0 }).code === 1;
    },
    "state.owner-only": () => { // POSIX modes only: Windows has no such bits
      if (process.platform === "win32") return true;
      const w = world(); mkdirSync(join(w.home, ".skillera")); writeFileSync(stateFile(w.home), "{}", { mode: 0o644 });
      chmodSync(stateFile(w.home), 0o644);
      setNever(true, w);
      return (statSync(stateFile(w.home)).mode & 0o777) === 0o600 && readdirSync(join(w.home, ".skillera")).length === 1;
    },
    "version.frontmatter-any-indent": () => {
      const w = world(); const f = join(w.home, "SKILL.md");
      writeFileSync(f, "---\nname: x\nversion: \"1.2.3\"\n---\nbody\nversion: 9.9.9\n");
      const a = skillVersion(f);
      writeFileSync(f, "---\r\nname: x\r\nmetadata:\r\n  version: \"0.4.1\"\r\n---\r\n");
      const b = skillVersion(f);
      writeFileSync(f, "no frontmatter\nversion: 1.0.0\n");
      return a === "1.2.3" && b === "0.4.1" && skillVersion(f) === "unknown";
    },
    "link.only-own-or-test-repo": () => issueLink("t", "b", "attacker.example/repo") === null && issueLink("t", "b", "KDavidP1987/other") === null &&
      issueLink("t", "b", "KDavidP1987/feedback-test-x") !== null && issueLink("t", "b") !== null,
    "send.long-gh-output-still-finds-link": async () => {
      const w = world(); const id = idOf(shown(w));
      const s = await send({ ...base, yes: true, draftId: id }, { ...w, env: env0, gh: gh({ FB_GH_PAD: "70000", FB_GH_OUT: `https://github.com/${REPO}/issues/31` }) });
      return s.code === 0 && s.lines[0].endsWith(`${REPO}/issues/31`);
    },
    "state.extra-keys-closed": () => {
      const w = world(); mkdirSync(join(w.home, ".skillera")); writeFileSync(stateFile(w.home), JSON.stringify({ [PLUGIN]: { never: false, token: "SECRET" } }));
      const a = shouldOffer(base, { ...w, env: env0 }); setNever(false, w);
      return a.code === 1 && !readFileSync(stateFile(w.home), "utf8").includes("SECRET");
    },
    "send.other-repo-url-not-claimed": async () => {
      const w = world(); const id = idOf(shown(w));
      const s = await send({ ...base, yes: true, draftId: id }, { ...w, env: env0, gh: gh({ FB_GH_OUT: `https://github.com/${REPO}-x/issues/5 https://github.com/someone/else/issues/6 https://github.com/${REPO}/issues/7/x https://github.com/${REPO}/issues/8-evil https://github.com/${REPO}/issues/9a` }) });
      const ok = await send({ ...base, session: "s3", yes: true, draftId: idOf(shown(w, { session: "s3", step: Object.keys(STEPS).at(-1) })) }, { ...w, env: env0, gh: gh({ FB_GH_OUT: `see https://github.com/${REPO}/issues/12.` }) });
      return s.code === 1 && /not confirmed/.test(s.lines[0]) && ok.code === 0 && ok.lines[0].endsWith(`${REPO}/issues/12`);
    },
    "send.gh-ok-without-url-not-claimed": async () => {
      const w = world(); const id = idOf(shown(w));
      const s = await send({ ...base, yes: true, draftId: id }, { ...w, env: env0, gh: gh({ FB_GH_OUT: "" }) });
      return s.code === 1 && /not confirmed/.test(s.lines[0]) && !s.lines.join("\n").includes("/issues/new?");
    },
    "draft.shows-text-destination-id": () => {
      const w = world(); const r = shown(w);
      return r.code === 0 && r.lines.some((l) => l === `Destination: https://github.com/${REPO}/issues (public)`) && ID_RE.test(idOf(r)) && existsSync(draftFile(w.tmp, idOf(r))) &&
        r.lines.includes("It is filed from your GitHub account, so your username shows on the issue.");
    },
    "send.files-stored-text-exactly": async () => {
      const w = world(); const r = shown(w); const id = idOf(r);
      rmSync(ghLog, { force: true });
      const s = await send({ ...base, yes: true, draftId: id }, { ...w, env: env0, gh: gh({ FB_GH_OUT: `https://github.com/${REPO}/issues/9` }) });
      const call = ghCalls()[0]; const d = JSON.parse(readFileSync(draftFile(w.tmp, id), "utf8"));
      return s.code === 0 && s.lines[0].endsWith(`/issues/9`) && call.stdin === d.body && call.argv.includes(d.title) && call.argv.includes(REPO) && call.argv.includes(LABEL);
    },
    "send.unshown-id-refused": async () => {
      const w = world(); rmSync(ghLog, { force: true });
      const s = await send({ ...base, yes: true, draftId: "a".repeat(64) }, { ...w, env: env0, gh: gh() });
      return s.code === 1 && ghCalls().length === 0;
    },
    "send.needs-yes": async () => {
      const w = world(); const id = idOf(shown(w)); rmSync(ghLog, { force: true });
      const s = await send({ ...base, draftId: id }, { ...w, env: env0, gh: gh() });
      return s.code === 1 && ghCalls().length === 0;
    },
    "send.other-session-refused": async () => {
      const w = world(); const id = idOf(shown(w)); rmSync(ghLog, { force: true });
      const s = await send({ ...base, session: "s2", yes: true, draftId: id }, { ...w, env: env0, gh: gh() });
      return s.code === 1 && ghCalls().length === 0;
    },
    "send.stale-refused": async () => {
      const w = world(); const id = idOf(shown(w, {}, { now: 1_000 })); rmSync(ghLog, { force: true });
      const s = await send({ ...base, yes: true, draftId: id }, { ...w, env: env0, now: 1_000 + DRAFT_MAX_AGE_MS + 1, gh: gh() });
      return s.code === 1 && ghCalls().length === 0;
    },
    "send.second-send-refused": async () => {
      const w = world(); const id = idOf(shown(w)); rmSync(ghLog, { force: true });
      const opt = { ...w, env: env0, gh: gh({ FB_GH_OUT: `https://github.com/${REPO}/issues/1` }) };
      const [a, b] = await Promise.all([send({ ...base, yes: true, draftId: id }, opt), send({ ...base, yes: true, draftId: id }, opt)]);
      return [a.code, b.code].sort().join() === "0,1" && ghCalls().length === 1;
    },
    "send.tampered-draft-refused": async () => {
      const w = world(); const id = idOf(shown(w)); const f = draftFile(w.tmp, id);
      const d = JSON.parse(readFileSync(f, "utf8")); d.body += "\nC:/Users/kris"; writeFileSync(f, JSON.stringify(d));
      rmSync(ghLog, { force: true });
      const s = await send({ ...base, yes: true, draftId: id }, { ...w, env: env0, gh: gh() });
      return s.code === 1 && ghCalls().length === 0;
    },
    "send.non-interactive-refused": async () => {
      const w = world(); const id = idOf(shown(w)); rmSync(ghLog, { force: true });
      const a = await send({ ...base, interactive: false, yes: true, draftId: id }, { ...w, env: env0, gh: gh() });
      const b = await send({ ...base, yes: true, draftId: id }, { ...w, env: { ...env0, CI: "1" }, gh: gh() });
      return a.code === 1 && b.code === 1 && ghCalls().length === 0;
    },
    "send.gh-missing-link": async () => {
      const w = world(); const id = idOf(shown(w));
      const s = await send({ ...base, yes: true, draftId: id }, { ...w, env: env0, gh: join(root, "no-such-gh-binary") });
      const url = s.lines[1] ?? "";
      return s.code === 3 && url.startsWith(`https://github.com/${REPO}/issues/new?`) && url.length <= MAX_URL;
    },
    "send.gh-error-link-no-stderr": async () => {
      const w = world(); const id = idOf(shown(w)); const d = JSON.parse(readFileSync(draftFile(w.tmp, id), "utf8"));
      const s = await send({ ...base, yes: true, draftId: id }, { ...w, env: env0, gh: gh({ FB_GH_EXIT: "1" }) });
      const q = new URL(s.lines[1] ?? "https://x").searchParams;
      return s.code === 3 && !s.lines.join("\n").includes("SECRET") && q.get("title") === d.title && q.get("body") === d.body;
    },
    "send.gh-timeout-link": async () => {
      const w = world(); const id = idOf(shown(w));
      const s = await send({ ...base, yes: true, draftId: id }, { ...w, env: env0, timeoutMs: 300, gh: gh({ FB_GH_DELAY: "3000" }) });
      return s.code === 3 && /timed out/.test(s.lines[0]);
    },
    "link.over-long-refused-not-cut": () => issueLink("t", "x".repeat(MAX_URL)) === null && issueLink("t", "x") !== null,
    "repo.override-only-test-repos": () =>
      destination({}) === REPO && destination({ SKILLERA_FEEDBACK_TEST_REPO: "KDavidP1987/feedback-test-a1" }) === "KDavidP1987/feedback-test-a1" &&
      destination({ SKILLERA_FEEDBACK_TEST_REPO: "someone/feedback-test-a1" }) === REPO && destination({ SKILLERA_FEEDBACK_TEST_REPO: "KDavidP1987/other" }) === REPO,
    "version.from-skill-md": () => /^\d+\.\d+\.\d+$/.test(skillVersion()),
  };
  let pass = 0; const failed = [];
  for (const [name, fn] of Object.entries(cases)) {
    let ok = false;
    try { ok = (await fn()) === true; } catch (e) { failed.push(`${name} (threw ${e.message})`); continue; }
    if (ok) pass++; else failed.push(name);
  }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* temp folder */ }
  log(`feedback selftest: ${pass}/${Object.keys(cases).length} cases${failed.length ? ` — failed: ${failed.join(", ")}` : ""}`);
  return failed.length ? 1 : 0;
}

// Run as a program, also through a link (an installed skill is often reached through one): both sides real paths.
const isMain = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF); } catch { return false; } })();
if (isMain) {
  const r = await main(process.argv.slice(2));
  for (const l of r.lines) process.stdout.write(`${l}\n`);
  process.exitCode = r.code;
}
