![audit-log: every code change leaves a record that anyone can read, and an auditor can check](skills/audit-log/assets/banner-light.png#gh-light-mode-only)
![audit-log: every code change leaves a record that anyone can read, and an auditor can check](skills/audit-log/assets/banner-dark.png#gh-dark-mode-only)

**A plain-language record of every code change: what changed, why, what was decided and the code itself, written while your
AI assistant works.**

Version 0.1.0 · MIT · an [Agent Skill](https://agentskills.io) by [SkillEra](https://skillera.io)

[Install](#install) · [Quick start](#quick-start) · [What a record holds](#what-a-record-holds) · [Light or heavy](#light-or-heavy) · [Reviewing](#review-the-changes) · [Limits](#limits) · [Safety and privacy](#safety-and-privacy)

![The review page for a sample project: eight changes, two to look at first, a statement of what the report covers, search and filters, then the changes by day](skills/audit-log/assets/report.png)

<sub>The page audit-log builds, here for a made-up bakery project. It is one HTML file that works offline and prints cleanly.</sub>

## Why

AI assistants change code faster than anyone can follow. A week later the code is there, but the reason is gone: which problem
it solved, what else was considered, who asked, whether it worked. Commit messages rarely say, and nobody remembers to write a
change log.

audit-log asks for the record at the moment the change is made, when the reason is still known. Hooks do the asking, so it does
not depend on anyone remembering, person or AI.

![Four steps along one line: a hook notes the edit; the assistant writes what and why, and the script adds the code; with heavy enforcement the commit is checked; a person or another AI reviews whether the change worked](skills/audit-log/assets/how-it-works-light.png#gh-light-mode-only)
![Four steps along one line: a hook notes the edit; the assistant writes what and why, and the script adds the code; with heavy enforcement the commit is checked; a person or another AI reviews whether the change worked](skills/audit-log/assets/how-it-works-dark.png#gh-dark-mode-only)

## What you get

| | | |
|:-:|---|---|
| ![](skills/audit-log/assets/icons/record.png) | **One record per change** | A small dated Markdown file, sorted by area of the project. Plain words first, code last. |
| ![](skills/audit-log/assets/icons/who.png) | **Who, and which AI** | The person, their assistant, the model and the session, so a team can tell whose AI did what. |
| ![](skills/audit-log/assets/icons/decision.png) | **The road not taken** | What was chosen, what was turned down, and because of what. |
| ![](skills/audit-log/assets/icons/hook.png) | **Hooks, not memory** | Edits are noted in the background. A turn that leaves a change unexplained is asked about it before it ends. |
| ![](skills/audit-log/assets/icons/gate.png) | **A check at the gate** | Optional: a commit check, and a pull request check on GitHub. |
| ![](skills/audit-log/assets/icons/chain.png) | **A trail through time** | Later records mark earlier ones as updated, replaced, removed or reverted. |
| ![](skills/audit-log/assets/icons/coverage.png) | **Gaps shown, not hidden** | Every report says what it checked, what it leaves out and which changes have no record. |
| ![](skills/audit-log/assets/icons/review.png) | **Made to be audited** | A page, a spreadsheet, and a packet for an AI auditor, with a verdict kept beside each change. |

It works with **GitHub**, with **plain git**, and in a **folder with no version control**, such as a Windows app that lives on
one computer.

## Install

Needs **Node 20 or newer**. `git` is optional. Nothing else is installed.

In Claude Code:

```
/plugin install audit-log@audit-log-skill --marketplace KDavidP1987/audit-log-skill
```

Or copy the `audit-log` folder into your assistant's skills folder:

| Assistant | Folder | Asks for records |
|---|---|---|
| Claude Code | `~/.claude/skills/audit-log/` | Yes, with hooks |
| Codex | `~/.codex/skills/audit-log/` | With hooks, if you ask for the Codex hooks during setup |
| Cursor | `~/.cursor/skills/audit-log/` | No hooks. Use heavy enforcement, so the commit check catches changes |
| Claude Desktop | Settings › Capabilities › Skills, upload a zip of the folder | No hooks. It can write and review records |

## Quick start

1. **Set it up.** In your project, say *"set up an audit log here"*. You see every file it would add or change, and nothing is
   written until you say yes.
2. **Start a new session and work as usual.** When a change is finished, its record is written.
3. **Look back.** Say *"show me what changed today and why"*.

| Say | You get |
|---|---|
| "Show me what changed since Monday" | The page and the spreadsheet, with the changes that need attention first |
| "Audit the changes not reviewed yet" (in a new session) | A verdict on each: effective, concern, ineffective or cannot tell |
| "Make the records more detailed" | Heavy records from now on |
| "I also deleted a duplicate row in the live database" | A record of a change that is in no file |
| "Remove the audit log" | The hooks and checks are taken out; the records stay |

## What a record holds

![One record opened in the review page: a warning that it was replaced later, what changed, why, the problem, and the decision with what was chosen, what was not and because of what, beside the date, person, assistant, branch, commit and files](skills/audit-log/assets/record.png)

<sub>A heavy record from the sample. A reviewer raised a concern and a later change replaced it, so it says so at the top.</sub>

The assistant writes only what a person would know. The script collects the rest: time, person, model, files, the lines taken out
and put in, the function around them, and test commands it saw run. A light record in full:

```
type: fix
feature: Checkout
title: Quantity counted in the total
what: The order total now multiplies each price by how many were ordered.
why: Customers who ordered two of something were charged for one.
```

Every field, with good and weak examples: [references/record.md](skills/audit-log/references/record.md).

## Light or heavy

Two settings, chosen separately, for one project or for all of yours.

| | Light (the default) | Heavy |
|---|---|---|
| **Detail** `level` | What, why and the code | Also the problem, the options, how it works as input, processing and output, risks, tests, and how to undo it |
| **Enforcement** `integration` | The assistant's hooks | Also a git commit check, and a pull request check on GitHub |

A solo project might take light and light. A team handling customers' data might take heavy and heavy. A Windows app without git
might take light detail and heavy enforcement, with `check` in its build. All settings, areas and teams:
[references/settings.md](skills/audit-log/references/settings.md).

**What it costs.** On a 10,000-file project on a Windows PC, noting an edit took about 0.1 s in the background, and the end of a
turn 0.2 to 0.6 s. A light record is roughly 100 to 150 words of model output.

## Review the changes

- **The page:** search, filter by area, kind or review, print. It opens with what to look at first.
- **The spreadsheet:** one row per change, and a sheet on what the report covers.
- **The AI packet:** the records and the instructions for a fresh session to audit them. An assistant is told never to review its
  own work. How to audit, for a person or an AI: [references/auditing.md](skills/audit-log/references/auditing.md).

## What it adds to your project

| File | For |
|---|---|
| `audit/` | The records, a guide to reading them, and the script, so teammates install nothing |
| `.audit-log.json` | The settings |
| `.claude/settings.json` | The hooks, and permission for the record commands |
| `AGENTS.md` or `CLAUDE.md` | A short note for assistants without hooks |
| Git pre-commit hook, `.github/workflows/audit-log.yml` | Heavy enforcement only, where they apply |

Your own hooks and settings stay. It adds marked blocks and removes only those.

## Limits

- **It proves a record exists and matches the code.** It cannot prove that the reason given is true. That is what reviews are for.
- **Local checks can be skipped on purpose.** On GitHub, make the pull request check required.
- **It cannot see changes in live systems** that nobody records.
- **New.** It has been run in real Claude Code sessions on Windows. The Codex hooks follow Codex's documentation and have not been
  proven in a real session.

What each layer catches and misses: [references/enforcement.md](skills/audit-log/references/enforcement.md).

## Safety and privacy

- **Local.** It sends nothing anywhere, except a problem report about the skill itself. That holds only a step name, an error type
  and version numbers, and it is a public GitHub issue from your account. It is sent only after you agree to its text, or
  automatically if you choose that (`config --global feedback=auto`). `feedback=off` ends the offers.
- **Secrets.** Files such as `.env` and keys are named, never copied. Values that look like secrets are blanked out. That is a
  safety net, not a promise: do not type secrets into a record.
- **Records are as public as the project.** For a public repository, keep them elsewhere with `dir=<absolute path>`.

## Verify

From the skill's folder:

```
node scripts/audit-selftest.mjs
```

It prints `PASS n / n` after about a minute. It builds scratch projects with git, without git and with a simulated pull request,
and checks among other things that a change without a record is refused, that an altered or deleted record is caught, and that
planted passwords and keys reach no record or report.

## License

MIT

[![validate](https://github.com/KDavidP1987/audit-log-skill/actions/workflows/validate.yml/badge.svg)](https://github.com/KDavidP1987/audit-log-skill/actions/workflows/validate.yml)
[![plugin 0.1.0](https://img.shields.io/badge/plugin-0.1.0-1F3A5F)](.claude-plugin/plugin.json)
[![license MIT](https://img.shields.io/badge/license-MIT-2E7D6B)](LICENSE)

---

An [Agent Skill](https://agentskills.io) by [SkillEra](https://skillera.io) · released from the skill's development lab; issues and pull requests are welcome here.
