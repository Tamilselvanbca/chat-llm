/* Webview UI. Renders messages and posts intent back to the extension host —
   all network work happens there, so nothing here needs the endpoint URL. */
(function () {
  const vscode = acquireVsCodeApi();

  const $ = (id) => document.getElementById(id);
  const messages = $('messages');
  const input = $('input');
  const sendBtn = $('send');
  const stopBtn = $('stop');
  const micBtn = $('mic');
  const empty = $('empty');
  const chipsEl = $('chips');
  const modeSel = $('mode');

  /** The assistant bubble currently streaming. */
  let current = null;
  let raw = '';
  let citations = [];
  let indexed = false;

  /* ── escaping & rendering ───────────────────────────────────────────── */

  const esc = (s) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // Plain-ASCII sentinel for extracted code blocks. A control character would
  // make this file binary to every text tool that touches it.
  const MARK = (i) => `⁣CODE${i}⁣`;

  /**
   * Minimal markdown: fenced code, inline code, bold, headings, lists, and
   * [n] citation chips. Deliberately small — a full parser is not worth the
   * bundle size in a sidebar, and everything here is escaped first.
   */
  /** Raw source of each rendered code block, so Apply writes exact bytes. */
  let codeSources = [];

  function render(md) {
    const blocks = [];
    codeSources = [];

    // The fence info string may carry `path=…`, marking the block as a real
    // edit rather than an illustrative snippet.
    let text = md.replace(
      /(^|\n)([^\n`]*)\n?```([^\n]*)\n?([\s\S]*?)```/g,
      (_, lead, before, info, code) => {
      const raw = code.replace(/\n$/, '');
      const body = esc(raw);
      const i = blocks.length;

      let pathMatch = /(?:^|\s)path=("[^"]+"|\S+)/.exec(info || '');
      let filePath = pathMatch ? pathMatch[1].replace(/^"|"$/g, '') : null;

      // Fallback: models sometimes name the file on the line above the fence
      // instead of in the info string. Recognise a bare relative path there so
      // the edit is still applyable rather than copy-paste-only.
      if (!filePath) {
        const above = (before || '').trim().replace(/^[*_`#\s]+|[*_`:\s]+$/g, '');
        if (/^[\w.@-]+(\/[\w.@-]+)*\.[A-Za-z0-9]+$/.test(above) && above.length < 200) {
          filePath = above;
        }
      }

      const lang = (info || '').trim().split(/\s+/)[0] || 'code';

      codeSources.push({ code: raw, path: filePath });

      const apply = filePath
        ? `<button class="apply" data-i="${i}" title="Review and apply to ${esc(filePath)}">Apply</button>`
        : '';
      const label = filePath ? esc(filePath) : esc(lang);

      blocks.push(
        `<div class="code${filePath ? ' editable' : ''}">` +
          `<div class="code-head"><span>${label}</span>` +
          `<span class="code-actions">${apply}<button class="copy">Copy</button></span></div>` +
          `<pre><code>${body}</code></pre></div>`,
      );
      // Keep the leading newline and any prose that wasn't a path, so the
      // surrounding text still renders.
      const keep = filePath && before.trim() === filePath ? '' : before;
      return `${lead}${keep}${MARK(i)}`;
      },
    );

    text = esc(text);
    text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/^### (.+)$/gm, '<h3>$1</h3>');
    text = text.replace(/^## (.+)$/gm, '<h2>$1</h2>');
    text = text.replace(/^# (.+)$/gm, '<h1>$1</h1>');

    text = text.replace(/\[(\d+)\]/g, (m, n) =>
      citations.some((c) => c.n === Number(n))
        ? `<button class="cite" data-n="${n}">${n}</button>`
        : m,
    );

    const lines = text.split('\n');
    let html = '';
    let inList = null;
    for (const line of lines) {
      const ul = line.match(/^\s*[-*]\s+(.*)$/);
      const ol = line.match(/^\s*(\d+)\.\s+(.*)$/);
      if (ul) {
        if (inList !== 'ul') { html += inList ? `</${inList}>` : ''; html += '<ul>'; inList = 'ul'; }
        html += `<li>${ul[1]}</li>`;
      } else if (ol) {
        if (inList !== 'ol') { html += inList ? `</${inList}>` : ''; html += '<ol>'; inList = 'ol'; }
        html += `<li>${ol[2]}</li>`;
      } else {
        if (inList) { html += `</${inList}>`; inList = null; }
        if (line.trim()) {
          html += /^<h[123]>/.test(line) ? line : `<p>${line}</p>`;
        }
      }
    }
    if (inList) html += `</${inList}>`;

    blocks.forEach((b, i) => {
      html = html.split(MARK(i)).join(b);
    });
    return html;
  }

  /* ── dom helpers ────────────────────────────────────────────────────── */

  const scroll = () => { messages.scrollTop = messages.scrollHeight; };
  const hideEmpty = () => { empty.hidden = true; };

  /** Chips the user dismissed; excluded until the context changes again. */
  const dismissed = new Set();

  function renderChips(chips, target, removable) {
    target.innerHTML = '';
    for (const c of chips ?? []) {
      if (removable && dismissed.has(c.label)) continue;
      const el = document.createElement('span');
      el.className = 'chip';
      el.innerHTML =
        '<span class="chip-label"></span>' +
        (c.detail ? '<span class="chip-detail"></span>' : '') +
        (removable ? '<button class="chip-x" title="Don’t send this">×</button>' : '');
      el.querySelector('.chip-label').textContent = c.label;
      if (c.detail) el.querySelector('.chip-detail').textContent = c.detail;
      if (removable) {
        el.querySelector('.chip-x').addEventListener('click', (e) => {
          e.stopPropagation();
          dismissed.add(c.label);
          el.remove();
          // Tell the host so the dropped item is not sent with the next turn.
          vscode.postMessage({ type: 'dismissContext', label: c.label });
        });
      }
      target.appendChild(el);
    }
  }

  function addUser(text, chips) {
    hideEmpty();
    const wrap = document.createElement('div');
    wrap.className = 'turn';

    if (chips?.length) {
      const c = document.createElement('div');
      c.className = 'chips sent';
      renderChips(chips, c);
      wrap.appendChild(c);
    }

    const el = document.createElement('div');
    el.className = 'msg user';
    el.textContent = text;
    wrap.appendChild(el);

    messages.appendChild(wrap);
    scroll();
  }

  function startAssistant() {
    hideEmpty();
    raw = '';
    citations = [];
    current = document.createElement('div');
    current.className = 'msg assistant';
    const body = document.createElement('div');
    body.className = 'body';
    current.appendChild(body);
    messages.appendChild(current);
    scroll();
  }

  function setStatus(text) {
    if (!current) return;
    let s = current.querySelector('.status');
    if (!text) { s?.remove(); return; }
    if (!s) {
      s = document.createElement('div');
      s.className = 'status';
      s.innerHTML = '<span class="dot"></span><span class="label"></span>';
      // Below the trace, so finished steps stay visible while the next runs.
      current.appendChild(s);
    }
    s.querySelector('.label').textContent = text;
    scroll();
  }

  /* ── activity trace ─────────────────────────────────────────────────── */

  /**
   * One persistent row per tool call, so the work is visible rather than a
   * single status line that overwrites itself. Knowing it read four files and
   * grepped for a symbol is what makes the answer checkable.
   */
  const TOOL_UI = {
    read_file:        { icon: '📄', verb: 'Read',      arg: (a) => a.path },
    list_files:       { icon: '📁', verb: 'Listed',    arg: (a) => a.glob || 'all files' },
    grep_workspace:   { icon: '🔍', verb: 'Searched',  arg: (a) => a.query },
    run_command:      { icon: '▶',  verb: 'Ran',       arg: (a) => a.command, mono: true },
    edit_file:        { icon: '✏️', verb: 'Edited',    arg: (a) => a.path },
    write_file:       { icon: '✏️', verb: 'Wrote',     arg: (a) => a.path },
    edit_file:        { icon: '✏️', verb: 'Edited',    arg: (a) => a.path },
    search_knowledge: { icon: '📚', verb: 'Searched project', arg: (a) => a.query },
    search_web:       { icon: '🌐', verb: 'Searched web',     arg: (a) => a.query },
    fetch_url:        { icon: '🔗', verb: 'Fetched',   arg: (a) => a.url },
  };

  function traceBox() {
    if (!current) return null;
    let box = current.querySelector('.trace');
    if (!box) {
      box = document.createElement('div');
      box.className = 'trace';
      current.insertBefore(box, current.firstChild);
    }
    return box;
  }

  /** Stable key so a 'running' row is replaced by its 'done' row. */
  const stepKey = (m) => `${m.name}:${JSON.stringify(m.args ?? {})}`;

  function upsertStep(m) {
    const box = traceBox();
    if (!box) return;

    const ui = TOOL_UI[m.name] ?? { icon: '⚙', verb: m.name, arg: () => '' };
    const key = stepKey(m);
    let row = box.querySelector(`[data-key="${CSS.escape(key)}"]`);

    if (!row) {
      row = document.createElement('div');
      row.className = 'step';
      row.dataset.key = key;
      row.innerHTML =
        '<span class="step-icon"></span>' +
        '<span class="step-verb"></span>' +
        '<span class="step-arg"></span>' +
        '<span class="step-detail"></span>';
      box.appendChild(row);
    }

    const running = m.status === 'running';
    row.classList.toggle('running', running);
    row.classList.toggle('failed', m.ok === false);

    row.querySelector('.step-icon').textContent = running ? '⏳' : ui.icon;
    row.querySelector('.step-verb').textContent = ui.verb;

    const argEl = row.querySelector('.step-arg');
    argEl.textContent = String(ui.arg(m.args ?? {}) ?? '');
    argEl.classList.toggle('mono', !!ui.mono);

    row.querySelector('.step-detail').textContent = running
      ? ''
      : [m.detail, m.ms != null ? `${formatMs(m.ms)}` : null].filter(Boolean).join(' · ');

    // A file the model read is a file the user may want to open.
    if (m.path) {
      row.classList.add('clickable');
      row.dataset.open = m.path;
    }
    scroll();
  }

  const formatMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);

  function paint() {
    if (!current) return;
    current.querySelector('.body').innerHTML = render(raw);
    scroll();
  }

  function addSources() {
    if (!current || !citations.length) return;
    const box = document.createElement('div');
    box.className = 'sources';
    box.innerHTML = '<div class="sources-label">Sources</div>';
    for (const c of citations) {
      const b = document.createElement('button');
      b.className = 'source-item';
      b.dataset.n = String(c.n);
      b.innerHTML = '<span class="n">' + c.n + '</span><span class="t"></span>';
      b.querySelector('.t').textContent = c.uri || c.title || '';
      box.appendChild(b);
    }
    current.appendChild(box);
    scroll();
  }

  function addVerdict(v) {
    if (!current || !v || !v.checked) return;
    const el = document.createElement('div');
    if (!v.problems.length) {
      el.className = 'verdict ok';
      el.textContent =
        `✓ all ${v.checked} cited claim${v.checked > 1 ? 's' : ''} verified against sources`;
    } else {
      el.className = 'verdict warn';
      const items = v.problems
        .map(
          (p) =>
            `<li><strong>${esc(p.verdict)}</strong> — ${esc(p.claim)}` +
            `${p.reason ? `<br><em>${esc(p.reason)}</em>` : ''}</li>`,
        )
        .join('');
      el.innerHTML =
        `⚠ ${v.problems.length} of ${v.checked} cited claims not fully supported<ul>${items}</ul>`;
    }
    current.appendChild(el);
    scroll();
  }

  const fmtNum = (n) => Number(n || 0).toLocaleString();

  /**
   * Per-answer cost, in the footer of the turn it belongs to.
   *
   * Reasoning tokens get their own figure because they are billed as output but
   * never shown — a 20-word answer can carry thousands of them, and a total
   * that folds them in silently makes the number look inexplicable.
   */
  function addUsage(u, totalMs) {
    if (!current || !u || (!u.in && !u.out)) return;
    const parts = [
      `${fmtNum(u.in)} in`,
      `${fmtNum(u.out)} out`,
      u.reasoning ? `${fmtNum(u.reasoning)} reasoning` : null,
      u.calls > 1 ? `${u.calls} calls` : null,
      totalMs ? formatMs(totalMs) : null,
      u.cost != null ? `$${u.cost.toFixed(4)}` : null,
    ].filter(Boolean);

    const el = document.createElement('div');
    el.className = 'usage';
    el.textContent = parts.join(' · ');
    el.title = 'Tokens used by every model call in this turn';
    current.appendChild(el);
    scroll();
  }

  /** The /usage command: what this instance has spent overall. */
  function addUsageReport(r) {
    hideEmpty();
    const t = r?.totals;
    const el = document.createElement('div');
    el.className = 'usage-report';
    if (!t || !t.turns) {
      el.textContent = 'No usage recorded yet.';
      messages.appendChild(el);
      scroll();
      return;
    }

    const rows = [
      ['Turns', fmtNum(t.turns)],
      ['Input tokens', fmtNum(t.tokensIn)],
      ['Output tokens', fmtNum(t.tokensOut)],
      ...(t.tokensReasoning ? [['of which reasoning', fmtNum(t.tokensReasoning)]] : []),
      ['Avg latency', t.avgLatencyMs ? formatMs(t.avgLatencyMs) : '—'],
      ['Estimated cost', t.cost != null ? `$${t.cost.toFixed(4)}` : 'set TAMIL_PRICES to estimate'],
    ];

    el.innerHTML =
      '<div class="ur-title">Usage</div>' +
      rows
        .map(
          ([k, v]) =>
            `<div class="ur-row"><span></span><b></b></div>`,
        )
        .join('') +
      (r.byModel?.length
        ? '<div class="ur-title">By model</div>' +
          r.byModel
            .map(() => `<div class="ur-row"><span></span><b></b></div>`)
            .join('')
        : '');

    // Fill via textContent so a model name can never inject markup.
    const cells = [...el.querySelectorAll('.ur-row')];
    rows.forEach(([k, v], i) => {
      cells[i].querySelector('span').textContent = k;
      cells[i].querySelector('b').textContent = v;
    });
    (r.byModel ?? []).forEach((m, i) => {
      const cell = cells[rows.length + i];
      if (!cell) return;
      cell.querySelector('span').textContent = m.model;
      cell.querySelector('b').textContent =
        `${fmtNum(m.tokensIn)} in · ${fmtNum(m.tokensOut)} out · ${m.turns} turns`;
    });

    messages.appendChild(el);
    scroll();
  }

  function addError(message) {
    hideEmpty();
    const el = document.createElement('div');
    el.className = 'error';
    el.textContent = message;
    (current ?? messages).appendChild(el);
    scroll();
  }

  function busy(on) {
    sendBtn.hidden = on;
    stopBtn.hidden = !on;
    input.disabled = on;
  }

  function updateEmptyState() {
    $('indexBtn').hidden = indexed;
    $('emptySub').textContent = indexed
      ? 'I can inspect project files directly and search indexed files semantically.'
      : 'I can inspect and search project files directly. Indexing is optional and adds semantic search.';
  }

  /* ── attachments ────────────────────────────────────────────────────── */

  /**
   * Images pasted or dropped onto the composer, plus documents the host has
   * extracted. Sent with the next question only — indexing them would make a
   * screenshot someone shared once turn up in searches forever.
   */
  let attachments = [];

  const IMAGE_MIME = /^image\/(png|jpe?g|webp|gif)$/i;

  function renderAttachments() {
    const box = $('attachments');
    box.innerHTML = '';
    for (const a of attachments) {
      const el = document.createElement('span');
      el.className = 'attach' + (a.status === 'error' ? ' failed' : '');
      el.innerHTML =
        (a.kind === 'image' && a.dataUrl
          ? `<img class="attach-thumb" alt="">`
          : '<span class="mi">📄</span>') +
        '<span class="attach-name"></span>' +
        '<span class="attach-meta"></span>' +
        '<button class="attach-x" title="Remove">×</button>';
      if (a.kind === 'image' && a.dataUrl) {
        el.querySelector('.attach-thumb').src = a.dataUrl;
      }
      el.querySelector('.attach-name').textContent = a.name;
      el.querySelector('.attach-meta').textContent =
        a.status === 'reading'
          ? 'reading…'
          : a.status === 'error'
            ? a.error || 'failed'
            : a.chars
              ? `${Math.round(a.chars / 1000)}k chars`
              : `${Math.round((a.bytes || 0) / 1024)} KB`;
      el.querySelector('.attach-x').addEventListener('click', () => {
        attachments = attachments.filter((x) => x.id !== a.id);
        renderAttachments();
      });
      box.appendChild(el);
    }
    box.hidden = attachments.length === 0;
  }

  function addFiles(files) {
    for (const file of Array.from(files || [])) {
      const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      if (IMAGE_MIME.test(file.type)) {
        const entry = {
          id,
          kind: 'image',
          name: file.name || 'pasted image',
          bytes: file.size,
          status: 'reading',
        };
        attachments.push(entry);
        renderAttachments();
        const r = new FileReader();
        r.onload = () => {
          entry.dataUrl = String(r.result);
          entry.status = 'ready';
          renderAttachments();
        };
        r.onerror = () => {
          entry.status = 'error';
          entry.error = 'could not read';
          renderAttachments();
        };
        r.readAsDataURL(file);
      } else {
        // Documents must be parsed by the worker; the webview cannot read a PDF.
        const entry = {
          id,
          kind: 'document',
          name: file.name || 'file',
          bytes: file.size,
          status: 'reading',
        };
        attachments.push(entry);
        renderAttachments();
        const r = new FileReader();
        r.onload = () => {
          vscode.postMessage({
            type: 'extract',
            id,
            name: entry.name,
            bytes: Array.from(new Uint8Array(r.result)),
          });
        };
        r.readAsArrayBuffer(file);
      }
    }
  }

  /* ── permission prompts ─────────────────────────────────────────────── */

  /**
   * Asks inline, in the conversation, rather than in a modal dialog.
   *
   * A modal covers the editor and steals focus from whatever the user was
   * reading; the decision belongs next to the work that prompted it. The card
   * disables itself once answered so the choice stays visible as a record.
   */
  function addPermission(m) {
    hideEmpty();
    const el = document.createElement('div');
    el.className = 'permission';
    el.innerHTML =
      '<div class="perm-head"><span class="perm-icon">▶</span>' +
      '<span class="perm-title">Run this command?</span></div>' +
      '<pre class="perm-cmd"></pre>' +
      '<div class="perm-cwd"></div>' +
      '<div class="perm-actions">' +
      '<button class="perm-yes" data-c="allow">Allow</button>' +
      '<button class="perm-always" data-c="always">Allow all this session</button>' +
      '<button class="perm-no" data-c="deny">Deny</button>' +
      '</div>';
    el.querySelector('.perm-cmd').textContent = m.command;
    el.querySelector('.perm-cwd').textContent = m.cwd || '';

    el.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-c]');
      if (!btn) return;
      const choice = btn.dataset.c;
      vscode.postMessage({ type: 'permissionResponse', id: m.id, choice });

      el.classList.add('answered', choice === 'deny' ? 'denied' : 'allowed');
      el.querySelector('.perm-actions').innerHTML =
        `<span class="perm-result">${
          choice === 'deny'
            ? 'Denied'
            : choice === 'always'
              ? 'Allowed — and for the rest of this session'
              : 'Allowed'
        }</span>`;
    });

    messages.appendChild(el);
    scroll();
  }

  /* ── voice search ───────────────────────────────────────────────────── */

  let recorder = null;
  let micStream = null;
  let audioChunks = [];

  function micState(s) {
    micBtn.classList.toggle('recording', s === 'recording');
    micBtn.disabled = s === 'busy';
    micBtn.textContent = s === 'busy' ? '…' : '🎤';
    micBtn.title =
      s === 'recording'
        ? 'Stop and transcribe'
        : s === 'busy'
          ? 'Transcribing…'
          : 'Search by voice';
  }

  function stopMic() {
    micStream?.getTracks().forEach((t) => t.stop());
    micStream = null;
    recorder = null;
  }

  async function startMic() {
    // The editor's webview sandbox can refuse the microphone outright. Say so
    // plainly rather than leaving a button that appears to do nothing.
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      addError('This editor build cannot record audio — use the desktop or web app for voice.');
      return;
    }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      addError(
        err?.name === 'NotAllowedError'
          ? 'Microphone permission denied.'
          : `Could not open the microphone: ${err?.message ?? err}`,
      );
      return;
    }

    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'].find((m) =>
      MediaRecorder.isTypeSupported?.(m),
    );
    recorder = new MediaRecorder(micStream, mime ? { mimeType: mime } : undefined);
    audioChunks = [];

    recorder.ondataavailable = (e) => {
      if (e.data.size) audioChunks.push(e.data);
    };
    recorder.onstop = async () => {
      const blob = new Blob(audioChunks, { type: mime || 'audio/webm' });
      stopMic();
      if (blob.size < 1200) {
        micState('idle');
        return;
      }
      micState('busy');
      // structuredClone can't carry a Blob to the extension host; a plain byte
      // array survives the hop.
      const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
      vscode.postMessage({
        type: 'transcribe',
        audio: bytes,
        filename: (mime || '').includes('ogg') ? 'voice.ogg' : 'voice.webm',
      });
    };

    recorder.start();
    micState('recording');
  }

  micBtn.addEventListener('click', () => {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    else startMic();
  });

  /* ── events from the extension host ─────────────────────────────────── */

  window.addEventListener('message', (e) => {
    const m = e.data;
    switch (m.type) {
      case 'init':
        indexed = !!m.indexed;
        if (m.mode) modeSel.value = m.mode;
        if (m.workspace) $('badge').textContent = m.workspace;
        updateEmptyState();
        break;
      case 'indexed':
        indexed = !!m.indexed;
        updateEmptyState();
        break;
      case 'context':
        // The composer's chips are the ones about to be sent, so they can be
        // dropped; the copy attached to a past turn is a record and cannot.
        renderChips(m.chips, chipsEl, true);
        break;
      case 'clear':
        messages.innerHTML = '';
        current = null;
        empty.hidden = false;
        busy(false);
        break;
      case 'userMessage':
        addUser(m.text);
        break;
      case 'start':
        startAssistant();
        setStatus('Thinking…');
        busy(true);
        break;
      case 'tool':
        upsertStep(m);
        setStatus(m.status === 'running' ? 'Working…' : 'Thinking…');
        break;
      case 'citations':
        citations = citations.concat(m.citations);
        paint();
        break;
      case 'delta':
        setStatus(null);
        raw += m.text;
        paint();
        break;
      case 'verifying':
        setStatus('Checking the answer against its sources…');
        break;
      case 'verification':
        setStatus(null);
        addVerdict(m.verification);
        break;
      case 'done':
        setStatus(null);
        citations = m.citations ?? [];
        paint();
        addSources();
        addUsage(m.usage, m.totalMs);
        break;
      case 'usageReport':
        addUsageReport(m.report);
        break;
      case 'error':
        setStatus(null);
        addError(m.message);
        break;
      case 'end':
        busy(false);
        current = null;
        break;
      case 'voiceText':
        micState('idle');
        input.value = input.value.trim()
          ? `${input.value.trim()} ${m.text}`
          : m.text;
        input.focus();
        input.dispatchEvent(new Event('input'));
        break;
      case 'voiceError':
        micState('idle');
        addError(m.message);
        break;
      case 'permission':
        addPermission(m);
        break;
      case 'extracted': {
        const a = attachments.find((x) => x.id === m.id);
        if (a) {
          if (m.error) { a.status = 'error'; a.error = m.error; }
          else { a.status = 'ready'; a.text = m.text; a.chars = m.chars; }
          renderAttachments();
        }
        break;
      }
      // The host read the file for us — the reliable path, since the webview
      // sandbox does not always deliver clipboard or drag payloads.
      case 'attachPending':
        attachments.push({
          id: m.id,
          kind: m.kind,
          name: m.name,
          bytes: 0,
          status: 'reading',
        });
        renderAttachments();
        break;
      case 'attachReady': {
        const a = attachments.find((x) => x.id === m.id);
        if (a) {
          a.status = 'ready';
          a.kind = m.kind;
          a.name = m.name;
          a.bytes = m.bytes || 0;
          if (m.kind === 'image') a.dataUrl = m.dataUrl;
          else { a.text = m.text; a.chars = m.chars; }
          renderAttachments();
        }
        break;
      }
      case 'attachFailed': {
        const a = attachments.find((x) => x.id === m.id);
        if (a) { a.status = 'error'; a.error = m.error; renderAttachments(); }
        break;
      }
      case 'edited': {
        // An applied edit belongs in the trace too — it is the most consequential
        // thing that happens in a turn, and it happens after the answer streamed.
        upsertStep({
          name: 'edit_file',
          args: { path: m.path },
          status: 'done',
          detail: m.detail,
          ok: true,
          path: m.path,
        });
        break;
      }
      case 'editApplied': {
        const el = document.createElement('div');
        el.className = 'verdict ok';
        el.textContent = `✓ applied to ${m.path}`;
        (current ?? messages).appendChild(el);
        scroll();
        break;
      }
    }
  });

  /* ── user intent ────────────────────────────────────────────────────── */

  function send(text) {
    const q = (text ?? input.value).trim();
    if (!q) return;
    // Show what was attached alongside the question, so it is never a mystery
    // what the model could actually see.
    const chips = [...chipsEl.querySelectorAll('.chip')].map((el) => ({
      label: el.querySelector('.chip-label').textContent,
      detail: el.querySelector('.chip-detail')?.textContent,
    }));
    addUser(q, chips);
    if (!text) {
      input.value = '';
      input.style.height = 'auto';
    }
    const payload = attachments
      .filter((a) => a.status === 'ready')
      .map((a) =>
        a.kind === 'image'
          ? { kind: 'image', name: a.name, dataUrl: a.dataUrl, bytes: a.bytes }
          : { kind: 'document', name: a.name, text: a.text, chars: a.chars },
      );
    attachments = [];
    renderAttachments();
    vscode.postMessage({ type: 'ask', text: q, attachments: payload });
  }

  /* ── + menu and slash commands ──────────────────────────────────────── */

  const plusBtn = $('plus');
  const plusMenu = $('plusMenu');
  const slashMenu = $('slash');

  /**
   * Commands typed as `/name`. They expand into an ordinary question rather
   * than being special-cased downstream, so one prompt path handles everything
   * and a command is always something the user could have typed themselves.
   */
  const COMMANDS = [
    { name: 'explain',  hint: 'Explain the current file',      text: 'Explain this file: what it does, how it is used, and anything surprising in it.' },
    { name: 'review',   hint: 'Review for bugs',               text: 'Review this file for bugs, edge cases and anything that will bite later. Name the symbol and line for each.' },
    { name: 'fix',      hint: 'Fix the reported problems',     text: 'Fix the problems the editor is reporting in this file. Show the corrected file so I can apply it.' },
    { name: 'test',     hint: 'Write tests',                   text: 'Write tests for this file using whatever test framework this project already uses.' },
    { name: 'run',      hint: 'Run this project',              text: 'Run this project: work out the right command from its own manifest and run it.' },
    { name: 'install',  hint: 'Install dependencies',          text: 'Install this project’s dependencies using the right package manager for it.' },
    { name: 'usages',   hint: 'Find usages of the selection',  text: 'Where else in this project is the selected code used? Search the workspace.' },
    { name: 'index',    hint: 'Index this workspace',          action: () => vscode.postMessage({ type: 'indexWorkspace' }) },
    { name: 'new',      hint: 'Start a new chat',              action: () => vscode.postMessage({ type: 'newChat' }) },
    { name: 'usage',    hint: 'Tokens and cost so far',       action: () => vscode.postMessage({ type: 'usage' }) },
  ];

  let slashIndex = 0;

  const menuOpen = (el) => !el.hidden;
  function closeMenus() {
    plusMenu.hidden = true;
    slashMenu.hidden = true;
  }

  function renderSlash(filter) {
    const matches = COMMANDS.filter((c) => c.name.startsWith(filter));
    if (!matches.length) {
      slashMenu.hidden = true;
      return;
    }
    slashIndex = Math.min(slashIndex, matches.length - 1);
    slashMenu.innerHTML = '';
    matches.forEach((c, i) => {
      const b = document.createElement('button');
      b.dataset.cmd = c.name;
      b.className = i === slashIndex ? 'active' : '';
      b.innerHTML = `<span class="mi">/</span><b></b><span class="hint"></span>`;
      b.querySelector('b').textContent = c.name;
      b.querySelector('.hint').textContent = c.hint;
      slashMenu.appendChild(b);
    });
    slashMenu.hidden = false;
    slashMenu._matches = matches;
  }

  function runCommand(name) {
    const c = COMMANDS.find((x) => x.name === name);
    closeMenus();
    input.value = '';
    input.style.height = 'auto';
    if (!c) return;
    if (c.action) c.action();
    else send(c.text);
  }

  plusBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    slashMenu.hidden = true;
    plusMenu.hidden = !plusMenu.hidden;
  });

  plusMenu.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    closeMenus();
    vscode.postMessage({ type: act });
  });

  slashMenu.addEventListener('click', (e) => {
    const name = e.target.closest('[data-cmd]')?.dataset.cmd;
    if (name) runCommand(name);
  });

  document.addEventListener('click', () => closeMenus());

  sendBtn.addEventListener('click', () => send());
  stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
  $('newChatBtn').addEventListener('click', () =>
    vscode.postMessage({ type: 'newChat' }),
  );

  modeSel.addEventListener('change', () =>
    vscode.postMessage({ type: 'setMode', mode: modeSel.value }),
  );

  input.addEventListener('keydown', (e) => {
    // While the command list is open the arrow keys and Enter belong to it.
    if (menuOpen(slashMenu)) {
      const matches = slashMenu._matches ?? [];
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        slashIndex =
          (slashIndex + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) %
          matches.length;
        renderSlash(input.value.slice(1).trim().toLowerCase());
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        runCommand(matches[slashIndex]?.name);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMenus();
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });

  // Paste a screenshot straight into the composer — the fastest path from
  // "look at this" to an answer.
  input.addEventListener('paste', (e) => {
    const files = Array.from(e.clipboardData?.files || []);
    if (files.length) {
      e.preventDefault();
      addFiles(files);
    }
  });

  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      addFiles(e.dataTransfer.files);
    }
  });

  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;

    const v = input.value;
    if (v.startsWith('/') && !v.includes('\n')) {
      slashIndex = 0;
      plusMenu.hidden = true;
      renderSlash(v.slice(1).trim().toLowerCase());
    } else {
      slashMenu.hidden = true;
    }
  });

  $('indexBtn').addEventListener('click', () =>
    vscode.postMessage({ type: 'indexWorkspace' }),
  );

  $('starters').addEventListener('click', (e) => {
    const q = e.target.closest('button')?.dataset.q;
    if (q) send(q);
  });

  document.addEventListener('click', (e) => {
    const step = e.target.closest('.step.clickable');
    if (step?.dataset.open) {
      vscode.postMessage({ type: 'openFile', path: step.dataset.open });
      return;
    }

    const cite = e.target.closest('.cite, .source-item');
    if (cite?.dataset.n) {
      vscode.postMessage({ type: 'openCitation', n: Number(cite.dataset.n) });
      return;
    }
    const apply = e.target.closest('.apply');
    if (apply) {
      const src = codeSources[Number(apply.dataset.i)];
      if (src?.path) {
        vscode.postMessage({
          type: 'applyEdit',
          path: src.path,
          content: src.code,
        });
      }
      return;
    }

    const copy = e.target.closest('.copy');
    if (copy) {
      const pre = copy.closest('.code')?.querySelector('code');
      if (pre) {
        navigator.clipboard.writeText(pre.innerText);
        copy.textContent = 'Copied';
        setTimeout(() => (copy.textContent = 'Copy'), 1500);
      }
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
