---
name: live-mindmap
description: "live-mindmap: turn a meeting into a live mind map through the `live-mindmap` CLI. Use when asked to start, check or stop a live meeting; build a map from a recording or a past session; review, export, share or publish a map; or set up or repair live-mindmap."
---

# live-mindmap

Run `live-mindmap`; if it is not on PATH, use `~/.local/bin/live-mindmap`. When a CLI message says `pnpm cli`, read it as the same command. `pnpm dev` and `swift build` run in the clone the link resolves to.

Run `live-mindmap --help` or `live-mindmap <command> --help` for commands, flags, defaults, limits, and output formats. When this skill and CLI output disagree, follow CLI output for facts and this skill for judgment.

## Consent rule

Proceed through the default behavior of a requested operation without asking. Do not delay meeting start with questions.

Stop and ask only when an action goes beyond what the user asked for:

- Installing hundreds of MB of dependencies
- Widening who can see meeting content
- Adding extra model calls
- Changing the model destination

## Action tiers

| Tier | Operations |
|---|---|
| Proceed on your own | `check` (including `--for share`), `status`, `apps`, `models`, `export`, `vocab list`, `publish list`, `review`, `resume` from a stopped intake state, starting the server |
| Proceed when asked (no extra confirmation) | `start`, `solo`, `title`, `recorded`, `play`, `stop`, `restore`, `review --self-only`, `vocab forget`, `logout chatgpt`, `share --stop`, `publish withdraw`, `server stop`, default `publish` (`--content map` with passphrase), `skill install`, `skill uninstall` |
| Confirm scope or contents even when asked | `install` and `update` (unless the user named the item), `share` (viewer scope), `publish --content remarks` or `audio`, `--anyone` on `publish` or `share` (unless explicitly requested) |
| Ask before proposing (agent-initiated) | Re-running `recorded` or `play`, changing `--local`, `--model`, `--judge`, `--no-screen`, or `--no-audio` |

## Exit codes

| Code | Meaning | Action |
|---|---|---|
| `0` | Success. Warnings may appear on stderr. | Read stderr too and report any warnings or omitted outputs to the user. |
| `1` | Any other failure, including invalid arguments. | Read the message and decide next steps. Do not retry with the same arguments. |
| `3` | A required dependency is missing. | Report the missing items and sizes from `check` output and get consent before installing. |
| `4` | `publish` includes remarks or audio without `--confirmed`. Nothing was uploaded. | Ask the confirmation questions from the CLI message and re-run with `--confirmed` after the user confirms. |

## Reporting and secrets

- Report in the user's language, regardless of the language of this skill or CLI messages.
- Never print API keys or write them to files.
- Never copy passphrases from `publish list` anywhere outside your report to the user.

## References

Load the matching reference before running commands in that workflow:

- `references/setup.md`: setting up live-mindmap, connecting to or starting the server, installing or updating dependencies, handling exit code 3, configuring keys or OS permissions, or logging in to ChatGPT.
- `references/live.md`: starting, monitoring, renaming, resuming, or stopping a live meeting, checking browser meeting tabs or diff-update status, or using `--criteria` or `--vocab`.
- `references/recorded.md`: choosing between `recorded`, `play`, and `restore`, using `--no-map`, or recovering after a failed `recorded` run.
- `references/output.md`: reviewing, exporting, sharing a live view, or publishing, listing, or withdrawing a review page.
