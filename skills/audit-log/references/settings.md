# Settings

## Contents

- Where settings live
- All settings
- Areas
- Teams
- Private records for a public project
- Typical set-ups

## Where settings live

| Place | Set with | Holds |
|---|---|---|
| Your defaults, `~/.skillera/audit-log.json` | `config --global key=value` | Used by every project that does not say otherwise |
| The project, `.audit-log.json` | `config key=value` or `setup key=value` | Shared with everyone on the project; wins over your defaults |

`config` on its own prints each setting and where it comes from. Setup copies your defaults into a new project, so later
changes to your defaults do not alter projects already set up.

## All settings

| Key | Values, default first | Meaning |
|---|---|---|
| `level` | `light`, `heavy` | How much each record holds |
| `integration` | `light`, `heavy`, `manual` | How firmly it is enforced. Run `setup` again after changing it |
| `minor` | `one-line`, `skip`, `full` | Documentation, lock files and generated files: an automatic note, nothing, or a normal record |
| `minor_paths` | list of patterns | What counts as minor |
| `exclude` | list of patterns | What is not audited at all. Built in: installed packages, `dist`, caches, logs. In a folder without git also `bin`, `build`, `out` and `target`; with git, `.gitignore` decides about those. Setup and every report print the list |
| `areas` | names with patterns | The folders records are sorted into |
| `review` | `both`, `ai`, `person`, `off` | Whose verdict a record needs to count as reviewed |
| `dir` | `audit` | The records folder |
| `feedback` | `ask`, `auto`, `off` | Problem reports about this skill. Yours only: a project cannot set it |
| `person` | your git name | The name on your records. Yours only |

Lists and areas are JSON: `config 'exclude=["**/dist/**","**/generated/**"]'`. A list replaces the built-in one.

## Areas

Built in: `database`, `mobile`, `infrastructure`, `application`. The first area with a matching pattern wins, so end with a
catch-all. Example for a Windows app with a web service:

```json
{ "areas": {
  "database": ["**/*.sql", "Data/Migrations/**"],
  "desktop": ["src/Desktop/**"],
  "service": ["src/Service/**"],
  "application": ["**"] } }
```

## Teams

Records are separate files with random ids, so two people never edit the same one. Each record names the person, the
assistant, the model and the session. Commit `.audit-log.json`, `audit/` and `.claude/settings.json`; each teammate's Claude
Code asks them once to trust the project's hooks. A commit check lives in each copy of the repository, so with
`integration=heavy` each person runs `setup` once, unless the project keeps its git hooks in a shared folder.

A git name can be set to anything. If identity must be provable, require signed commits.

## Private records for a public project

`setup dir=C:/Records/my-app` (any absolute path) keeps records, tool and settings out of the repository. You agree to the
folder on your own computer; a cloned project cannot choose one for you. There is no pull request check in this mode.

## Typical set-ups

| Project | Settings |
|---|---|
| Solo, moving fast | `level=light integration=light` |
| Team on GitHub, customers' data | `level=heavy integration=heavy`, and make the check required |
| Windows app on one computer, no git | `level=light integration=heavy`, and add `check` to the build |
| Outside auditor wants evidence | `level=heavy integration=heavy review=both` |
