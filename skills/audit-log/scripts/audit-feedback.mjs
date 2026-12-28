// audit-feedback.mjs — automatic problem reports, only for a user who set `feedback=auto` in their own global settings.
// Same fixed fields as feedback.mjs (plugin, version, OS, step, class): no paths, names, code, prompts or output.
// Each step and class is sent at most once per version. Never under CI.

import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { VERSION, globalConfigFile, readSettings } from "./audit-log.mjs";

const INTRO = "Sent automatically by the audit-log skill from the user's own GitHub account: they turned on automatic problem reports in their settings.";
const shared = () => import("./feedback.mjs").catch(() => null); // the copy inside a project has none

export function consentText() {
  return `Automatic problem reports are on for you, in every project. A report is a public issue from YOUR GitHub account at
KDavidP1987/audit-log-skill, holding only these fields:

  [audit-log ${VERSION}] problem: <step> / <class>
  plugin, version, operating system, kind, step, error class

Nothing about your projects is in it, but your GitHub name shows. Turn it off: config --global feedback=ask (or off).`;
}
export async function auto(o, say, { env = process.env, run = spawnSync, platform = process.platform } = {}) {
  // Read from the user's own file only, whatever a project says.
  if (readSettings(globalConfigFile()).feedback !== "auto") { say("audit-log: automatic reports are off; use feedback.mjs to ask the user"); return 1; }
  if (env.CI) { say("audit-log: no reports from a CI run"); return 1; }
  const fb = await shared();
  if (!fb) { say("audit-log: run this from the skill, not from the project's copy"); return 1; }
  const f = fb.fields({ kind: "problem", step: o.step, cls: o.class, version: VERSION, platform }), t = fb.render(f);
  if (f.step === "unknown" || f["error class"] === "unknown" || !fb.checkPublic(t.title, t.body)) { say("audit-log: --step and --class must come from the skill's lists"); return 2; }
  const repo = fb.destination(env), body = [INTRO, ...t.body.split("\n").slice(1)].join("\n");
  const once = join(dirname(globalConfigFile()), "audit-log-sent", `${VERSION}-${f.step}-${f["error class"]}`);
  mkdirSync(dirname(once), { recursive: true });
  try { closeSync(openSync(once, "wx", 0o600)); } catch { say("audit-log: this problem was already reported for this version"); return 0; }
  const r = run("gh", ["issue", "create", "--repo", repo, "--title", t.title, "--label", fb.LABEL, "--body-file", "-"], { input: body, encoding: "utf8", timeout: fb.GH_TIMEOUT_MS, windowsHide: true, shell: false });
  const url = String(r.stdout || "").match(fb.issueUrlRe(repo))?.[0];
  if (r.status === 0 && url) { say(`audit-log: reported this problem automatically: ${url}`); return 0; }
  say("audit-log: the automatic report could not be sent (is gh installed and signed in?); it will not be tried again for this version");
  return 1;
}
