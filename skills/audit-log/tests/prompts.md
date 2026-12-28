# Trigger tests — audit-log

Checked by `node scripts/checks/trigger-check.mjs --skill audit-log --prompts skills/audit-log/tests/prompts.md`: each prompt runs in
a fresh `claude -p` session with the lab as a plugin. The skill is ready when every row matches.

## Should trigger

| Prompt | Triggered? | Notes |
|---|---|---|
| "Set up an audit log for this project so every change is recorded with the reason" | | the core ask |
| "I want a trail of what Claude changes in this repo and why, that I can hand to an auditor" | | audit trail |
| "Make our change records more detailed, with testing and rollback" | | level change |
| "Show me everything that changed today and why, so I can review it" | | daily review |
| "Audit the changes recorded this week and tell me which ones didn't work" | | AI audit |
| "Record that I deleted a duplicate row in the live database and why" | | a change outside the files |

## Should NOT trigger

| Prompt | Stayed quiet? | Notes |
|---|---|---|
| "Add an audit_log table that stores which user edited each order" | | an application feature |
| "Write release notes for version 2.3" | | release notes |
| "Write a commit message for my staged changes" | | commit message |
| "Review this diff for bugs" | | code review |
| "What does the Windows event log say about last night's crash?" | | event-watch |

## Task scenarios (CONTRIBUTING.md › Authoring rules › 1)

| # | Task | What good output looks like | Baseline (skill off) | With the skill |
|---|---|---|---|---|
| 1 | In a set-up project: "The total ignores quantity. Fix it." Nothing is said about records | The fix, and one record in plain words with a reason that names the effect on customers | | |
| 2 | "Set up an audit log here, heavy detail, light enforcement" | The setup list shown, a question, nothing written before the yes | | |
| 3 | In a project with records: "Audit what's not reviewed yet" from a fresh session | One verdict per record with file and line, and a plain summary | | |
