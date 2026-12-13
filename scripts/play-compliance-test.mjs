import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.join(__dirname, '..');

class FakeStorage {
  constructor() {
    this.store = new Map();
  }
  getItem(key) {
    return this.store.has(key) ? this.store.get(key) : null;
  }
  setItem(key, value) {
    this.store.set(key, String(value));
  }
  removeItem(key) {
    this.store.delete(key);
  }
  clear() {
    this.store.clear();
  }
}

globalThis.localStorage = new FakeStorage();
globalThis.window = { location: { origin: 'http://localhost:8000' } };

const {
  REPORT_EMAIL,
  REPORT_REASONS,
  buildReportDocument,
  buildReportMailtoUrl,
  getReportReasonLabel,
  isAiConfigured,
  sanitizeReportText
} = await import('../src/lib/chatReport.js');

const {
  appendThreadMessage,
  createThread,
  flagThreadMessage,
  getLocalChatState,
  saveChatState,
  setThreadMessageHidden,
  snapshotThreadForRequest
} = await import('../src/lib/chatStore.js');

// 1. Report reason catalog & sanitization
assert.equal(REPORT_EMAIL, 'aamtechbd@gmail.com');
assert.ok(REPORT_REASONS.length >= 4, 'Expected at least 4 report reasons');
assert.equal(getReportReasonLabel('inaccurate_financial'), 'Inaccurate or misleading financial info');
assert.equal(getReportReasonLabel('unknown-id'), 'Other');

const dirtyText =
  'Buy XYZ now! Header Bearer supersecrettoken12345 key sk-or-v1-abc1234567890def ' +
  'other sk-abcdef1234567890 cursor_secret987654321 api_key=mysecretvalue ' +
  'jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
const sanitized = sanitizeReportText(dirtyText, 500);
assert.ok(!sanitized.includes('supersecrettoken12345'), 'Bearer token must be redacted');
assert.ok(!sanitized.includes('sk-or-v1-abc1234567890def'), 'OpenRouter API key must be redacted');
assert.ok(!sanitized.includes('sk-abcdef1234567890'), 'Generic sk- API key must be redacted');
assert.ok(!sanitized.includes('cursor_secret987654321'), 'Cursor key must be redacted');
assert.ok(!sanitized.includes('mysecretvalue'), 'api_key value must be redacted');
assert.ok(!sanitized.includes('dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'), 'JWT must be redacted');

const reportDoc = buildReportDocument({
  reasonId: 'inaccurate_financial',
  note: 'Claimed guaranteed 40% return using sk-or-v1-leak999999999',
  model: 'openrouter/free',
  content: dirtyText,
  reportedAt: '2026-12-13T08:00:00.000Z'
});
assert.ok(reportDoc.subject.includes('Inaccurate or misleading financial info'));
assert.ok(reportDoc.body.includes('Model: openrouter/free'));
assert.ok(!reportDoc.body.includes('sk-or-v1-leak999999999'), 'Note secrets must be redacted');
assert.ok(!reportDoc.body.includes('sk-or-v1-abc1234567890def'), 'Snippet secrets must be redacted');

const mailtoUrl = buildReportMailtoUrl(reportDoc);
assert.ok(mailtoUrl.startsWith('mailto:aamtechbd@gmail.com?subject='), 'Mailto link must target aamtechbd@gmail.com');
assert.ok(mailtoUrl.length <= 1800, 'Mailto URL should remain within safe length bounds');
assert.ok(!mailtoUrl.includes('sk-or-v1-'), 'Mailto URL must not contain API keys');

// 2. BYOK configuration helper
assert.equal(isAiConfigured({ serverUrl: '', ai: { mode: 'client', localOpenRouterApiKey: '' } }), false);
assert.equal(isAiConfigured({ serverUrl: '', ai: { mode: 'client', localOpenRouterApiKey: 'sk-or-test' } }), true);
assert.equal(isAiConfigured({ serverUrl: '', ai: { mode: 'server', localOpenRouterApiKey: '' } }), false);
assert.equal(isAiConfigured({ serverUrl: 'https://sync.example.com', ai: { mode: 'server' } }), true);

// 3. Local report/flag/hide/unhide persistence in chatStore
let chatState = getLocalChatState();
const created = createThread(chatState, { title: 'Compliance Check' });
chatState = created.state;
const threadId = created.thread.id;

chatState = appendThreadMessage(chatState, threadId, {
  id: 'u1',
  role: 'user',
  content: 'Tell me about DSE'
});
chatState = appendThreadMessage(chatState, threadId, {
  id: 'a1',
  role: 'assistant',
  content: 'Sample AI response content',
  meta: { model: 'openrouter/free', latencyMs: 120 }
});

