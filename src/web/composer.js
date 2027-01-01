// The composer: text, photos, files and voice notes (docs/app.md). chat.js, after it, draws the thread and fetches (poll).
const LIM = CFG.limits,
  MAXPX = 2048,
  MAXREC = 600,
  HOLD_MIN = 500;
let attach = false,
  tray = [],
  rec = null,
  hold = null,
  starting = false,
  draft = null;
// The row: the mic while there is nothing to send, send once there is; the recording bar in place of + and the input.
function buttons() {
  const empty = !$('text').value.trim() && !tray.length,
    r = !!rec;
  $('add').hidden = !attach || r;
  $('text').hidden = r;
  $('rec').hidden = !r;
  $('rec-x').hidden = !r;
  $('mic').hidden = !(r || (attach && empty));
  $('send').hidden = !$('mic').hidden;
  const m = $('mic');
  m.textContent = '';
  m.append(icon(r && rec.locked ? 'send' : 'mic'));
  m.classList.toggle('on', r && !rec.locked);
  m.setAttribute(
    'aria-label',
    r ? (rec.locked ? 'Send voice note' : 'Release to send') : 'Voice note: hold to record, or click to start',
  );
  if (r) $('menu').hidden = true;
  $('add').setAttribute('aria-expanded', String(!$('menu').hidden));
}
function grow() {
  const t = $('text');
  t.style.height = 'auto';
  t.style.height = t.scrollHeight + 2 + 'px';
}
// Attachments: each uploads as soon as it is picked, with progress, cancel and retry.
function drawTray() {
  const t = $('tray');
  t.textContent = '';
  t.hidden = !tray.length;
  for (const it of tray) {
    const d = el('div', 'att');
    const th = el('div', 'th');
    if (it.url) {
      const i = el('img');
      i.src = it.url;
      i.alt = '';
      th.append(i);
    } else th.append(icon(it.voice ? 'mic' : 'file'));
    d.append(th, el('span', 'nm', it.name));
    if (it.state === 'up' || it.state === 'prep') {
      const b = el('div', 'bar');
      b.style.width = Math.round((it.pct || 0) * 100) + '%';
      it.bar = b;
      d.append(b);
    }
    if (it.state === 'err') {
      d.append(el('span', 'er', it.err));
      if (it.blob) {
        const r = el('button', 're', 'Retry');
        r.type = 'button';
        r.addEventListener('click', () => upload(it));
        d.append(r);
      }
    }
    const x = el('button', 'x');
    x.type = 'button';
    x.setAttribute('aria-label', 'Remove ' + it.name);
    const s = el('span');
    s.append(icon('x'));
    x.append(s);
    x.addEventListener('click', () => drop(it));
    d.append(x);
    t.append(d);
  }
  buttons();
}
function drop(it) {
  if (it.xhr) it.xhr.abort();
  if (it.url) URL.revokeObjectURL(it.url);
  tray = tray.filter(i => i !== it);
  drawTray();
}
function clearTray() {
  for (const it of tray) if (it.url) URL.revokeObjectURL(it.url);
  tray = [];
  drawTray();
}
function base(n) {
  const i = n.lastIndexOf('.');
  return i > 0 ? n.slice(0, i) : n || 'photo';
}
// Photos are re-encoded as JPEG at most 2048px on the long side: HEIC becomes something the
// model reads, a 12 MP shot fits the 5 MB limit, and the location in its metadata is dropped.
async function prepImage(f) {
  if (f.type === 'image/gif' && f.size <= LIM.image) return f;
  const u = URL.createObjectURL(f);
  try {
    const i = new Image();
    i.src = u;
    await i.decode();
    const s = Math.min(1, MAXPX / Math.max(i.naturalWidth, i.naturalHeight)),
      c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(i.naturalWidth * s));
    c.height = Math.max(1, Math.round(i.naturalHeight * s));
    c.getContext('2d').drawImage(i, 0, 0, c.width, c.height);
    let q = 0.85,
      b;
    do {
      b = await new Promise(r => c.toBlob(r, 'image/jpeg', q));
      q -= 0.15;
    } while (b && b.size > LIM.image && q > 0.3);
    if (!b) throw 0;
    return new File([b], base(f.name) + '.jpg', { type: 'image/jpeg' });
  } catch (e) {
    throw new Error("can't read this photo here; save it as JPEG and try again");
  } finally {
    URL.revokeObjectURL(u);
  }
}
async function addFiles(list, photo) {
  for (const f of list) {
    if (tray.length >= LIM.files) {
      say('At most ' + LIM.files + ' files per message.');
      break;
    }
    if (f.type.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(f.name)) {
      const it = { name: f.name || 'video', video: true, state: 'up', pct: 0, blob: f };
      tray.push(it);
      if (f.size > LIM.video) {
        it.state = 'err';
        it.err = 'too large (max ' + size(LIM.video) + ')';
        delete it.blob;
        drawTray();
        continue;
      }
      upload(it);
      continue;
    }
    const img = photo || f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name);
    const it = { name: f.name || (img ? 'photo' : 'file'), state: 'prep', pct: 0 };
    tray.push(it);
    drawTray();
    try {
      it.blob = img ? await prepImage(f) : f;
    } catch (e) {
      it.state = 'err';
      it.err = e.message;
      drawTray();
      continue;
    }
    if (img) it.url = URL.createObjectURL(it.blob);
    const lim = img ? LIM.image : f.type === 'application/pdf' || /\.pdf$/i.test(f.name) ? LIM.pdf : LIM.text;
    if (it.blob.size > lim) {
      it.state = 'err';
      it.err = 'too large (max ' + size(lim) + ')';
      delete it.blob;
      drawTray();
      continue;
    }
    upload(it);
  }
}
// A video goes in pieces; Retry after a dropped connection carries on from what the server has.
function uploadVideo(it) {
  it.state = 'up';
  it.err = '';
  drawTray();
  const total = it.blob.size;
  const next = () => {
    const off = it.got || 0;
    const x = new XMLHttpRequest();
    it.xhr = x;
    x.open('POST', API + 'upload');
    x.setRequestHeader('content-type', it.blob.type || 'application/octet-stream');
    x.setRequestHeader('x-upload-name', encodeURIComponent(it.blob.name || it.name));
    x.setRequestHeader('x-upload-total', String(total));
    x.setRequestHeader('x-upload-offset', String(off));
    if (it.part) x.setRequestHeader('x-upload-id', it.part);
    x.upload.onprogress = e => {
      if (e.lengthComputable && it.bar) {
        it.pct = (off + e.loaded) / total;
        it.bar.style.width = Math.round(it.pct * 100) + '%';
      }
    };
    x.onload = () => {
      it.xhr = null;
      let j = {};
      try {
        j = JSON.parse(x.responseText);
      } catch (e) {}
      if (x.status === 401) {
        location.href = '/app/login';
        return;
      }
      if (x.status === 201) {
        it.state = 'done';
        it.id = j.id;
        drawTray();
        return;
      }
      if (x.status === 200 || (x.status === 409 && typeof j.received === 'number')) {
        it.part = j.id || it.part;
        it.got = j.received;
        it.pct = it.got / total;
        return next();
      }
      if (x.status === 404) {
        it.part = null;
        it.got = 0;
      }
      it.state = 'err';
      it.err = j.error || 'upload failed (' + x.status + ')';
      drawTray();
    };
    x.onerror = () => {
      it.xhr = null;
      it.state = 'err';
      it.err = 'network error; Retry carries on';
      drawTray();
    };
    x.send(it.blob.slice(off, Math.min(total, off + LIM.chunk)));
  };
  next();
}
function upload(it) {
  if (it.video) return uploadVideo(it);
  it.state = 'up';
  it.pct = 0;
  it.err = '';
  drawTray();
  const x = new XMLHttpRequest();
  it.xhr = x;
  x.open('POST', API + 'upload');
  x.setRequestHeader('content-type', it.blob.type || 'application/octet-stream');
  x.setRequestHeader('x-upload-name', encodeURIComponent(it.blob.name || it.name));
  x.upload.onprogress = e => {
    if (e.lengthComputable && it.bar) {
      it.pct = e.loaded / e.total;
      it.bar.style.width = Math.round(it.pct * 100) + '%';
    }
  };
  x.onload = () => {
    it.xhr = null;
    let j = {};
    try {
      j = JSON.parse(x.responseText);
    } catch (e) {}
    if (x.status === 401) {
      location.href = '/app/login';
      return;
    }
    if (x.status === 201) {
      it.state = 'done';
      it.id = j.id;
      if (it.voice) return sendVoice(it);
    } else {
      it.state = 'err';
      it.err = j.error || 'upload failed (' + x.status + ')';
    }
    drawTray();
  };
  x.onerror = () => {
    it.xhr = null;
    it.state = 'err';
    it.err = 'network error; is your VPN (Tailscale, say) on?';
    drawTray();
  };
  x.send(it.blob);
}
// Each message carries a client id, kept across retries, so the server says it once however often it's sent.
function send(text, ids, cid) {
  return post(API + 'send', { text, uploads: ids, cid });
}
async function sendVoice(it) {
  try {
    await send('', [it.id], it.cid);
    drop(it);
    say('');
    poll();
  } catch (e) {
    it.state = 'err';
    it.err = 'not sent: ' + e.message;
    drawTray();
  }
}
$('say').addEventListener('submit', async e => {
  e.preventDefault();
  if (rec) return;
  const t = sentText($('text').value);
  if (tray.some(i => i.state === 'up' || i.state === 'prep')) return say('Wait for the attachments to finish uploading.');
  if (tray.some(i => i.state === 'err')) return say('Retry or remove the attachment that failed.');
  const ids = tray.map(i => i.id);
  if (!t && !ids.length) return;
  const b = $('send');
  b.disabled = true;
  const key = t + '\n' + ids.join(',');
  if (!draft || draft.key !== key) draft = { key, cid: newCid() };
  try {
    await send(t, ids, draft.cid);
    draft = null;
    $('text').value = '';
    keepDraft();
    grow();
    clearTray();
    say('');
    poll();
  } catch (e) {
    say('Not sent: ' + e.message);
  } finally {
    b.disabled = false;
    buttons();
  }
});
$('text').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('say').requestSubmit();
});
$('text').addEventListener('input', () => {
  keepDraft();
  grow();
  buttons();
});
$('add').addEventListener('click', () => {
  $('menu').hidden = !$('menu').hidden;
  buttons();
});
for (const [b, f] of [
  ['pick-photo', 'f-photo'],
  ['pick-camera', 'f-camera'],
  ['pick-file', 'f-file'],
]) {
  $(b).addEventListener('click', () => {
    $('menu').hidden = true;
    buttons();
    $(f).click();
  });
  $(f).addEventListener('change', e => {
    const l = [...e.target.files];
    e.target.value = '';
    addFiles(l, f !== 'f-file');
  });
}
// Voice: hold the mic to record and release to send, slide left (or X) to cancel, slide up to
// lock; with a mouse or the keyboard, click to start and click again to send. The microphone is
// asked for only when the mic is first used.
async function startRec(locked) {
  if (rec || starting) return;
  if (!navigator.mediaDevices || !window.MediaRecorder) return say("This browser can't record audio.");
  const h = hold;
  let stream;
  starting = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    return say(
      e.name === 'NotAllowedError' || e.name === 'SecurityError'
        ? 'Microphone access is off for Mormo. Allow it in Settings (on iPhone: Settings > Apps > Safari > Microphone), then try again.'
        : e.name === 'NotFoundError'
          ? 'No microphone found.'
          : 'Microphone error: ' + e.message,
    );
  } finally {
    starting = false;
  }
  // Released while the permission prompt was up: that first hold only granted the microphone.
  if (!locked && (!h || h.up)) {
    stream.getTracks().forEach(t => t.stop());
    return say('Microphone ready. Hold the mic to record, release to send.');
  }
  const type = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find(t =>
    MediaRecorder.isTypeSupported(t),
  );
  let mr;
  try {
    mr = type ? new MediaRecorder(stream, { mimeType: type }) : new MediaRecorder(stream);
  } catch (e) {
    stream.getTracks().forEach(t => t.stop());
    return say("Can't record: " + e.message);
  }
  const chunks = [];
  mr.ondataavailable = e => {
    if (e.data && e.data.size) chunks.push(e.data);
  };
  rec = { mr, stream, chunks, start: Date.now(), locked: !!locked };
  mr.start(1000);
  say('');
  $('rec-hint').textContent = locked ? 'tap send when done' : 'slide left to cancel';
  $('rec-hint').style.transform = '';
  $('rec-time').textContent = '0:00';
  rec.tick = setInterval(() => {
    const s = (Date.now() - rec.start) / 1000;
    $('rec-time').textContent = clock(s);
    if (s >= MAXREC) stopRec(true);
  }, 250);
  buttons();
}
function stopRec(keep) {
  const r = rec;
  if (!r) return;
  rec = null;
  clearInterval(r.tick);
  const secs = (Date.now() - r.start) / 1000;
  r.mr.onstop = () => {
    r.stream.getTracks().forEach(t => t.stop());
    if (!keep) return;
    const type = (r.mr.mimeType || 'audio/mp4').split(';')[0];
    const blob = new Blob(r.chunks, { type });
    if (!blob.size) return say('Nothing was recorded.');
    const ext = type.includes('webm') ? 'webm' : type.includes('ogg') ? 'ogg' : 'm4a';
    const it = {
      name: 'voice note ' + clock(secs),
      voice: true,
      cid: newCid(),
      state: 'up',
      pct: 0,
      blob: new File([blob], 'voice-note.' + ext, { type }),
    };
    tray.push(it);
    upload(it);
  };
  try {
    r.mr.stop();
  } catch (e) {
    r.stream.getTracks().forEach(t => t.stop());
  }
  if (!keep) say('Recording cancelled.');
  buttons();
}
// Touch goes by pointer events, and the click a touch also fires is ignored; a mouse or the
// keyboard clicks once to start and again to send.
const mic = $('mic');
let lastTouch = 0,
  tapSend = false;
