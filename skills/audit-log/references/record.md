# The record

## Contents

- Fields
- Good and weak examples
- What the script adds
- Where records go
- Relations between records
- What is left out of the code copy

## Fields

Light needs the first five. Heavy needs all of them. Any heavy field may be used at light level when it helps.

| Field | Answer in it |
|---|---|
| `type` | `new`, `enhancement`, `fix` or `removal` |
| `feature` | The feature's name as users know it (at most 40 characters) |
| `title` | The change in a few words (at most 90 characters) |
| `what` | What is different now, for someone using the product |
| `why` | What made it necessary: who was affected, what it cost, who asked |
| `problem` | The situation before, with facts: how often, since when, how it was noticed |
| `chosen` | The option taken |
| `rejected` | The options not taken, by name |
| `because` | Why this one and not the others, including what it gives up |
| `solves` | How the choice removes the problem |
| `input` | What the code receives, and from where |
| `process` | What it does with it, step by step |
| `output` | What comes out, and who uses it |
| `affects` | Other features, data, people or systems that depend on this |
| `risk` | What could go wrong: data loss, access, security, privacy, cost, speed |
| `tests` | What was run or tried, and the result |
| `not_tested` | What was not, and why |
| `expected` | How someone can tell later that it worked: a number, a behaviour, a date |
| `undo` | How to go back, and what happens to data already written |
| `origin` | The request, ticket, bug report or person behind it |
| `release` | Released, waiting, behind a switch; when and where |

Optional at any level: `follow_up`, `affected_users`, `outside` (a change made outside the files).

A field that does not apply takes a reason: `none: only wording changed`. An empty value, `n/a`, `TBD`, `as requested` or a
`why` that repeats `what` is refused.

## Good and weak examples

| | Weak | Good |
|---|---|---|
| title | `Fix cart bug` | `Quantity counted in the total` |
| what | `Updated total() to use qty` | `The order total now multiplies each price by how many were ordered.` |
| why | `The total was wrong` | `Customers who ordered two of something were charged for one. Support had three refund requests this week.` |
| because | `Better approach` | `Recalculating on the server is slower by one request, but the browser's number can be changed by the customer.` |
| tests | `Works` | `Ordered 1, 2 and 0 of an item by hand; the unit test for total() passes.` |

## What the script adds

Id, date, time and zone; the person (git name or the `person` setting), the assistant and its model, the session; branch
and starting commit; languages; each file with lines added and removed and a fingerprint before and after; the change
itself with the function around it; at heavy level the whole function afterwards, test commands the hook saw run, and
files that mention the changed ones. A moved file is shown as moved, with only its real edits. The commit that brought a record in is looked up when a report is made.

## Where records go

```
audit/<area>/<year-month>/<date>_<feature>_<type>_<title>_<id>.md
audit/minor/…      automatic notes about documentation, lock files and generated files
audit/reviews/…    verdicts
```

Titles read `Database · Orders · Fix · Duplicate rows removed`, so a search for a feature, an area or a kind of change
finds them. The area is where most of the change is; others are listed under "Also touches".

## Relations between records

| Option | The old record then says | Use when |
|---|---|---|
| `--updates <id>` | Updated in part | Some of what it describes changed; the rest holds |
| `--replaces <id>` | Replaced | The new change does the same job another way |
| `--removes <id>` | Removed | What it describes is gone |
| `--reverts <id>` | Reverted | The code went back to how it was before |

Only the status line of the old record changes. Records on the same code without a stated relation are listed in the new
one as "Same code as".

## What is left out of the code copy

Long changes are cut and say how much is missing; git has the rest. Files that hold secrets by name (`.env`, keys) are
listed with their size only. Secret-looking values become `[redacted]`. Binary and very large files are listed only.
