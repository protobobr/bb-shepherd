---
name: shepherd
description: Manage the pull requests and issues the Shepherd plugin watches. Use when the user asks to shepherd, watch or babysit PRs or issues, to add their existing open PRs/issues, to stop watching one, or asks what state they are in.
---

# Shepherd

The Shepherd watches the user's GitHub pull requests and raised issues.
Every 10 minutes it checks GitHub. For watched PRs, when a change happens
(failing CI, a conflict, requested changes, unresolved review threads or new
comments), triage decides whether to wake that PR's shepherd thread. For
watched issues, triage marks replies, questions or state changes as "Needs
you" without auto-spawning a thread or requiring a local bb project; you can
open a chat thread on demand to discuss or draft a reply. The Shepherd page
in the left rail shows every watched PR and issue and its status.

## Agent tools

- `shepherd_add_pr` — list a PR in the Shepherd panel (URL or
  `owner/repo#123`). Call it right after you open a PR, without asking. A
  listed PR is not shepherded until the user turns its switch on in the panel
  (or runs `bb shepherd on <url>`); do not turn it on yourself unless asked.
- `shepherd_add_issue` — list a GitHub issue you raised in the Shepherd panel
  (URL or `owner/repo#123`). Call it right after you open an issue, without
  asking. Tracking stays off until the user turns it on.
- `shepherd_scan_github` — the user's open PRs and issues that are not
  watched yet. When the user asks to "add my PRs" or "add my issues", scan,
  show the list, and add the ones they want (all of them if they say so).
- `shepherd_list` — watched PRs and issues and their status.
- `shepherd_remove_pr` — stop watching a PR or issue.
- `shepherd_report` — only inside a shepherd thread, at the end of a turn.

## CLI

`bb shepherd list | add <url> | remove <url> | on <url> | off <url> |
project <url> <project|auto> | scan | import-all | check`. Add `--json` to `list` and `scan` for machine
output.

## Which project a PR is shepherded in

Checked again on every poll, in this order: the project picked for the PR
(panel picker or `bb shepherd project <pr> <project>`), else the project of
the thread that opened it; the "Repo → project" setting; a project whose git
remote is the PR's repo; one whose remote is the fork the PR comes from. With
no match the PR shows "Can't start" and is retried once a project matches.
The shepherd thread runs on the machine that holds the project; while that
machine is offline the wake waits for the next check.

## History

Each PR row expands to its history: the Shepherd's own events (listed, on/off,
woken, could not start, what the shepherd reported and did, your replies)
merged with a cached copy of the PR's GitHub timeline, refreshed when the PR
changes. Commits the shepherd pushed are marked. When you report with
`shepherd_report`, list each thing you did in `actions`, with commit SHAs.

## Limits

- A PR can be shepherded only in a bb project (see above).
- The shepherd never merges, force-pushes, or closes a PR.
