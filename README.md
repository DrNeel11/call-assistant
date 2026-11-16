# Call Assistant

Overlay that listens to your system audio (calls, videos, etc.), transcribes it, and shows AI answers automatically.
The window is **excluded from screen sharing / recording / screenshots** (OS-level capture protection).

## Run
```
npm install
npm start
```
Click ⚙, paste a **Gemini API key** (https://aistudio.google.com/apikey — needed for audio transcription).
Optionally add an **Anthropic API key** and switch "Answer with" to Claude.
(A Claude Code subscription is not an API key; create one at console.anthropic.com.)

## Hotkeys (Ctrl on Windows, Cmd on Mac) + Shift
| Key | Action |
|---|---|
| Space | start / stop listening |
| H | hide / show window |
| C | click-through mode (clicks pass to the app below) |
| A | answer the latest speech now |
| Arrows | move window |

## Mac notes
- Needs macOS 13+. On first Listen, grant **Screen & System Audio Recording** permission to the app (System Settings → Privacy & Security), then restart it.
- No Dock icon (hidden by design); quit with Cmd+Q while focused or from Activity Monitor.
- Build a .dmg on a Mac: `npm run dist:mac`. Windows installer: `npm run dist:win`.

## Notes
- Audio is sent to Google (and transcript to Anthropic if Claude is selected). Only use on calls where participants consent and where it's allowed (many interviews/exams prohibit AI help).
- Protection works with Zoom/Meet/Teams/OBS full-screen or window shares on Win10 2004+ and macOS. Test with a recording first; some capture tools that use unusual APIs can behave differently.
