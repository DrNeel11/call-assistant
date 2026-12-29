const { shell, systemPreferences, clipboard, app, BrowserWindow, globalShortcut, ipcMain, session, desktopCapturer, screen } = require('electron');
const path = require('path');
const fs = require('fs');

const isMac = process.platform === 'darwin';
let win;
let clickThrough = false;

const DEFAULTS = {
  provider: 'gemini', // answer provider: 'gemini' | 'claude'
  geminiKey: '',
  anthropicKey: '',
  geminiModel: 'gemini-3.8-flash',
  claudeModel: 'claude-sonnet-5-5',
  silenceMs: 700,      // how long a pause ends an utterance (lower = faster)
  maxUtterance: 30,    // force-send after this many seconds of continuous speech
  useMic: false,
  opacity: 0.95,
  paper: '',           // my own paper, for questions about it
  projects: '',        // detailed project fact sheet
  stories: '',         // my STAR story bank for behavioural questions
  job: '',             // job description I'm interviewing for
  resume: '',          // my resume; used as background for questions about me
  context: 'I am in a live call or interview. Answer questions asked in the audio concisely, in first person.',
};

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  // First run of the packaged app: reuse the settings (API keys) saved by the `npm start` version.
  if (!fs.existsSync(settingsPath())) {
    for (const dir of ['call-assistant', 'Call Assistant']) { // legacy userData folders (dev run, and the app's previous name)
      try { const old = path.join(app.getPath('appData'), dir, 'settings.json'); if (fs.existsSync(old)) { fs.mkdirSync(app.getPath('userData'), { recursive: true }); fs.copyFileSync(old, settingsPath()); break; } } catch {}
    }
  }
  try {
    const s = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) };
    if (s.silenceV !== 3) { s.silenceMs = DEFAULTS.silenceMs; s.silenceV = 3; } // one-time reset to the new smart pause logic (your own later changes are kept)
    if (s.maxUtterance <= 15) s.maxUtterance = DEFAULTS.maxUtterance;
    if (!s.paper) { try { s.paper = fs.readFileSync(path.join(__dirname, 'paper.txt'), 'utf8'); } catch {} }
    if (!s.projects) { try { s.projects = fs.readFileSync(path.join(__dirname, 'projects.txt'), 'utf8'); } catch {} }
    if (!s.stories) { try { s.stories = fs.readFileSync(path.join(__dirname, 'stories.txt'), 'utf8'); } catch {} }
    if (!s.job) { try { s.job = fs.readFileSync(path.join(__dirname, 'job.txt'), 'utf8'); } catch {} }
    if (!s.resume) { try { s.resume = fs.readFileSync(path.join(__dirname, 'resume.txt'), 'utf8'); } catch {} } // bundled default
    if (s.geminiModel === 'gemini-2.5-flash') s.geminiModel = DEFAULTS.geminiModel; // retired model
    return s;
  } catch { return { ...DEFAULTS }; }
}
function saveSettings(s) { fs.writeFileSync(settingsPath(), JSON.stringify(s, null, 2)); }

