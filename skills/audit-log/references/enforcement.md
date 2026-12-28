# What enforces it, and what cannot be enforced

## Contents

- The layers
- How a record is matched to a change
- What each case gives you
- Other assistants
- Other CI systems and builds
- What nothing here can catch
- Cost

## The layers

| Layer | Setting | When it acts | Can it be avoided? |
|---|---|---|---|
| Assistant hooks | `light` | Notes each edited file in the background. At the end of a turn, asks once for missing records | Yes: hooks can be turned off |
| Commit check | `heavy`, git | Refuses a commit whose files have no matching record, whoever made them | Yes: `git commit --no-verify` |
| Pull request check | `heavy`, GitHub | Fails when a change has no record, or an old record was altered or deleted | Only by someone who can change the branch rules or the workflow |

The pull request check protects nothing until, on GitHub, `audit-log / check` is a required status check and direct pushes
to the main branch are blocked. It uses the tool and settings from before the change, so a change cannot loosen them. A pull
request can still edit the workflow file itself; ask for an owner's approval on `.github/` (CODEOWNERS) if that matters.

## How a record is matched to a change

A change is covered when the recorded steps lead from the old content of a file to the new, or when the recorded line changes add
up to it. The second keeps records valid when branches are merged or rebased. Resolving a conflict by hand is a change of its own
and needs a record. A gap is found even when a later edit to the same file was recorded.

## What each case gives you

| Project | Assistant hooks | Commit check | Shared check |
|---|---|---|---|
| GitHub | yes | yes | yes |
| Git, elsewhere or no remote | yes | yes | run `check --base <ref> --head <ref>` in your CI |
| No version control | yes | no | run `check` in the build; a ledger shows if a record was altered |

Without version control the first setup copies the project's text files into `audit/.local/` so later changes can be
compared. The ledger is on the same computer as the records: it reveals a careless edit, not a determined one.

## Other assistants

Codex CLI has equivalent hooks: `setup --codex`, then trust them once with `/hooks` in Codex. Any other assistant, or a person in
an editor, is caught by the commit check, and a short section in `AGENTS.md` or `CLAUDE.md` tells assistants how to record.

## Other CI systems and builds

```
node audit/tool/audit-log.mjs check --base origin/main --head HEAD     any git CI; fetch the full history
node audit/tool/audit-log.mjs check                                    a folder without git: exit 1 when a record is missing
```

For example, in a `.csproj`: `<Target Name="Audit" BeforeTargets="Build"><Exec Command="node audit/tool/audit-log.mjs check" WorkingDirectory="$(SolutionDir)" /></Target>`,
or in `package.json`: `"prebuild": "node audit/tool/audit-log.mjs check"`.

## What nothing here can catch

- Whether a reason is true. The checks prove a record exists and matches the code. Reviews judge the rest.
- Changes in a live database, dashboard or account that nobody records. Record them with `outside`.
- An edit made and undone before the turn ends. One that was committed and later undone, with no record of either, needs no record any
  more; the report names both commits. The pull request check compares only the start and end of a branch.
- A conflict resolved by hand, at commit time: the local commit check lets merge commits through. The pull request check, `status` and
  the report catch it.
- Commits you make with another git email, or more than 300 in one session, when the turn ends. `status` and the report still find them.
- Lines only put in a different order after a record was written, when the branch is also merged or rebased. Without a merge the
  exact content is compared.
- A change of file permissions, line endings or a linked repository (submodule) alone. The pull request check lists these as notes.
- Edits in another git worktree, by this session. That worktree's own hooks, commit check and pull request check cover them.
- An edit to a secret file that keeps its size.
- Who really sat at the keyboard.

## Cost

Measured on Windows with 10,000 files: noting an edit runs in the background, so nothing waits for it; the end-of-turn check
took about 0.15 seconds with nothing new and 0.6 with changes; writing a record about 0.8. A light record is roughly 100 to
150 words of model output. An edit after recording costs one short question; comments and minor files cost nothing.
