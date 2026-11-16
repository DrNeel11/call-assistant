const { app, BrowserWindow, globalShortcut, ipcMain, session, desktopCapturer, screen } = require('electron');
const path = require('path');
const fs = require('fs');

const isMac = process.platform === 'darwin';
let win;
let clickThrough = false;

const DEFAULTS = {
  provider: 'gemini', // answer provider: 'gemini' | 'claude'
  geminiKey: '',
  anthropicKey: '',
  deepgramKey: '',     // optional: real-time streaming speech-to-text (much faster)
  geminiModel: 'gemini-3.8-flash',
  claudeModel: 'claude-sonnet-5-5',
  silenceMs: 600,      // how long a pause ends an utterance (lower = faster)
  maxUtterance: 15,    // force-send after this many seconds of continuous speech
  useMic: false,
  opacity: 0.95,
  context: 'I am in a live call or interview. Answer questions asked in the audio concisely, in first person.',
};

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try {
    const s = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) };
    if (s.geminiModel === 'gemini-2.5-flash') s.geminiModel = DEFAULTS.geminiModel; // retired model
    return s;
  } catch { return { ...DEFAULTS }; }
}
function saveSettings(s) { fs.writeFileSync(settingsPath(), JSON.stringify(s, null, 2)); }

function createWindow() {
  const { width } = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: 440, height: 600, x: width - 460, y: 40,
    frame: false, transparent: true, alwaysOnTop: true,
    skipTaskbar: true, hasShadow: false, resizable: true,
    ...(process.platform === 'win32' ? { type: 'toolbar' } : {}), // Windows: also hides from Alt+Tab
    focusable: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });

  // Excluded from screen share / recording / screenshots.
  // Windows: WDA_EXCLUDEFROMCAPTURE. macOS: NSWindowSharingNone.
  win.setContentProtection(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadFile('index.html');
  win.setOpacity(loadSettings().opacity);
}

function setupAudioCapture() {
  session.defaultSession.setDisplayMediaRequestHandler(async (_req, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      callback({ video: sources[0], audio: 'loopback' });
    } catch (e) { console.error('display media error', e); callback({}); }
  });
}

// ---------- streaming helpers ----------
async function* sseData(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (line.startsWith('data:')) { const d = line.slice(5).trim(); if (d && d !== '[DONE]') yield d; }
    }
  }
}

// Try to turn thinking down for speed; remember whichever variant the model accepts.
const THINK_VARIANTS = [{ thinkingLevel: 'minimal' }, { thinkingBudget: 0 }, null];
let thinkIdx = 0;