mic.addEventListener('pointerdown', e => {
  if (e.pointerType === 'mouse') return;
  lastTouch = Date.now();
  e.preventDefault();
  if (rec && rec.locked) {
    tapSend = true;
    return;
  }
  if (rec || starting) return;
  try {
    mic.setPointerCapture(e.pointerId);
  } catch (x) {}
  hold = { x: e.clientX, y: e.clientY, up: false };
  startRec(false);
});
mic.addEventListener('pointermove', e => {
  if (!hold || !rec || rec.locked) return;
  const dx = e.clientX - hold.x,
    dy = e.clientY - hold.y;
  if (dx < -100) {
    hold = null;
    return stopRec(false);
  }
  if (dy < -80) {
    rec.locked = true;
    $('rec-hint').textContent = 'locked: tap send when done';
    $('rec-hint').style.transform = '';
    return buttons();
  }
  $('rec-hint').style.transform = 'translateX(' + Math.min(0, dx) + 'px)';
});
mic.addEventListener('pointerup', e => {
  if (e.pointerType === 'mouse') return;
  lastTouch = Date.now();
  if (tapSend) {
    tapSend = false;
    return stopRec(true);
  }
  const h = hold;
  hold = null;
  if (h) h.up = true;
  if (!rec || rec.locked) return;
  if (Date.now() - rec.start < HOLD_MIN) {
    stopRec(false);
    return say('Hold the mic to record, release to send.');
  }
  stopRec(true);
});
mic.addEventListener('pointercancel', () => {
  tapSend = false;
  const h = hold;
  hold = null;
  if (h) h.up = true;
  if (rec && !rec.locked) stopRec(false);
});
mic.addEventListener('click', () => {
  if (Date.now() - lastTouch < 1000) return;
  if (rec) {
    if (rec.locked) stopRec(true);
    return;
  }
  startRec(true);
});
$('rec-x').addEventListener('click', () => stopRec(false));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && rec) stopRec(false);
});
// Paste and drop attach files as the + button does (same limits, thumbnails and X); rich text pastes as plain text.
$('text').addEventListener('paste', e => {
  const a = pasteAction(e.clipboardData);
  if (!a) return;
  e.preventDefault();
  if (a === 'text') {
    const t = $('text');
    t.setRangeText(e.clipboardData.getData('text/plain'), t.selectionStart, t.selectionEnd, 'end');
    keepDraft();
    grow();
    buttons();
    return;
  }
  if (!attach) return say("Attachments aren't set up.");
  addFiles([...e.clipboardData.files], false);
});
let drag = 0;
const hasFiles = e => !!e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
document.addEventListener('dragenter', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  drag++;
  $('composer').classList.add('drop');
});
document.addEventListener('dragover', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = attach ? 'copy' : 'none';
});
document.addEventListener('dragleave', e => {
  if (!hasFiles(e)) return;
  if (--drag <= 0) {
    drag = 0;
    $('composer').classList.remove('drop');
  }
});
document.addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  drag = 0;
  $('composer').classList.remove('drop');
  if (!attach) return say("Attachments aren't set up.");
  addFiles([...e.dataTransfer.files], false);
});
// An unsent message survives a look at another tab of the app: kept in this window only, gone once sent.
const DRAFT = 'mormo.draft';
function keepDraft() {
  try {
    const t = $('text').value;
    if (t) sessionStorage.setItem(DRAFT, t);
    else sessionStorage.removeItem(DRAFT);
  } catch (e) {}
}
try {
  $('text').value = sessionStorage.getItem(DRAFT) || '';
} catch (e) {}
grow();
