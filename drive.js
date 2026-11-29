// Upload a PDF into a Google Drive folder the user picks (requires internet + a Google Cloud
// OAuth Client ID and API key, see README). Uses Google Identity Services for sign-in, the
// Google Picker for folder selection, and the narrow `drive.file` scope: the app can only touch
// files it creates and folders the user explicitly picks.
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const LAST_FOLDER_KEY = 'docscan.driveFolder';
let gisPromise = null, pickerPromise = null;
let tokenClient = null, tokenClientId = null;
let token = null, tokenExp = 0;
let pending = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { s.remove(); reject(new Error('Could not reach Google. Are you online?')); };
    document.head.appendChild(s);
  });
}

// Load Google's scripts ahead of time so the sign-in popup can open straight from a tap.
export function preload() {
  const gis = window.google?.accounts?.oauth2 ? Promise.resolve()
    : (gisPromise ||= loadScript('https://accounts.google.com/gsi/client').catch((e) => { gisPromise = null; throw e; }));
  const picker = window.google?.picker ? Promise.resolve()
    : (pickerPromise ||= loadScript('https://apis.google.com/js/api.js')
      .then(() => new Promise((resolve, reject) => window.gapi.load('picker', { callback: resolve, onerror: () => reject(new Error('Could not load the Google Drive folder picker.')) })))
      .catch((e) => { pickerPromise = null; throw e; }));
  return Promise.all([gis, picker]);
}
export const isReady = () => !!(window.google?.accounts?.oauth2 && window.google?.picker);

function requestToken(clientId) {
  return new Promise((resolve, reject) => {
    if (!tokenClient || tokenClientId !== clientId) {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPE,
        callback: (resp) => {
          const p = pending; pending = null;
          if (!p) return;
          if (resp.error) p.reject(new Error('Google sign-in failed: ' + (resp.error_description || resp.error)));
          else {
            token = resp.access_token;
            tokenExp = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
            p.resolve(token);
          }
        },
        error_callback: (err) => {
          const p = pending; pending = null;
          const msg = err?.type === 'popup_closed' ? 'Google sign-in was closed.'
            : err?.type === 'popup_failed_to_open' ? 'The Google sign-in window was blocked. Tap Upload to Google Drive again.'
              : 'Google sign-in failed.';
          p?.reject(Object.assign(new Error(msg), { quiet: err?.type === 'popup_closed' }));
        },
      });
      tokenClientId = clientId;
    }
    pending = { resolve, reject };
    tokenClient.requestAccessToken({ prompt: token ? '' : 'select_account' });
  });
}

function pickFolder(t, apiKey, appId) {
  return new Promise((resolve) => {
    const P = google.picker;
    const folders = new P.DocsView(P.ViewId.FOLDERS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(true)
      .setMimeTypes('application/vnd.google-apps.folder')
      .setParent('root');
    const builder = new P.PickerBuilder()
      .setTitle('Choose a Google Drive folder for the PDF')
      .addView(folders)
      .setOAuthToken(t)
      .setOrigin(location.origin)
      .setCallback((data) => {
        if (data.action === P.Action.PICKED) resolve({ id: data.docs[0].id, name: data.docs[0].name });
        else if (data.action === P.Action.CANCEL) resolve(null);
      });
    if (apiKey) builder.setDeveloperKey(apiKey);
    if (appId) builder.setAppId(appId);
    const w = Math.max(320, Math.min(1051, window.innerWidth - 16)), h = Math.max(380, Math.min(650, window.innerHeight - 32));
    builder.setSize(w, h);
    builder.build().setVisible(true);
  });
}

async function uploadTo(t, blob, name, folderId) {
  const meta = { name, mimeType: 'application/pdf', parents: [folderId] };
  const boundary = 'docscan' + Math.random().toString(36).slice(2);
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
    `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
    blob,
    `\r\n--${boundary}--`,
  ]);
  const r = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink', {
    method: 'POST',
    headers: { Authorization: `Bearer ${t}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  if (r.status === 401) { token = null; throw new Error('Google session expired. Please try again.'); }
  if (!r.ok) throw new Error(`Google Drive upload failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// Sign in (if needed) → let the user pick a folder → upload. Returns null if the user cancelled.
// `beforePicker` runs right before the picker opens (e.g. to close a modal dialog that would cover it).
export async function pickFolderAndUpload(blob, name, { clientId, apiKey, beforePicker, onUploading }) {
  if (!navigator.onLine) throw new Error('You are offline. Connect to the internet to upload to Google Drive.');
  if (!isReady()) await preload();
  const t = token && Date.now() < tokenExp ? token : await requestToken(clientId);
  beforePicker?.();
  const appId = (clientId.match(/^(\d+)-/) || [])[1];
  const folder = await pickFolder(t, apiKey, appId);
  if (!folder) return null;
  onUploading?.(folder);
  const file = await uploadTo(t, blob, name, folder.id);
  localStorage.setItem(LAST_FOLDER_KEY, JSON.stringify(folder));
  return { file, folder };
}