async function geminiStream(s, { system, parts, onText }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${s.geminiModel}:streamGenerateContent?alt=sse`;
  for (; thinkIdx < THINK_VARIANTS.length; thinkIdx++) {
    const tc = THINK_VARIANTS[thinkIdx];
    const body = {
      ...(system ? { system_instruction: { parts: [{ text: system }] } } : {}),
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature: 0.4, maxOutputTokens: 600, ...(tc ? { thinkingConfig: tc } : {}) },
    };
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': s.geminiKey }, body: JSON.stringify(body) });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      const msg = j?.error?.message || `Gemini HTTP ${res.status}`;
      if (tc && /think/i.test(msg)) continue; // this variant unsupported → try next
      throw new Error(msg);
    }
    for await (const d of sseData(res)) {
      let j; try { j = JSON.parse(d); } catch { continue; }
      const t = (j?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
      if (t) onText(t);
    }
    return;
  }
}

async function claudeStream(s, { system, user, onText }) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': s.anthropicKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: s.claudeModel, max_tokens: 500, stream: true, system, messages: [{ role: 'user', content: user }] }),
  });
  if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j?.error?.message || `Claude HTTP ${res.status}`); }
  for await (const d of sseData(res)) {
    let j; try { j = JSON.parse(d); } catch { continue; }
    if (j.type === 'content_block_delta' && j.delta?.text) onText(j.delta.text);
  }
}

const RULES = `Be fast and direct. No preamble, no restating the question, and write in plain text only: NEVER use LaTeX or $ signs (write O(M*N), not math markup).
HARD LIMIT: at most 4 short bullets or ~50 words total so it fits on a small screen without scrolling. Lead with the key point. For coding/algorithm questions give: the approach in 2-3 bullets plus time/space complexity on one line; include code only if explicitly asked, and then keep it minimal. Use "- " bullets and **bold** sparingly.`;
function answerSystem(s) { return `${s.context}\n${RULES}\nIf nothing in the latest speech needs an answer, answer exactly: NONE`; }

function pipeline(sender, id) {
  const send = (o) => { if (!sender.isDestroyed()) sender.send('chunk', { id, ...o }); };
  return send;
}

ipcMain.handle('process-audio', async (e, { id, b64, history }) => {
  const s = loadSettings();
  const send = pipeline(e.sender, id);
  if (!s.geminiKey) throw new Error('Add your Gemini API key in Settings (used for audio transcription).');
  const audioPart = { inline_data: { mime_type: 'audio/wav', data: b64 } };
  const ctx = (history || []).slice(-12).join('\n');

  if (s.provider === 'gemini') {
    // One streamed call: "<transcript>\n---\n<answer>"
    let full = '';
    const sys = `${answerSystem(s)}\nOUTPUT FORMAT (strict): first the verbatim transcript of the NEW audio clip (leave empty if no clear speech), then a line containing only ---, then your answer (or NONE).`;
    const emit = (done) => {
      const k = full.indexOf('---');
      const transcript = (k >= 0 ? full.slice(0, k) : full).trim();
      let answer = k >= 0 ? full.slice(k + 3).trim() : '';
      if (/^NONE\b/.test(answer)) answer = '';
      send({ transcript, answer, done });
    };
    await geminiStream(s, { system: sys, parts: [{ text: `Earlier transcript:\n${ctx || '(none)'}\n\nNew audio clip:` }, audioPart], onText: t => { full += t; emit(false); } });
    emit(true);
    return;
  }

  // Claude: Gemini transcribes (fast), Claude answers (streamed).
  if (!s.anthropicKey) throw new Error('Add your Anthropic API key in Settings.');
  let transcript = '';
  await geminiStream(s, {
    system: 'Transcribe the speech verbatim. Output only the transcript, empty if no clear speech.',
    parts: [audioPart], onText: t => { transcript += t; send({ transcript: transcript.trim(), answer: '', done: false }); },
  });
  transcript = transcript.trim();
  if (transcript.length < 4) return send({ transcript: '', answer: '', done: true });
  let answer = '';
  await claudeStream(s, {
    system: answerSystem(s), user: `Earlier transcript:\n${ctx || '(none)'}\n\nLatest speech:\n${transcript}`,
    onText: t => { answer += t; send({ transcript, answer: /^NONE\b/.test(answer.trim()) ? '' : answer, done: false }); },
  });
  send({ transcript, answer: /^NONE\b/.test(answer.trim()) ? '' : answer.trim(), done: true });
});

// Transcript already available (streaming STT) → text-only answer, the fastest path.
ipcMain.handle('answer-text', async (e, { id, transcript, history }) => {
  const s = loadSettings();
  const send = pipeline(e.sender, id);
  const ctx = (history || []).slice(-12).join('\n');
  const user = `Earlier transcript:\n${ctx || '(none)'}\n\nLatest speech:\n${transcript}`;
  const clean = a => (/^NONE\b/.test(a.trim()) ? '' : a);
  let answer = '';
  const onText = t => { answer += t; send({ transcript, answer: clean(answer), done: false }); };
  if (s.provider === 'claude') {
    if (!s.anthropicKey) throw new Error('Add your Anthropic API key in Settings.');
    await claudeStream(s, { system: answerSystem(s), user, onText });
  } else {
    if (!s.geminiKey) throw new Error('Add your Gemini API key in Settings.');
    await geminiStream(s, { system: answerSystem(s), parts: [{ text: user }], onText });
  }
  send({ transcript, answer: clean(answer).trim(), done: true });
});

ipcMain.handle('ask-text', async (e, { id, text, history }) => {
  const s = loadSettings();
  const send = pipeline(e.sender, id);
  const ctx = (history || []).slice(-12).join('\n');
  const user = `Transcript so far:\n${ctx || '(none)'}\n\nQuestion / topic: ${text}`;
  const sys = `${s.context}\n${RULES}`;
  let answer = '';
  const onText = t => { answer += t; send({ answer, done: false }); };
  if (s.provider === 'claude') {
    if (!s.anthropicKey) throw new Error('Add your Anthropic API key in Settings.');
    await claudeStream(s, { system: sys, user, onText });
  } else {
    if (!s.geminiKey) throw new Error('Add your Gemini API key in Settings.');
    await geminiStream(s, { system: sys, parts: [{ text: user }], onText });
  }
  send({ answer: answer.trim(), done: true });
});

ipcMain.handle('get-settings', () => loadSettings());
ipcMain.handle('save-settings', (_e, s) => { saveSettings({ ...loadSettings(), ...s }); win?.setOpacity(loadSettings().opacity); return true; });

app.whenReady().then(() => {
  if (isMac) app.dock.hide();
  setupAudioCapture();
  createWindow();

  const mod = 'CommandOrControl+Shift+';
  globalShortcut.register(mod + 'Space', () => win.webContents.send('toggle-listen'));
  globalShortcut.register(mod + 'H', () => (win.isVisible() ? win.hide() : win.showInactive()));
  globalShortcut.register(mod + 'C', () => {
    clickThrough = !clickThrough;
    win.setIgnoreMouseEvents(clickThrough, { forward: true });
    win.webContents.send('click-through', clickThrough);
  });
  globalShortcut.register(mod + 'A', () => win.webContents.send('ask-now'));
  const step = 40;
  const move = (dx, dy) => { const [x, y] = win.getPosition(); win.setPosition(x + dx, y + dy); };
  globalShortcut.register(mod + 'Left', () => move(-step, 0));
  globalShortcut.register(mod + 'Right', () => move(step, 0));
  globalShortcut.register(mod + 'Up', () => move(0, -step));
  globalShortcut.register(mod + 'Down', () => move(0, step));
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
