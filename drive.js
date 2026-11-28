// Optional direct upload to Google Drive (requires internet + an OAuth Client ID).
// Uses Google Identity Services token flow with the narrow `drive.file` scope:
// the app can only see files/folders it created itself.
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER = 'DocScan';
let gisPromise = null;
let tokenClient = null, tokenClientId = null;
let token = null, tokenExp = 0;
let pending = null;

export function preload() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (!gisPromise) {
    gisPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { gisPromise = null; s.remove(); reject(new Error('Could not load Google sign-in. Are you online?')); };
      document.head.appendChild(s);
    });
  }
  return gisPromise;
}

function requestToken(clientId) {
  return new Promise((resolve, reject) => {
    if (!tokenClient || tokenClientId !== clientId) {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPE,
        callback: (resp) => {
          const p = pending; pending = null;
          if (!p) return;
          if (resp.error) p.reject(new Error(resp.error_description || resp.error));
          else {
            token = resp.access_token;
            tokenExp = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
            p.resolve(token);
          }
        },
        error_callback: (err) => {
          const p = pending; pending = null;
          p?.reject(new Error(err?.type === 'popup_closed' ? 'Google sign-in was closed.' : err?.message || 'Google sign-in failed.'));
        },
      });
      tokenClientId = clientId;
    }
    pending = { resolve, reject };
    tokenClient.requestAccessToken({ prompt: '' });
  });
}

async function api(url, t, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${t}`, ...(opts.headers || {}) } });
  if (r.status === 401) { token = null; throw new Error('Google session expired. Please try again.'); }
  if (!r.ok) throw new Error(`Google Drive error ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function ensureFolder(t) {
  const key = 'docscan.driveFolder';
  const cached = localStorage.getItem(key);
  if (cached) {
    try {
      const f = await api(`https://www.googleapis.com/drive/v3/files/${cached}?fields=id,trashed`, t);
      if (!f.trashed) return f.id;
    } catch { /* fall through */ }
  }
  const q = encodeURIComponent(`name='${FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const list = await api(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&spaces=drive`, t);
  let id = list.files?.[0]?.id;
  if (!id) {
    const f = await api('https://www.googleapis.com/drive/v3/files?fields=id', t, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER, mimeType: 'application/vnd.google-apps.folder' }),
    });
    id = f.id;
  }
  localStorage.setItem(key, id);
  return id;
}

export async function upload(blob, name, clientId) {
  if (!navigator.onLine) throw new Error('You are offline. Connect to the internet to upload to Google Drive.');
  if (!window.google?.accounts?.oauth2) await preload();
  const t = token && Date.now() < tokenExp ? token : await requestToken(clientId);
  const folder = await ensureFolder(t);
  const meta = { name, mimeType: 'application/pdf', parents: [folder] };
  const boundary = 'docscan' + Math.random().toString(36).slice(2);
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
    `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
    blob,
    `\r\n--${boundary}--`,
  ]);
  return api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink', t, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
}
