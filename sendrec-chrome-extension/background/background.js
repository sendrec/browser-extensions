// Background service worker for SendRec Chrome Extension
// Handles recording state and upload logic

let recordingState = {
  status: 'idle', // idle, recording, paused, uploading, done, error
  startTime: null,
  pausedDuration: 0,
  pauseStart: null,
  elapsed: 0,
  progress: 0,
  shareUrl: null,
  error: null,
  failedTake: null // download URLs of a recording whose upload failed
};

// Chrome stops this worker after about 30 seconds without events, also in the
// middle of a recording, so the state is saved and read back on the next start.
// It only means something while the offscreen document that records is alive.
const restored = (async () => {
  const saved = await chrome.storage.session.get('recordingState');
  if (saved.recordingState && await hasOffscreenDocument()) {
    recordingState = saved.recordingState;
  }
})();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  restored.then(() => handleMessage(msg)).then(sendResponse);
  return true; // async
});

function handleMessage(msg) {
  switch (msg.type) {
    case 'GET_STATE':
      return getPublicState();

    case 'GET_CONFIG':
      return getAuthConfig();

    case 'START_RECORDING':
      return startRecording(msg.options);

    case 'PAUSE_RECORDING':
      pauseRecording();
      return getPublicState();

    case 'STOP_RECORDING':
      return stopRecording();

    case 'RETRY_UPLOAD':
      if (recordingState.failedTake) {
        recordingState.status = 'uploading';
        recordingState.progress = 0;
        recordingState.error = null;
        recordingState.failedTake = null;
        broadcastState();
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_RETRY', target: 'offscreen' }).catch(() => {});
      }
      return getPublicState();

    case 'DISCARD_RECORDING':
      if (recordingState.failedTake) {
        recordingState.status = 'idle';
        recordingState.error = null;
        recordingState.failedTake = null;
        broadcastState();
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_DISCARD', target: 'offscreen' }).catch(() => {});
      }
      return getPublicState();

    case 'OFFSCREEN_UPLOAD_PROGRESS':
      // Also the first sign of an upload after "Stop sharing" in the browser.
      recordingState.status = 'uploading';
      recordingState.progress = msg.progress;
      broadcastState();
      return;

    case 'OFFSCREEN_RECORDING_STARTED':
      recordingState.status = 'recording';
      recordingState.startTime = Date.now();
      broadcastState();
      return;

    case 'OFFSCREEN_UPLOAD_DONE':
      recordingState.progress = 100;
      recordingState.status = 'done';
      recordingState.shareUrl = msg.shareUrl;
      broadcastState();
      return;

    case 'OFFSCREEN_UPLOAD_ERROR':
      recordingState.status = 'error';
      recordingState.error = msg.error;
      recordingState.failedTake = msg.failedTake || null;
      broadcastState();
      return;
  }
}

function getPublicState() {
  return {
    status: recordingState.status,
    startTime: recordingState.startTime,
    pausedDuration: recordingState.pausedDuration,
    elapsed: recordingState.elapsed,
    progress: recordingState.progress,
    shareUrl: recordingState.shareUrl,
    error: recordingState.error,
    failedTake: recordingState.failedTake
  };
}

function broadcastState() {
  chrome.storage.session.set({ recordingState });
  const state = getPublicState();
  chrome.runtime.sendMessage({ type: 'STATE_UPDATE', state }).catch(() => {});

  // Update badge to indicate recording state
  if (state.status === 'recording' || state.status === 'paused') {
    chrome.action.setBadgeText({ text: state.status === 'paused' ? '⏸' : 'REC' });
    chrome.action.setBadgeBackgroundColor({ color: '#e53e3e' });
  } else if (state.failedTake) {
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#e53e3e' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

async function startRecording(options) {
  // Starting over would drop the recording the offscreen document still holds.
  if (['recording', 'paused', 'uploading'].includes(recordingState.status) || recordingState.failedTake) {
    return getPublicState();
  }

  try {
    recordingState = {
      status: 'starting',
      startTime: null,
      pausedDuration: 0,
      pauseStart: null,
      elapsed: 0,
      progress: 0,
      shareUrl: null,
      error: null,
      failedTake: null
    };

    // Create offscreen document for recording
    await ensureOffscreenDocument();

    // Send start message to offscreen document
    await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_START',
      target: 'offscreen',
      options
    });

    broadcastState();
    return getPublicState();
  } catch (err) {
    recordingState.status = 'error';
    recordingState.error = err.message;
    broadcastState();
    return getPublicState();
  }
}

function pauseRecording() {
  if (recordingState.status === 'recording') {
    recordingState.status = 'paused';
    recordingState.pauseStart = Date.now();
    recordingState.elapsed = Math.floor(
      (Date.now() - recordingState.startTime - recordingState.pausedDuration) / 1000
    );
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_PAUSE', target: 'offscreen' }).catch(() => {});
  } else if (recordingState.status === 'paused') {
    recordingState.pausedDuration += Date.now() - recordingState.pauseStart;
    recordingState.pauseStart = null;
    recordingState.status = 'recording';
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_RESUME', target: 'offscreen' }).catch(() => {});
  }
  broadcastState();
}

async function stopRecording() {
  if (recordingState.status === 'paused') {
    recordingState.pausedDuration += Date.now() - recordingState.pauseStart;
  }
  recordingState.elapsed = Math.floor(
    (Date.now() - recordingState.startTime - recordingState.pausedDuration) / 1000
  );
  recordingState.status = 'uploading';
  broadcastState();

  // Tell offscreen to stop — it will handle upload directly
  chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP', target: 'offscreen' }).catch(() => {});
  return getPublicState();
}

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;

  await chrome.offscreen.createDocument({
    url: chrome.runtime.getURL('offscreen/offscreen.html'),
    reasons: ['USER_MEDIA', 'DISPLAY_MEDIA'],
    justification: 'Recording screen and microphone for SendRec upload'
  });
}

// --- Auth token management ---

function isTokenExpired(token) {
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    // Consider expired if less than 60s remaining
    return payload.exp * 1000 < Date.now() + 60000;
  } catch {
    return true;
  }
}

async function refreshAccessToken(serverUrl) {
  const res = await fetch(`${serverUrl}/api/auth/refresh`, {
    method: 'POST',
    credentials: 'include'
  });
  if (!res.ok) {
    throw new Error('Session expired. Please sign in again in extension settings.');
  }
  const data = await res.json();
  const newToken = data.accessToken;
  await chrome.storage.local.set({ accessToken: newToken });
  return newToken;
}

async function getAuthConfig() {
  const syncConfig = await chrome.storage.sync.get(['serverUrl']);
  const localConfig = await chrome.storage.local.get(['accessToken', 'popupWorkspace']);

  const serverUrl = syncConfig.serverUrl || 'https://app.sendrec.eu';
  let token = localConfig.accessToken;

  if (!token) {
    return { serverUrl, accessToken: null, error: 'Not signed in. Open extension settings to sign in.' };
  }

  // Auto-refresh if expired
  if (isTokenExpired(token)) {
    try {
      token = await refreshAccessToken(serverUrl);
    } catch (e) {
      return { serverUrl, accessToken: null, error: e.message };
    }
  }

  return { serverUrl, accessToken: token, organizationId: localConfig.popupWorkspace || null };
}