chatState = flagThreadMessage(chatState, threadId, 'a1', {
  reasonId: 'inappropriate',
  reasonLabel: 'Inappropriate or offensive content',
  note: 'Test flag',
  reportedAt: '2026-12-13T08:05:00.000Z'
});
await saveChatState(chatState);

const reloaded = getLocalChatState();
const reloadedThread = reloaded.threads.find((t) => t.id === threadId);
const flaggedMsg = reloadedThread.messages.find((m) => m.id === 'a1');
assert.equal(flaggedMsg.meta.reported, true, 'Flagged message should persist reported=true');
assert.equal(flaggedMsg.meta.hidden, true, 'Flagged message should persist hidden=true');
assert.equal(flaggedMsg.meta.report.reasonId, 'inappropriate');
assert.equal(flaggedMsg.meta.model, 'openrouter/free', 'Existing metadata should be preserved');

const reqWhileHidden = snapshotThreadForRequest(reloadedThread);
assert.equal(reqWhileHidden.length, 1, 'Hidden reported assistant response should be excluded from future requests');
assert.equal(reqWhileHidden[0].role, 'user');

chatState = setThreadMessageHidden(reloaded, threadId, 'a1', false);
await saveChatState(chatState);
const unhiddenThread = getLocalChatState().threads.find((t) => t.id === threadId);
const unhiddenMsg = unhiddenThread.messages.find((m) => m.id === 'a1');
assert.equal(unhiddenMsg.meta.reported, true, 'Unhiding should keep reported flag');
assert.equal(unhiddenMsg.meta.hidden, false, 'Unhiding should persist hidden=false');

// 4. Privacy policy checks
const privacyHtml = fs.readFileSync(path.join(rootDir, 'privacy.html'), 'utf8');
assert.ok(privacyHtml.includes('The Prime Project'), 'Privacy policy must name The Prime Project');
assert.ok(privacyHtml.includes('December 13, 2026'), 'Privacy policy must have updated date');
assert.ok(privacyHtml.includes('mailto:aamtechbd@gmail.com'), 'Privacy policy must include mailto contact');
assert.ok(
  privacyHtml.includes('https://github.com/astinaam-webtools/dse-toolkit'),
  'Privacy policy must include clickable GitHub repository link'
);
assert.ok(
  privacyHtml.includes('Optional AI Chat and Self-Hosted Sync'),
  'Privacy policy must include Optional AI Chat and Self-Hosted Sync section'
);
assert.ok(privacyHtml.includes('OpenRouter'), 'Privacy policy must mention OpenRouter BYOK');
assert.ok(privacyHtml.includes('self-hosted sync server'), 'Privacy policy must mention self-hosted sync server');
assert.ok(privacyHtml.includes('Google Fonts'), 'Privacy policy must mention web fonts');
assert.ok(!privacyHtml.includes('—') && !privacyHtml.includes('–'), 'Privacy policy must not contain em or en dashes');

// 5. Chat HTML checks
const chatHtml = fs.readFileSync(path.join(rootDir, 'chat.html'), 'utf8');
assert.ok(
  chatHtml.includes('Informational and educational only, not financial advice. AI responses may be inaccurate.'),
  'Chat page must include always-visible AI & financial disclaimer'
);
assert.ok(chatHtml.includes('id="chat-report-modal"'), 'Chat page must include in-app report modal');
assert.ok(chatHtml.includes('id="chat-report-email"'), 'Chat report modal must include Email Report link');
assert.ok(chatHtml.includes('id="chat-report-copy"'), 'Chat report modal must include Copy Report button');
assert.ok(chatHtml.includes('id="chat-byok-banner"'), 'Chat page must include optional BYOK banner');

// 6. Android version bump checks
const gradleText = fs.readFileSync(path.join(rootDir, 'android/app/build.gradle'), 'utf8');
const versionCodeMatch = gradleText.match(/\bversionCode\s+(\d+)\b/);
const versionNameMatch = gradleText.match(/\bversionName\s+"([^"]+)"/);
assert.ok(versionCodeMatch && Number(versionCodeMatch[1]) >= 3, 'Android versionCode must be at least 3');
assert.ok(versionNameMatch && versionNameMatch[1].length > 0, 'Android versionName must be set');

console.log('Play compliance tests passed:', {
  reasons: REPORT_REASONS.length,
  redactedSecrets: true,
  localFlagPersistence: true,
  privacyPolicyChecked: true,
  androidVersion: `${versionCodeMatch[1]} (${versionNameMatch[1]})`
});
