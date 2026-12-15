// Run with: node --test tests/*.test.js
// Loads the extension scripts with a fake browser API and a fake SendRec server.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const tick = () => new Promise(resolve => setTimeout(resolve, 5));

function load(file, { stored = {}, offscreenOpen = false } = {}) {
  const sent = [];
  const requests = [];
  const session = { ...stored };
  let listener;
  const badge = { setBadgeText() {}, setBadgeBackgroundColor() {} };
  const api = {
    runtime: {
      onMessage: { addListener: fn => { listener = fn; } },
      sendMessage: async (msg) => {
        sent.push(structuredClone(msg));
        if (msg.type === 'GET_CONFIG') return { serverUrl: 'https://sendrec.test/', accessToken: 'token' };
      },
      getContexts: async () => (offscreenOpen ? [{}] : [])
    },
    storage: { session: { get: async () => session, set: async values => Object.assign(session, structuredClone(values)) } },
    action: badge,
    browserAction: badge
  };
  const context = vm.createContext({
    chrome: api, browser: api, console, setTimeout, clearTimeout, setInterval, clearInterval,
    AbortController, Blob, URL,
    fetch: async (url, { method, headers }) => {
      requests.push({ call: `${method} ${new URL(url).pathname}`, organizationId: headers['X-Organization-Id'] });
      return Response.json({ id: 'v1', uploadUrl: 'https://storage.test/put', shareToken: 'abc' });
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  return {
    context, sent, requests, session,
    get: name => vm.runInContext(name, context),
    send: msg => new Promise(resolve => {
      const result = listener(msg, {}, resolve);
      if (result !== true) resolve(result);
    })
  };
}

const take = () => ({
  screenBlob: new Blob(['screen']), webcamBlob: null, mimeType: 'video/webm', duration: 42, organizationId: 'org1'
});

for (const [name, file, retry, discard] of [
  ['Chrome', 'sendrec-chrome-extension/offscreen/offscreen.js',
    { type: 'OFFSCREEN_RETRY', target: 'offscreen' }, { type: 'OFFSCREEN_DISCARD', target: 'offscreen' }],
  ['Firefox', 'sendrec-firefox-extension/background/background.js',
    { type: 'RETRY_UPLOAD' }, { type: 'DISCARD_RECORDING' }]
]) {
  const failUpload = async () => {
    const ext = load(file);
    if (name === 'Firefox') ext.context.getAuthConfig = async () => ({ serverUrl: 'https://sendrec.test/', accessToken: 'token' });
    ext.context.putBlobWithStallDetection = async () => ({ ok: false, status: 500 });
    await ext.context.uploadTake(take());
    return ext;
  };

  test(`${name}: a failed upload keeps the recording and removes the video from the server`, async () => {
    const ext = await failUpload();
    assert.equal(ext.get('failedTake').duration, 42);
    assert.equal(ext.requests.at(-1).call, 'DELETE /api/videos/v1');
  });

  test(`${name}: trying again uploads the kept recording to the same workspace`, async () => {
    const ext = await failUpload();
    ext.context.putBlobWithStallDetection = async () => ({ ok: true });
    ext.requests.length = 0;
    ext.send(retry);
    await tick();
    assert.deepEqual(ext.requests, [
      { call: 'POST /api/videos', organizationId: 'org1' },
      { call: 'PATCH /api/videos/v1', organizationId: 'org1' }
    ]);
    assert.equal(ext.get('failedTake'), null);
  });

  test(`${name}: discarding frees the recording`, async () => {
    const ext = await failUpload();
    ext.send(discard);
    await tick();
    assert.equal(ext.get('failedTake'), null);
  });
}

const background = 'sendrec-chrome-extension/background/background.js';
const recording = { status: 'recording', startTime: 1, pausedDuration: 0, failedTake: null };

test('Chrome: a restarted background worker still knows about the running recording', async () => {
  const ext = load(background, { stored: { recordingState: recording }, offscreenOpen: true });
  assert.equal((await ext.send({ type: 'GET_STATE' })).status, 'recording');
});

test('Chrome: state from a recording that is gone is ignored', async () => {
  const ext = load(background, { stored: { recordingState: recording } });
  assert.equal((await ext.send({ type: 'GET_STATE' })).status, 'idle');
});

for (const state of [recording, { status: 'error', failedTake: { screenUrl: 'blob:x' } }]) {
  test(`Chrome: starting again does not replace a recording (${state.status})`, async () => {
    const ext = load(background, { stored: { recordingState: state }, offscreenOpen: true });
    assert.equal((await ext.send({ type: 'START_RECORDING', options: {} })).status, state.status);
    assert.deepEqual(ext.sent, []);
  });
}
