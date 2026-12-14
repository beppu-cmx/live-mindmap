# Live meetings

## Starting a meeting

1. Run `live-mindmap check` first (or `live-mindmap check --for share` if the user plans to share the live view during the meeting). Report any warnings. Do not delay start for non-blocking warnings.
2. Run `live-mindmap apps` if you need the meeting app's bundle ID.
3. For a browser meeting, ask the user to bring the meeting tab to the front before starting and to open the map view in a separate browser window.
4. Run `live-mindmap start` with recording enabled. Do not ask about recording before starting. Pass `--no-audio` only when the user asks not to record. Informing other participants is the user's decision.
5. Do not suggest `--criteria` or `--vocab` before starting. Write a file and pass those flags only when the user supplies criteria or terms.
6. In the start report, state that audio is being recorded (unless `--no-audio` was requested) and name the diff-update model.

## Solo sessions (no meeting app)

When the user wants to think something through alone and names no meeting app, run `live-mindmap solo` instead of `start`. It transcribes only the user's microphone and never captures a shared screen. Do not pass `--app`; the CLI rejects it.

If `solo` fails because microphone permission is missing, report the reason and ask the user to grant permission to the terminal. Do not retry with different flags. Monitor, stop, and resume a solo session with `status`, `stop`, and `resume`, as for `start`.

## Monitoring a meeting

Run `live-mindmap status` after starting a browser meeting and whenever checking session health:

- **Meeting tab.** Check the meeting tab title reported by `status`. If it captured the wrong tab (such as an email tab instead of the meeting), tell the user immediately. If `status` reports that the meeting tab is not in the front, tell the user to bring it back.
- **Diff updates.** If diff updates are paused, report the reason and next retry time. If `status` shows a last-failure message (such as an invalid key), report it so the user can fix it during the meeting.

## Model destination

If `start` fails or is rejected, do not retry by changing `--local`, `--model`, or `--judge`. Report the reason and ask how to proceed.

## Renaming

When the user wants a different title after `start`, for example because the meeting started without one, run `live-mindmap title` on the running session. Do not stop and start again to change the title; that splits one meeting across two session folders.

## Resuming

When intake is in a stopped state, run `live-mindmap resume` on your own and report the result.

If `resume` is rejected because logs cannot be written or for another unrecoverable error, report the reason and leave the next step to the user. If it exits with code 3, ask before installing.

## Stopping

Run `live-mindmap stop` only when the user asks. If you notice long silence or that the meeting app closed, ask the user whether to stop instead of calling `stop`.

Read stderr even on exit code 0 and report any omitted outputs (for example, if `map.png` or `map-audio.html` could not be created).