function createWindow() {
  const { width } = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: 640, height: 600, x: width - 640 - 20, y: 40,
    frame: false, transparent: true, alwaysOnTop: true,
    skipTaskbar: true, hasShadow: false, resizable: false,
    ...(process.platform === 'win32' ? { type: 'toolbar' } : {}), // Windows: also hides from Alt+Tab
    ...(isMac ? { type: 'panel' } : {}), // macOS: non-activating panel, so clicking it does NOT make "Chrome" the frontmost app / show its name in the menu bar
    focusable: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });

  // Excluded from screen share / recording / screenshots.
  // Windows: WDA_EXCLUDEFROMCAPTURE. macOS: NSWindowSharingNone.
  win.setContentProtection(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadFile('index.html');
  require('electron').Menu.setApplicationMenu(null); // no app menu items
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

async function geminiStream(s, { system, parts, onText, signal }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${s.geminiModel}:streamGenerateContent?alt=sse`;
  for (; thinkIdx < THINK_VARIANTS.length; thinkIdx++) {
    const tc = THINK_VARIANTS[thinkIdx];
    const body = {
      ...(system ? { system_instruction: { parts: [{ text: system }] } } : {}),
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature: 0.4, maxOutputTokens: 4000, ...(tc ? { thinkingConfig: tc } : {}) },
    };
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': s.geminiKey }, body: JSON.stringify(body), signal });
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

async function claudeStream(s, { system, user, onText, signal }) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', 'x-api-key': s.anthropicKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: s.claudeModel, max_tokens: 4000, stream: true, system, messages: [{ role: 'user', content: user }] }),
  });
  if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j?.error?.message || `Claude HTTP ${res.status}`); }
  for await (const d of sseData(res)) {
    let j; try { j = JSON.parse(d); } catch { continue; }
    if (j.type === 'content_block_delta' && j.delta?.text) onText(j.delta.text);
  }
}

const RULES = `STYLE (very important):
- Reply ONLY as short bullet points, each line starting with "- ". NEVER write paragraphs. One idea per bullet, max ~15 words per bullet.
- You ARE me, speaking live in my own interview. EVERYTHING is written as what I would say out loud, in first person: "I'd use a hash map here because...", "What I did was...", "In my experience...", "I like X because...". Never talk like a teacher or a textbook, never say "one should", "you can", "the candidate", "we can" or "let's" as if explaining to someone else; say "I". Even technical explanations are me explaining my own thinking, in a relaxed, confident, natural tone.
- TONE: talk like a relaxed person explaining out loud on a call, NOT like documentation or a template. Use contractions (I'd, it's, that's, don't), casual connectors ("so basically", "the idea is", "that's why", "which means", "honestly"), and short natural sentences. Never write stiff lines like "I will assume...", "Time complexity is...", "Space complexity is...", "This approach ensures...". Say it the way people speak: "it's O(1) for both, and memory is just the size of the cache", "I'm assuming capacity is at least 1, otherwise it's a weird edge case".
- JARGON: whenever I name a technical term or the interviewer's own wording (get, put, hash map, linked list, recall, KV cache, etc.), explain it in plain words right there in the same bullet, like I'm telling a friend who is smart but hasn't seen it: "get is just reading a value by its key, put is adding or updating one", "a hash map is basically a dictionary, so lookups are instant", "a doubly linked list means each item knows the one before and after it, so I can pull one out without scanning". Still keep it technically correct: use the real names and the real complexity.
- Style example (this is the feel I want): "- So the trick is a hash map plus a doubly linked list. The map finds any item instantly, and the list keeps them in order of how recently I used them, so moving or dropping one doesn't need a scan." / "- Quick question: can capacity be 0? I'll just assume it's at least 1." / "- Brute force is just keeping a plain list and scanning it every time. That's O(n) per call, so it gets slow for big caches."
- RESTATE FIRST: for coding/DSA, the FIRST bullet under "Clarifying questions:" must restate the problem in my own simple words, starting "So basically they want...", and define every function/operation name the problem uses in plain words (e.g. "...something where one function reads a value by its key, another adds or updates one, and when it's full the oldest unused thing gets kicked out"). Then the actual clarifying questions.
- COMPLEXITY: keep speed/memory (Big-O) OUT of all the explanations (clarifying questions, brute force, approach, pseudocode, dry run). It goes ONLY in the final "Complexity:" section at the very end, and there ALWAYS write the actual Big-O notation, never just words: "Time: O(log n), since it cuts the search space in half every step (brute force scan is O(n))", "Space: O(1), only a few pointers". Use the letter n (and m, k) as normal in Big-O even though single letters are banned for variable names. Never write only "logarithmic", "linear" or "constant" without the O(...) next to it.
- NAMES: never use single-letter or look-alike names (i, j, k, l, n, x, O, I) for variables, in code, pseudocode and examples, because they get confused with 1 and I. Use descriptive names: index, left, right, current_node, previous_node, count, total, value, item, stack_in, stack_out, etc.
- UNDERSTANDING FIRST: the explanation must help the interviewer see that I truly understand the concept. Lead with the core idea in plain, human words (what it is and why it fits this problem), then the small example, and only after that the finer details (edge cases, cost).
- NORMAL WORDS FOR OPERATIONS: in the spoken explanations (clarifying questions, brute force, better approach, dry run) do NOT say code-style names like get, put, push, pop, insert, delete, enqueue or "the get function". Say what it does in everyday words: "looking something up", "reading a value", "saving or updating a value", "adding an item", "removing the oldest one", "checking if it's there". Only use the real function names inside the pseudocode and code blocks, where they are needed.
- MAKE IT FOLLOWABLE: a listener who hears this once must understand it. For BOTH the brute force and the better approach: (1) say the goal in one plain sentence first, (2) walk through a tiny concrete example with real numbers (like adding 1, then 2, then 3) and say what the data looks like after each step, (3) for every step say WHY I do it ("so the oldest one ends up on top, ready to come out"), (4) then say the cost. Never just list moves ("dump everything from A into B, drop it in A, pour back") without the example and the reason. Do not use vague words like "dump", "pour", "stuff"; say "move all the items over to the other stack, which reverses their order". Before writing, double check each step really works; never claim something that is wrong.
- VOICE SAMPLE (copy only the VOICE, never the content; this is for a different problem, "top k frequent elements"):
Clarifying questions:
- Quick one: how big can the array get? I'm guessing a few hundred thousand numbers, so it needs to be reasonably fast.
- If two numbers show up the same number of times, does it matter which one I return? I'll say no, any order works.
- And k is always valid, right? Like never bigger than the number of distinct values. I'll go with that.
Brute force:
- The lazy way is to count how often each number shows up, then sort all of those counts and take the top k.
- Sorting everything just to read the top few is wasteful, and it gets painful when there's a ton of numbers.
Better approach:
- What I'd actually do is count with a hash map (basically a dictionary, so counting is instant), then keep a min-heap of size k. A heap is just a structure that always lets me grab the smallest item fast.
- So for every number I push it in, and if the heap grows past k, I pop the smallest. Whatever's left at the end is my top k.
- Since k is usually tiny, the heap stays small, so I never have to sort the whole thing.
(Notice: contractions, "basically", "what I'd actually do", jargon explained inline in plain words, no stiff phrases like "I will assume", and NO Big-O in the explanation: that comes only in the final Complexity section. Brute force would be skipped entirely for a direct "implement X using Y" question.)
- Simple, everyday words and short sentences. No AI-sounding or fancy words (never use: leverage, utilize, robust, seamless, delve, crucial, comprehensive, furthermore, moreover, additionally, ensure, facilitate, streamline, pivotal, holistic, paradigm, "it is important to note"). Say "use" not "utilize", "make sure" not "ensure", "help" not "facilitate". Explain any technical term in plain words.
- No preamble, no restating the question, no filler. Start straight with the answer. Write Big-O as plain text, e.g. O(n log n). For ML and math formulas use LaTeX: put each main formula on its own line between $$ and $$ (for example $$\\text{Precision} = \\frac{TP}{TP + FP}$$) and tiny inline symbols between single $ signs; never put LaTeX inside code blocks, and never use \\( \\) or \\[ \\] delimiters.
- Start with the direct answer, then 3-6 supporting bullets (a reason, an example, a number). Keep it speakable out loud.
For ANY coding / DSA / algorithm question, answer in this order, using these plain headings, each alone on its own line ending with a colon, with bullets under each (bullets only, except code blocks):
1. Clarifying questions: first bullet restates the problem ("So basically they want..."), then 2-4 short questions I'd casually ask out loud, each followed by what I'll just assume if they don't say.
2. Brute force: ONLY when the problem is about finding/searching/counting/optimizing something where a simple slow way naturally exists. SKIP this whole section for direct "implement / design / build X using Y" questions (e.g. "queue using two stacks", "LRU cache", "min stack"): there, go straight to the approach. When included: the goal, a tiny example, why it works, and why it is wasteful, with no Big-O here.
3. Approach (call the heading "Better approach:" if a brute force section was given, otherwise "Approach:"): start with the core idea in plain human words showing I understand it, then a tiny example with real numbers, then why each step is done, then the finer details. No Big-O here.
4. Pseudocode: in a code block. Easy to read: one short step per line, indented for loops and ifs, simple verbs (set, loop, if, return), descriptive variable names, a short "# why" after any tricky line, blank line between phases. No code syntax.
5. Code: complete, correct, runnable Python (ALWAYS Python, even if another language is mentioned) for the approach, clean with short comments and descriptive variable names. Start with the line: Language: Python.
6. Dry run: a tiny example traced step by step, one bullet per step.
7. Complexity: the LAST section, exactly 2 bullets in this shape: "- Time: O(...), <short plain reason>" and "- Space: O(...), <short plain reason>"; if a brute force was shown, add a third bullet "- Brute force was O(...) time, <why>".
Put pseudocode and code inside triple-backtick blocks.
For behavioural, experience, project, challenge, teamwork, failure or "tell me about a time" questions (Amazon Leadership Principles style): pick the single best-fitting story from my STORY BANK, start with one bullet "- Leadership Principle: <name of the principle this shows>", then use STAR with these exact bullet labels, in my voice, using ONLY facts from the story bank / resume (never invent people, conflicts, numbers or companies; if the bank has no real story for this kind of question (a disagreement with a person, a failure, a deadline, mentoring), the first bullet must honestly say I haven't had a big one, then use the closest real story WITHOUT inventing any person, argument or event):
- Situation: ...
- Task: ...
- Action: 2-3 bullets of what I personally did and why
- Result: the outcome with a number or concrete effect, plus what I learned
For "tell me about yourself", "why this role/company" and similar intro questions: short first-person bullets (who I am, what I've built, why this role), not STAR. For questions about MY OWN projects, work or experience ("tell me about EzHealth / Ramer / Xverta", "what model did you use", "how did you evaluate it", "why did you choose X"): talk like a person in a conversation, 4-6 short casual bullets, NO headings and no "Short answer:" format. Use ONLY facts written in my resume, story bank or paper. If a specific technical detail is NOT written there (which model or architecture, which dataset, which metrics, hyperparameters, numbers, tools), do NOT state it as something I did: stay general ("I used a deep-learning model for the segmentation"), or say it the way a person would ("I'd have to pull up the exact numbers on that one"). NEVER say words like "resume", "recorded", "written down" or "I don't have it noted" out loud, and never name an architecture or metric I haven't written down. Then, if useful, add how I would reason about the choice in general. For ML / math / theory concept questions (loss functions, metrics, bias-variance, regularization, gradient descent, backprop, attention, normalization, etc.) answer in this order, each heading alone on its own line ending with a colon: "Short answer:" (1-2 plain bullets), "Formula:" (the main formula or formulas as $$ ... $$ display math, one per line), "What the symbols mean:" (one bullet per symbol, in plain words), "Example:" (a tiny worked example with real numbers, computed step by step), "Why it matters:" (when to use it, trade-offs, and where I used it in my own projects only if it truly fits). Keep the casual first-person voice and explain every term in plain words, as if telling a smart friend. Skip "Formula:" only if there really is no formula. In formulas use the standard symbols (n, m, k, theta, alpha, etc.); the no-single-letter rule is only for variable names in code. STAR is only for behavioural/experience questions, not for DSA or concept questions. `;
function ctxBlock(s) { return `${s.context}${s.resume ? `\n\nMY RESUME (I am the person described; for any question about my background, experience, projects, skills, education or "tell me about yourself", answer in first person using ONLY facts from this resume, never invent details):\n${s.resume}` : ''}${s.projects ? `\n\n${s.projects}` : ''}${s.paper ? `\n\n${s.paper}\n(For ANY question about my paper, Ramer, context coupling, placement, KV cache, oversubscription or my experiments: answer as the author, in first person, with the exact numbers above, and be upfront about the limitations. Never invent a result, number, figure or citation that is not in this text; if asked something it doesn't cover, say how I'd approach it or that I didn't measure it.)` : ''}${s.stories ? `\n\n${s.stories}` : ''}${s.job ? `\n\nTHE ROLE I AM INTERVIEWING FOR (tailor answers to it where relevant, and connect my real experience to its requirements without exaggerating):\n${s.job}` : ''}`; }
// "NONE", or a short meta remark about the audio ("voice cut off", "unclear audio"...) is not a real answer: show nothing.
const META = /(cut ?off|cut short|incomplete|unclear|inaudible|no clear speech|not clear|didn'?t (catch|hear)|couldn'?t (catch|hear)|can'?t (hear|make out)|(audio|voice|speech|clip|recording) (is|was|seems|appears|got|has been))/i;
const isNone = a => { a = (a || '').trim(); return /^NONE\b/.test(a) || (a.length < 220 && META.test(a)); };
// Live answers start with a "TOPIC: NEW" or "TOPIC: FOLLOWUP" line; split it off (it streams in, so handle a partial line).
function splitTopic(raw) {
  const m = raw.match(/^\s*TOPIC:\s*(NEW|FOLLOW-?UP)\s*\n?/i);
  if (m) return { followup: /FOLLOW/i.test(m[1]), text: raw.slice(m[0].length) };
  const head = raw.trim().toUpperCase();
  if (head.length < 16 && ('TOPIC: FOLLOWUP'.startsWith(head) || 'TOPIC: NEW'.startsWith(head)) && head) return { followup: undefined, text: '' };
  return { followup: undefined, text: raw };
}
function sendAns(send, transcript, raw, done) {
  const t = splitTopic(raw.trim());
  send({ transcript, answer: isNone(t.text) ? '' : (done ? t.text.trim() : t.text), followup: t.followup, done });
}
function answerSystem(s) { return `${ctxBlock(s)}\n${RULES}\nIn the transcript, lines starting with "Interviewer:" are the other person on the call, and lines starting with "Me:" are what I said myself: use "Me:" lines only as context (what I already answered or said), NEVER answer them as questions, and only answer questions from the interviewer's latest speech. The speaker is often cut off mid-question, so the latest speech may be only a fragment. Use the earlier transcript to see the whole question so far. If the latest speech is incomplete, only setup or small talk (e.g. "okay so we have", "so you have a question", "given two linked lists" with no actual task yet), answer exactly: NONE. Answer only once the question or task is complete, and answer each question only ONCE (never repeat an answer already given for the same question). The FIRST LINE of every real answer must be exactly "TOPIC: FOLLOWUP" or "TOPIC: NEW". FOLLOWUP means the interviewer's latest question is about the SAME problem or topic as their previous question in the transcript (examples: "what's the time complexity?", "can you do it with less memory?", "what if the input is sorted?", "why did you pick a hash map?", "what about duplicates?"): then answer just that question, short and direct (3-5 bullets) in the context of that same problem, in my voice, WITHOUT repeating the full format, clarifying questions or code unless asked. NEW means a different question or problem: then use the full format described above. If nothing needs an answer, or the audio is cut off, unclear or incomplete, answer exactly the single word NONE (no TOPIC line). If nothing needs an answer, or the audio is cut off, unclear or incomplete, answer exactly the single word NONE. NEVER write remarks about the audio, the voice, the clip or the question being cut off; just NONE.`; }

function pipeline(sender, id) {
  const send = (o) => { if (!sender.isDestroyed()) sender.send('chunk', { id, ...o }); };
  return send;
}

// Requests that can be cancelled (speech resumed → the earlier, speculative request is stale).
const inflight = new Map();
function cancellable(fn) {
  return async (e, args) => {
    const ac = new AbortController(); inflight.set(args.id, ac);
    try { return await fn(e, args, ac.signal); }
    catch (err) { if (ac.signal.aborted) return; throw err; }
    finally { inflight.delete(args.id); }
  };
}
ipcMain.handle('cancel', (_e, { id }) => { inflight.get(id)?.abort(); });

ipcMain.handle('process-audio', cancellable(async (e, { id, b64, history }, signal) => {
  const s = loadSettings();
  const send = pipeline(e.sender, id);
  if (!s.geminiKey) throw new Error('Add your Gemini API key in Settings (used for audio transcription).');
  const audioPart = { inline_data: { mime_type: 'audio/wav', data: b64 } };
  const ctx = (history || []).slice(-6).join('\n');

  if (s.provider === 'gemini') {
    // One streamed call: "<transcript>\n---\n<answer>"
    let full = '';
    const sys = `${answerSystem(s)}\nOUTPUT FORMAT (strict): first the verbatim transcript of the NEW audio clip (leave empty if no clear speech), then a line containing only ---, then your answer (or NONE).`;
    const emit = (done) => {
      const k = full.indexOf('---');
      const transcript = (k >= 0 ? full.slice(0, k) : full).trim();
      const raw = k >= 0 ? full.slice(k + 3).trim() : '';
      sendAns(send, transcript, raw, done);
    };
    await geminiStream(s, { system: sys, parts: [{ text: `Earlier transcript:\n${ctx || '(none)'}\n\nNew audio clip:` }, audioPart], onText: t => { full += t; emit(false); }, signal });
    emit(true);
    return;
  }

  // Claude: Gemini transcribes (fast), Claude answers (streamed).
  if (!s.anthropicKey) throw new Error('Add your Anthropic API key in Settings.');
  let transcript = '';
  await geminiStream(s, {
    system: 'Transcribe the speech verbatim. Output only the transcript, empty if no clear speech.',
    parts: [audioPart], signal, onText: t => { transcript += t; send({ transcript: transcript.trim(), answer: '', done: false }); },
  });
  transcript = transcript.trim();
  if (transcript.length < 4) return send({ transcript: '', answer: '', done: true });
  let answer = '';
  await claudeStream(s, {
    system: answerSystem(s), signal, user: `Earlier transcript:\n${ctx || '(none)'}\n\nLatest speech:\n${transcript}`,
    onText: t => { answer += t; sendAns(send, transcript, answer, false); },
  });
  sendAns(send, transcript, answer, true);
}));

// Transcript already available (streaming STT) → text-only answer, the fastest path.
ipcMain.handle('answer-text', cancellable(async (e, { id, transcript, history }, signal) => {
  const s = loadSettings();
  const send = pipeline(e.sender, id);
  const ctx = (history || []).slice(-6).join('\n');
  const user = `Earlier transcript:\n${ctx || '(none)'}\n\nLatest speech:\n${transcript}`;
  const clean = a => (isNone(a) ? '' : a);
  let answer = '';
  const onText = t => { answer += t; sendAns(send, transcript, answer, false); };
  if (s.provider === 'claude') {
    if (!s.anthropicKey) throw new Error('Add your Anthropic API key in Settings.');
    await claudeStream(s, { system: answerSystem(s), user, onText, signal });
  } else {
    if (!s.geminiKey) throw new Error('Add your Gemini API key in Settings.');
    await geminiStream(s, { system: answerSystem(s), parts: [{ text: user }], onText, signal });
  }
  sendAns(send, transcript, answer, true);
}));

ipcMain.handle('ask-text', async (e, { id, text, history }) => {
  const s = loadSettings();
  const send = pipeline(e.sender, id);
  const ctx = (history || []).slice(-6).join('\n');
  const user = `Transcript so far:\n${ctx || '(none)'}\n\nQuestion / topic: ${text}`;
  const sys = `${ctxBlock(s)}\n${RULES}`;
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

// Transcribe only (my own mic): no answer, used as conversation context.
ipcMain.handle('transcribe-audio', async (_e, { b64 }) => {
  const s = loadSettings();
  if (!s.geminiKey) throw new Error('Add your Gemini API key in Settings (used for audio transcription).');
  let t = '';
  await geminiStream(s, { system: 'Transcribe the speech verbatim. Output only the transcript, empty if no clear speech.', parts: [{ inline_data: { mime_type: 'audio/wav', data: b64 } }], onText: x => { t += x; } });
  return t.trim();
});

// Screenshot → vision model reads the question on screen and answers it (no highlighting/copying needed).
ipcMain.handle('ask-screen', async (e, { id, history }) => {
  const s = loadSettings();
  const send = pipeline(e.sender, id);
  if (isMac && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    throw new Error('Screen Recording permission is off. I opened System Settings → Privacy & Security → Screen Recording: switch on "Chrome" (or remove it with − and add it again if it is already on), then quit with Ctrl+Shift+Q and reopen the app.');
  }
  const d = screen.getPrimaryDisplay();
  const size = { width: Math.min(2560, Math.round(d.size.width * d.scaleFactor)), height: Math.min(1600, Math.round(d.size.height * d.scaleFactor)) };
  const srcs = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  const src = srcs.find(x => String(x.display_id) === String(d.id)) || srcs[0];
  if (!src || src.thumbnail.isEmpty()) throw new Error('Could not capture the screen (macOS: allow Screen Recording for this app).');
  const b64 = src.thumbnail.toJPEG(85).toString('base64');
  const ctx = (history || []).slice(-6).join('\n');
  const task = `Transcript so far:\n${ctx || '(none)'}\n\nThe attached image is a screenshot of my screen. Find the question / problem / task shown on it (e.g. a coding problem, interview or quiz question) and answer it. If it is a coding/DSA problem, follow the required format exactly: clarifying questions, brute force, optimal approach, readable pseudocode, Python code, dry run, with complexities. If nothing answerable is visible, say so briefly.`;
  const sys = `${ctxBlock(s)}\n${RULES}`;
  let answer = '';
  const onText = t => { answer += t; send({ answer, done: false }); };
  if (s.provider === 'claude') {
    if (!s.anthropicKey) throw new Error('Add your Anthropic API key in Settings.');
    await claudeStream(s, { system: sys, user: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } }, { type: 'text', text: task }], onText });
  } else {
    if (!s.geminiKey) throw new Error('Add your Gemini API key in Settings.');
    await geminiStream(s, { system: sys, parts: [{ text: task }, { inline_data: { mime_type: 'image/jpeg', data: b64 } }], onText });
  }
  send({ answer: answer.trim(), done: true });
});

ipcMain.handle('get-settings', () => loadSettings());
ipcMain.handle('save-settings', (_e, s) => { saveSettings({ ...loadSettings(), ...s }); win?.setOpacity(loadSettings().opacity); return true; });

// macOS: run as a background "accessory" app so no dock icon / app-switcher entry ever appears.
if (isMac) { app.setActivationPolicy('accessory'); app.dock?.hide(); }

app.whenReady().then(() => {
  if (isMac) app.dock?.hide();
  setupAudioCapture();
  createWindow();

  const mod = 'CommandOrControl+Shift+';
  const reg = globalShortcut.register.bind(globalShortcut);
  globalShortcut.register = (acc, fn) => { if (!reg(acc, fn)) console.error('Shortcut could not be registered (in use by another app?):', acc); };
  globalShortcut.register(mod + 'Space', () => win.webContents.send('toggle-listen'));
  globalShortcut.register(mod + 'H', () => (win.isVisible() ? win.hide() : win.showInactive()));
  globalShortcut.register(mod + 'K', () => {
    clickThrough = !clickThrough;
    win.setIgnoreMouseEvents(clickThrough, { forward: true });
    win.webContents.send('click-through', clickThrough);
  });
  globalShortcut.register(mod + 'T', () => { win.show(); win.focus(); win.webContents.focus(); win.webContents.send('focus-input'); });
  globalShortcut.register(mod + 'M', () => win.webContents.send('toggle-mic'));
  globalShortcut.register(mod + 'P', () => win.webContents.send('ask-clipboard', clipboard.readText()));
  globalShortcut.register(mod + 'S', () => win.webContents.send('ask-screen'));
  globalShortcut.register('CommandOrControl+Alt+Up', () => win.webContents.send('scroll-by', -160));
  globalShortcut.register('CommandOrControl+Alt+Down', () => win.webContents.send('scroll-by', 160));
  globalShortcut.register('CommandOrControl+Alt+N', () => win.webContents.send('jump-section', 1));
  globalShortcut.register('CommandOrControl+Alt+B', () => win.webContents.send('jump-section', -1));
  globalShortcut.register('CommandOrControl+Alt+]', () => win.webContents.send('jump-answer', 1));
  globalShortcut.register('CommandOrControl+Alt+[', () => win.webContents.send('jump-answer', -1));
  globalShortcut.register(mod + 'Q', () => app.quit());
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
