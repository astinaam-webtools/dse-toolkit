import { getAiSettings, getAppSettings, updateAiSettings } from './lib/appSettings.js';
import { flushPendingSync, getConnectionState, getSession } from './lib/documentGateway.js';
import { getServerAiModels, requestServerAiChat, resetCursorSession } from './lib/serverClient.js';
import { createModelPicker } from './lib/modelPicker.js';
import { normalizeOpenRouterModels } from './lib/modelNormalize.js';
import {
  appendThreadMessage,
  clearThreadMessages,
  createThread,
  deleteThread,
  ensureThread,
  flagThreadMessage,
  getLocalChatState,
  loadChatState,
  saveChatState,
  setActiveThread,
  setThreadMessageHidden,
  snapshotThreadForRequest,
  updateThreadMessage,
  uploadChatState
} from './lib/chatStore.js';
import {
  buildReportDocument,
  buildReportMailtoUrl,
  isAiConfigured
} from './lib/chatReport.js';
import {
  buildStockAnalysisPrompt,
  getStockBySymbol,
  loadMarketDataset,
  retrievePrefilledPrompt
} from './lib/chatPrompts.js';

const els = {
  back: document.getElementById('chat-back'),
  newThread: document.getElementById('chat-new-thread'),
  newThreadSidebar: document.getElementById('chat-new-thread-sidebar'),
  syncState: document.getElementById('chat-sync-state'),
  threadList: document.getElementById('chat-thread-list'),
  modelPickerMount: document.getElementById('chat-model-picker-mount'),
  modelDetailMount: document.getElementById('chat-model-detail-mount'),
  byokBanner: document.getElementById('chat-byok-banner'),
  clearThread: document.getElementById('chat-clear-thread'),
  deleteThread: document.getElementById('chat-delete-thread'),
  feed: document.getElementById('chat-feed'),
  composer: document.getElementById('chat-composer'),
  includeStockData: document.getElementById('chat-include-stock-data'),
  input: document.getElementById('chat-input'),
  send: document.getElementById('chat-send'),
  reportModal: document.getElementById('chat-report-modal'),
  reportClose: document.getElementById('chat-report-close'),
  reportForm: document.getElementById('chat-report-form'),
  reportNote: document.getElementById('chat-report-note'),
  reportCancel: document.getElementById('chat-report-cancel'),
  reportConfirmation: document.getElementById('chat-report-confirmation'),
  reportEmail: document.getElementById('chat-report-email'),
  reportCopy: document.getElementById('chat-report-copy'),
  reportDone: document.getElementById('chat-report-done'),
  reportCopyStatus: document.getElementById('chat-report-copy-status')
};

const route = new URL(window.location.href);
const qs = route.searchParams;

const state = {
  chat: getLocalChatState(),
  serverModels: [],
  loading: false,
  bootstrap: null,
  lastMeta: null,
  expandedMetaMessageIds: new Set(),
  includeStockData: false,
  picker: null,
  reportingMessageId: null,
  lastReportText: '',
  reportReturnFocus: null
};

const formatTime = (value) => {
  if (!value) return '';
  try {
    return new Date(value).toLocaleString();
  } catch {
    return String(value);
  }
};

const formatRelativeTime = (value) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);

  const diffMs = date.getTime() - Date.now();
  const diffSec = Math.round(diffMs / 1000);
  const absSec = Math.abs(diffSec);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

  if (absSec < 45) return 'just now';
  if (absSec < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
  if (absSec < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour');
  if (absSec < 2592000) return rtf.format(Math.round(diffSec / 86400), 'day');
  if (absSec < 31536000) return rtf.format(Math.round(diffSec / 2592000), 'month');
  return rtf.format(Math.round(diffSec / 31536000), 'year');
};

const escapeHtml = (value) =>
  String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

const renderMarkdown = (text) => {
  const escaped = escapeHtml(text);
  return escaped
    .replace(/^### (.*$)/gim, '<h4>$1</h4>')
    .replace(/^## (.*$)/gim, '<h3>$1</h3>')
    .replace(/^# (.*$)/gim, '<h2>$1</h2>')
    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.*?)\*/g, '<em>$1</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br>');
};

const getActiveThread = () =>
  state.chat.threads.find((thread) => thread.id === state.chat.activeThreadId) || null;

const parseBootstrapContext = async () => {
  const symbol = (qs.get('symbol') || '').trim().toUpperCase();
  const pk = (qs.get('pk') || qs.get('promptKey') || qs.get('key') || '').trim();
  const promptParam = (qs.get('prompt') || '').trim();
  const termParam = (qs.get('term') || '').trim();

  if (symbol) {
    const dataset = await loadMarketDataset();
    const stock = getStockBySymbol(dataset, symbol);
    if (!stock) return null;

    const source = qs.get('source') || 'market';
    const title = `${stock.symbol} Analysis`;
    const systemPrompt = buildStockAnalysisPrompt(stock);

    return {
      title,
      context: {
        symbol: stock.symbol,
        source,
        stockName: stock.name
      },
      systemPrompt,
      seedMessage: `Start a fresh analysis for ${stock.symbol} (${stock.name}).`
    };
  }

  if (pk) {
    const storedData = retrievePrefilledPrompt(pk);
    if (storedData?.prompt) {
      const title = storedData.term ? `Learn: ${storedData.term}` : 'Term Analysis';
      return {
        title,
        prefilledPrompt: storedData.prompt
      };
    }
  }

  if (promptParam) {
    const title = termParam ? `Learn: ${termParam}` : 'Term Analysis';
    return {
      title,
      prefilledPrompt: promptParam
    };
  }

  return null;
};

const renderSyncState = async () => {
  const appSettings = getAppSettings();
  if (!appSettings.serverUrl) {
    if (els.syncState) els.syncState.textContent = 'Client-only mode: chat saved locally.';
    return;
  }

  try {
    const conn = await getConnectionState();
    if (conn.code === 'connected' || conn.code === 'pending-sync') {
      if (els.syncState) els.syncState.textContent = 'Server connected: chat sync enabled.';
    } else if (conn.code === 'login-required') {
      if (els.syncState) els.syncState.textContent = 'Server set: login required for chat sync.';
    } else {
      if (els.syncState) els.syncState.textContent = 'Server unavailable: changes queued locally.';
    }
  } catch {
    if (els.syncState) els.syncState.textContent = 'Server unavailable: changes queued locally.';
  }
};

const autoResizeComposer = () => {
  const input = els.input;
  if (!input) return;
  input.style.height = 'auto';
  const next = Math.min(Math.max(input.scrollHeight, 42), 180);
  input.style.height = `${next}px`;
};

const canIncludeStockData = (thread = getActiveThread()) => Boolean(thread?.systemPrompt);

const shouldIncludeStockDataForSend = (thread = getActiveThread()) => {
  if (!canIncludeStockData(thread)) return false;
  if (!thread.messages.length) return true;
  return Boolean(state.includeStockData);
};

const syncIncludeStockDataControl = () => {
  if (!els.includeStockData) return;
  const thread = getActiveThread();
  const canInclude = canIncludeStockData(thread);
  const nextChecked = shouldIncludeStockDataForSend(thread);
  state.includeStockData = nextChecked;

  els.includeStockData.disabled = !canInclude;
  els.includeStockData.checked = nextChecked;
  els.includeStockData.title = canInclude
    ? 'Adds the stock analysis context to this request.'
    : 'Stock context is only available in stock analysis threads.';
};

const buildRequestMessages = (thread, includeStockData = true) => {
  const requestMessages = snapshotThreadForRequest(thread);
  if (!includeStockData && requestMessages[0]?.role === 'system' && thread?.systemPrompt) {
    requestMessages.shift();
  }
  return requestMessages;
};

const persist = async () => {
  state.chat = await saveChatState(state.chat);
  await renderSyncState();
};

const renderThreadList = () => {
  const activeId = state.chat.activeThreadId;
  const html = [...state.chat.threads]
    .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))
    .map((thread) => {
      const activeClass = thread.id === activeId ? 'active' : '';
      const relative = formatRelativeTime(thread.updatedAt);
      const absolute = formatTime(thread.updatedAt);
      return `
        <button class="thread-item ${activeClass}" data-thread-id="${thread.id}" type="button" title="${escapeHtml(absolute)}">
          <span class="thread-item__title">${escapeHtml(thread.title || 'New Chat')}</span>
          <span class="thread-item__meta">${escapeHtml(relative)}</span>
        </button>
      `;
    })
    .join('');

  els.threadList.innerHTML = html || '<div class="status-note">No chat thread yet.</div>';
};

const isCurrentAiConfigured = () => isAiConfigured(getAppSettings());

const syncByokUi = () => {
  const configured = isCurrentAiConfigured();
  const thread = getActiveThread();
  const hasMessages = Boolean(thread?.messages?.length);

  if (els.byokBanner) {
    els.byokBanner.hidden = configured || !hasMessages;
  }

  if (els.input) {
    els.input.placeholder = configured
      ? 'Ask about a stock, ratio, or market trend...'
      : 'Optional BYOK: add an OpenRouter API key or server in Settings...';
  }
};

const renderFeed = () => {
  const thread = getActiveThread();
  const configured = isCurrentAiConfigured();
  syncByokUi();

  if (!thread) {
    els.feed.innerHTML = '<div class="bubble bubble-system">Start a thread to begin AI chat.</div>';
    return;
  }

  if (!thread.messages.length) {
    if (!configured) {
      els.feed.innerHTML = `
        <div class="chat-welcome">
          <div class="byok-notice">
            <span class="byok-notice__badge">Optional Feature</span>
            <h3>DSE AI Analyst (BYOK)</h3>
            <p>AI Analyst is an optional Bring-Your-Own-Key (BYOK) feature. Enter your own OpenRouter API key or connect a self-hosted server in Settings to start chatting with AI models.</p>
            <p class="byok-notice__reassure">Glossary, Market Lens, Portfolios, and Chart Playbook work immediately with no API key or login required.</p>
            <div class="byok-notice__actions">
              <a class="btn btn--primary" href="./settings.html">Open Settings</a>
              <a class="btn" href="./market.html">Explore Market Lens</a>
            </div>
          </div>
        </div>
      `;
      return;
    }

    els.feed.innerHTML = `
      <div class="chat-welcome">
        <div class="chat-welcome__icon">✨</div>
        <h3>DSE AI Analyst</h3>
        <p>Ask anything about Dhaka Stock Exchange stocks, financial ratios, or market trends.</p>
        <div class="quick-prompts">
          <button class="quick-prompt-btn" type="button" data-prompt="What are the key financial ratios to evaluate a DSE value stock?">
            <span>📈 Key ratios for DSE value stocks</span>
            <span>→</span>
          </button>
          <button class="quick-prompt-btn" type="button" data-prompt="How do I read P/E ratio and EPS for DSE stocks?">
            <span>📊 How to read P/E and EPS</span>
            <span>→</span>
          </button>
          <button class="quick-prompt-btn" type="button" data-prompt="Which DSE sectors are considered defensive during market volatility?">
            <span>🛡️ Defensive sectors on DSE</span>
            <span>→</span>
          </button>
        </div>
      </div>
    `;
    return;
  }

  const html = thread.messages
    .map((message) => {
      const cls = message.role === 'assistant' ? 'bubble-assistant' : 'bubble-user';
      const isPendingAssistant = message.role === 'assistant' && Boolean(message.meta?.pending);
      const isFailedAssistant = message.role === 'assistant' && Boolean(message.meta?.failed);
      const isCompletedAssistant = message.role === 'assistant' && !isPendingAssistant && !isFailedAssistant;
      const isReported = isCompletedAssistant && Boolean(message.meta?.reported);
      const isHiddenReport = isReported && Boolean(message.meta?.hidden);

      if (isHiddenReport) {
        const reasonLabel = message.meta?.report?.reasonLabel || '';
        const reasonText = reasonLabel ? ` (${escapeHtml(reasonLabel)})` : '';
        return `
          <div class="bubble bubble-assistant bubble-hidden-report">
            <div class="reported-notice">
              <span class="reported-notice__text">Response hidden after report${reasonText}.</span>
              <div class="bubble-actions">
                <button class="bubble-unhide" type="button" data-unhide-message-id="${message.id}">Unhide</button>
                <button class="bubble-report" type="button" data-report-options-id="${message.id}">Email / Copy Report</button>
              </div>
            </div>
          </div>
        `;
      }

      let body;
      if (isPendingAssistant) {
        body = `<span class="thinking-dots"><span></span><span></span><span></span></span>${message.content ? renderMarkdown(message.content) : 'Thinking...'}`;
      } else if (message.role === 'assistant') {
        body = `${isReported ? '<div class="reported-tag">Reported</div>' : ''}${renderMarkdown(message.content)}`;
      } else {
        body = escapeHtml(message.content);
      }

      const detailsVisible = state.expandedMetaMessageIds.has(message.id);
      const actionButtons = [];

      if (isCompletedAssistant && message.meta) {
        actionButtons.push(
          `<button class="bubble-meta-toggle" type="button" data-toggle-meta-id="${message.id}">${detailsVisible ? 'Hide details' : 'Show details'}</button>`
        );
      }

      if (isCompletedAssistant) {
        actionButtons.push(
          `<button class="bubble-report" type="button" data-report-message-id="${message.id}">Report</button>`
        );
      }

      if (isReported) {
        actionButtons.push(
          `<button class="bubble-unhide" type="button" data-hide-message-id="${message.id}">Hide</button>`
        );
      }

      const actionsHtml = actionButtons.length
        ? `<div class="bubble-actions">${actionButtons.join('')}</div>`
        : '';

      const meta =
        message.meta && detailsVisible
          ? `<div class="bubble-meta">${message.meta.model ? `Model: ${escapeHtml(message.meta.model)}` : ''}${message.meta.respondedAt ? `${message.meta.model ? ' · ' : ''}${escapeHtml(formatTime(message.meta.respondedAt))}` : ''}${message.meta.latencyMs != null ? ` · ${Number(message.meta.latencyMs)}ms` : ''}</div>`
          : '';

      const retry =
        isFailedAssistant
          ? `<button class="bubble-retry" type="button" data-retry-message-id="${message.id}">Retry</button>`
          : '';

      return `<div class="bubble ${cls}${isPendingAssistant ? ' bubble-thinking' : ''}${isFailedAssistant ? ' bubble-failed' : ''}">${body}${actionsHtml}${meta}${retry}</div>`;
    })
    .join('');

  els.feed.innerHTML = html;
  els.feed.scrollTop = els.feed.scrollHeight;
};

const setupModelPicker = async () => {
  const appSettings = getAppSettings();
  const aiSettings = appSettings.ai;

  state.picker = createModelPicker({
    mount: els.modelPickerMount,
    detailMount: els.modelDetailMount,
    provider: aiSettings.mode === 'server' ? (aiSettings.serverAiProvider || 'openrouter') : 'openrouter',
    mode: aiSettings.mode === 'server' ? aiSettings.serverModelMode : 'manual',
    onChange: (selection) => {
      if (aiSettings.mode === 'server') {
        updateAiSettings({
          serverPreferredModel: selection.modelId,
          serverModelParams: selection.modelParams,
          serverModelMode: selection.mode
        });
      } else {
        updateAiSettings({
          localOpenRouterModel: selection.modelId
        });
      }
    }
  });

  if (!isAiConfigured(appSettings)) {
    state.picker.clearDetail();
    state.picker.setDisabled(true);
    state.picker.setPlaceholder('Optional (set in Settings)');
    return;
  }

  if (aiSettings.mode === 'server') {
    state.picker.setLoading(true);
    try {
      const provider = aiSettings.serverAiProvider || 'openrouter';
      const response = await getServerAiModels(provider);
      state.serverModels = response?.models || [];
      state.picker.hydrate(state.serverModels, {
        selectedId: aiSettings.serverPreferredModel,
        selectedParams: aiSettings.serverModelParams,
        mode: aiSettings.serverModelMode,
        provider
      });
    } catch (err) {
      state.picker.setError(`Failed to load server models: ${err.message}`);
    } finally {
      state.picker.setLoading(false);
    }
  } else {
    // Client-only mode OpenRouter live fetch
    const apiKey = aiSettings.localOpenRouterApiKey;
    state.picker.setLoading(true);
    try {
      const res = await fetch('https://openrouter.ai/api/v1/models', {
        headers: { Authorization: `Bearer ${apiKey}` }
      });
      const data = await res.json();
      const normalized = normalizeOpenRouterModels(data?.data || []);
      state.serverModels = normalized;
      state.picker.hydrate(normalized, {
        selectedId: aiSettings.localOpenRouterModel || 'openrouter/free',
        mode: 'manual',
        provider: 'openrouter'
      });
    } catch (err) {
      state.picker.setError(`Failed to load client models: ${err.message}`);
    } finally {
      state.picker.setLoading(false);
    }
  }
};

const setLoading = (value) => {
  state.loading = Boolean(value);
  els.send.disabled = state.loading;
  els.input.disabled = state.loading;
  if (els.includeStockData) {
    els.includeStockData.disabled = state.loading || !canIncludeStockData();
  }
  if (state.picker) {
    state.picker.setDisabled(state.loading || !isCurrentAiConfigured());
  }
};

const showReportConfirmation = (reportDoc) => {
  if (!els.reportForm || !els.reportConfirmation) return;
  els.reportForm.hidden = true;
  els.reportConfirmation.hidden = false;
  if (els.reportEmail) {
    els.reportEmail.href = buildReportMailtoUrl(reportDoc);
  }
  state.lastReportText = `${reportDoc.subject}\n\n${reportDoc.body}`;
  if (els.reportCopyStatus) {
    els.reportCopyStatus.textContent = '';
  }
};

const openReportModal = (messageId, { showExistingConfirmation = false, triggerEl = null } = {}) => {
  const thread = getActiveThread();
  const message = thread?.messages?.find((item) => item.id === messageId && item.role === 'assistant');
  if (!message || !els.reportModal) return;

  state.reportingMessageId = messageId;
  state.reportReturnFocus = triggerEl || document.activeElement;

  if (showExistingConfirmation && message.meta?.report) {
    const existing = message.meta.report;
    const reportDoc = buildReportDocument({
      reasonId: existing.reasonId,
      reasonLabel: existing.reasonLabel,
      note: existing.note,
      model: message.meta?.model || '',
      content: message.content,
      reportedAt: existing.reportedAt
    });
    showReportConfirmation(reportDoc);
  } else {
    if (els.reportForm) {
      els.reportForm.reset();
      els.reportForm.hidden = false;
      const savedReason = message.meta?.report?.reasonId;
      if (savedReason) {
        const radio = els.reportForm.querySelector(`input[name="report-reason"][value="${savedReason}"]`);
        if (radio) radio.checked = true;
      }
    }
    if (els.reportNote) {
      els.reportNote.value = message.meta?.report?.note || '';
    }
    if (els.reportConfirmation) {
      els.reportConfirmation.hidden = true;
    }
    if (els.reportCopyStatus) {
      els.reportCopyStatus.textContent = '';
    }
    state.lastReportText = '';
  }

  els.reportModal.hidden = false;
  els.reportModal.setAttribute('open', '');
  document.body.classList.add('sheet-open');
  const firstFocus = els.reportModal.querySelector('input:checked, button, a[href]');
  firstFocus?.focus();
};

const closeReportModal = () => {
  if (!els.reportModal || els.reportModal.hidden) return;
  els.reportModal.hidden = true;
  els.reportModal.removeAttribute('open');
  document.body.classList.remove('sheet-open');
  state.reportingMessageId = null;
  if (state.reportReturnFocus && typeof state.reportReturnFocus.focus === 'function' && document.contains(state.reportReturnFocus)) {
    state.reportReturnFocus.focus();
  }
  state.reportReturnFocus = null;
};

const copyTextToClipboard = async (text) => {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }

  const helper = document.createElement('textarea');
  helper.value = text;
  helper.setAttribute('readonly', '');
  helper.style.position = 'fixed';
  helper.style.opacity = '0';
  document.body.appendChild(helper);
  helper.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(helper);
  if (!ok) {
    throw new Error('Clipboard copy unavailable');
  }
};

const requestCompletion = async (messages, thread, pendingMsgId) => {
  const aiSettings = getAiSettings();
  const selection = state.picker ? state.picker.getSelection() : { modelId: '', modelParams: [], mode: 'manual' };

  if (aiSettings.mode === 'server') {
    const provider = aiSettings.serverAiProvider || 'openrouter';
    const reply = await requestServerAiChat({
      provider,
      messages,
      model: selection.modelId,
      modelParams: selection.modelParams,
      mode: selection.mode,
      cursor: provider === 'cursor-sdk' ? { sessionId: thread.id } : null,
      stream: true,
      onDelta: (chunkText) => {
        // Live streaming update to pending assistant bubble
        const activeThread = getActiveThread();
        if (activeThread && pendingMsgId) {
          const msg = activeThread.messages.find((m) => m.id === pendingMsgId);
          if (msg) {
            msg.content = (msg.content || '') + chunkText;
            renderFeed();
          }
        }
      }
    });

    return {
      text: reply?.message || '',
      meta: {
        model: reply?.model || selection.modelId,
        modelParams: reply?.modelParams || selection.modelParams,
        latencyMs: reply?.meta?.latencyMs,
        respondedAt: reply?.meta?.respondedAt || new Date().toISOString()
      }
    };
  }

  // Client-only mode path
  const apiKey = aiSettings.localOpenRouterApiKey;
  const model = selection.modelId || String(aiSettings.localOpenRouterModel || '').trim();
  if (!apiKey || !model) {
    throw new Error('Client-only AI requires both API key and model in Settings.');
  }

  const started = Date.now();
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ model, messages })
  });

  if (!response.ok) {
    throw new Error('OpenRouter request failed for client-only mode.');
  }

  const data = await response.json();
  return {
    text: data?.choices?.[0]?.message?.content || '',
    meta: {
      model,
      latencyMs: Date.now() - started,
      respondedAt: new Date().toISOString()
    }
  };
};

const sendMessage = async (rawText) => {
  const text = String(rawText || '').trim();
  if (!text || state.loading) return;

  if (!isCurrentAiConfigured()) {
    syncByokUi();
    renderFeed();
    const settingsLink = els.feed?.querySelector('.byok-notice a[href="./settings.html"]')
      || els.byokBanner?.querySelector('a[href="./settings.html"]');
    settingsLink?.focus();
    return;
  }

  let thread = getActiveThread();
  if (!thread) {
    const created = createThread(state.chat, { title: 'New Chat' });
    state.chat = created.state;
    thread = created.thread;
  }

  const threadId = thread.id;
  const includeStockContext = shouldIncludeStockDataForSend(thread);

  state.chat = appendThreadMessage(state.chat, threadId, { role: 'user', content: text });

  const pendingMsgId = `pending-${Date.now()}`;
  state.chat = appendThreadMessage(state.chat, threadId, {
    id: pendingMsgId,
    role: 'assistant',
    content: '',
    meta: {
      pending: true,
      requestForContent: text,
      includeStockData: includeStockContext
    }
  });

  els.input.value = '';
  autoResizeComposer();
  renderFeed();
  renderThreadList();
  setLoading(true);
  // Persist optimistically; never block the conversation turn on sync errors.
  persist().catch(() => {});

  try {
    const activeThread = getActiveThread();
    const requestMessages = buildRequestMessages(activeThread, includeStockContext);
    const completion = await requestCompletion(requestMessages, activeThread, pendingMsgId);

    state.chat = updateThreadMessage(state.chat, threadId, pendingMsgId, {
      content: completion.text,
      meta: {
        pending: false,
        failed: false,
        requestForContent: text,
        includeStockData: includeStockContext,
        ...completion.meta
      }
    });

    state.lastMeta = completion.meta;
    state.expandedMetaMessageIds.add(pendingMsgId);
  } catch (error) {
    state.chat = updateThreadMessage(state.chat, threadId, pendingMsgId, {
      content: `Failed to generate AI response: ${error.message}`,
      meta: {
        pending: false,
        failed: true,
        error: error.message,
        requestForContent: text,
        includeStockData: includeStockContext
      }
    });
  } finally {
    setLoading(false);
    syncIncludeStockDataControl();
    renderFeed();
    renderThreadList();
    await persist().catch(() => {});
  }
};

const init = async () => {
  state.chat = await loadChatState();
  state.bootstrap = await parseBootstrapContext();

  if (state.bootstrap) {
    const created = createThread(state.chat, {
      title: state.bootstrap.title,
      context: state.bootstrap.context || {},
      systemPrompt: state.bootstrap.systemPrompt
    });
    state.chat = created.state;
  } else {
    const ensured = ensureThread(state.chat);
    state.chat = ensured.state;
  }

  await setupModelPicker();
  syncIncludeStockDataControl();
  renderThreadList();
  renderFeed();
  await renderSyncState();
  persist().catch(() => {});

  // Glossary / stock entry: send immediately when AI is configured;
  // otherwise place the prompt in the composer alongside the optional BYOK guide.
  const initialPrompt = state.bootstrap?.seedMessage || state.bootstrap?.prefilledPrompt || '';
  if (initialPrompt) {
    if (isCurrentAiConfigured()) {
      await sendMessage(initialPrompt);
    } else if (els.input) {
      els.input.value = initialPrompt;
      autoResizeComposer();
    }
  }
};

// Event Listeners
els.back?.addEventListener('click', () => {
  window.location.href = './index.html';
});

const createNewThread = async () => {
  const created = createThread(state.chat, { title: 'New Chat' });
  state.chat = created.state;
  syncIncludeStockDataControl();
  renderThreadList();
  renderFeed();
  await persist();
};

els.newThread?.addEventListener('click', createNewThread);
els.newThreadSidebar?.addEventListener('click', createNewThread);

els.clearThread?.addEventListener('click', async () => {
  const thread = getActiveThread();
  if (!thread) return;
  const aiSettings = getAiSettings();
  if (aiSettings.mode === 'server' && aiSettings.serverAiProvider === 'cursor-sdk') {
    resetCursorSession(thread.id);
  }
  state.chat = clearThreadMessages(state.chat, thread.id);
  syncIncludeStockDataControl();
  renderFeed();
  renderThreadList();
  await persist();
});

els.deleteThread?.addEventListener('click', async () => {
  const thread = getActiveThread();
  if (!thread) return;
  const aiSettings = getAiSettings();
  if (aiSettings.mode === 'server' && aiSettings.serverAiProvider === 'cursor-sdk') {
    resetCursorSession(thread.id);
  }
  state.chat = deleteThread(state.chat, thread.id);
  if (!state.chat.threads.length) {
    const ensured = ensureThread(state.chat);
    state.chat = ensured.state;
  }
  syncIncludeStockDataControl();
  renderThreadList();
  renderFeed();
  await persist();
});

els.threadList?.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-thread-id]');
  if (!btn) return;
  const threadId = btn.getAttribute('data-thread-id');
  state.chat = setActiveThread(state.chat, threadId);
  syncIncludeStockDataControl();
  renderThreadList();
  renderFeed();
  await persist();
});

els.feed?.addEventListener('click', async (e) => {
  const reportBtn = e.target.closest('[data-report-message-id]');
  if (reportBtn) {
    const id = reportBtn.getAttribute('data-report-message-id');
    openReportModal(id, { showExistingConfirmation: false, triggerEl: reportBtn });
    return;
  }

  const reportOptionsBtn = e.target.closest('[data-report-options-id]');
  if (reportOptionsBtn) {
    const id = reportOptionsBtn.getAttribute('data-report-options-id');
    openReportModal(id, { showExistingConfirmation: true, triggerEl: reportOptionsBtn });
    return;
  }

  const unhideBtn = e.target.closest('[data-unhide-message-id]');
  if (unhideBtn) {
    const thread = getActiveThread();
    if (!thread) return;
    const id = unhideBtn.getAttribute('data-unhide-message-id');
    state.chat = setThreadMessageHidden(state.chat, thread.id, id, false);
    renderFeed();
    await persist().catch(() => {});
    return;
  }

  const hideBtn = e.target.closest('[data-hide-message-id]');
  if (hideBtn) {
    const thread = getActiveThread();
    if (!thread) return;
    const id = hideBtn.getAttribute('data-hide-message-id');
    state.chat = setThreadMessageHidden(state.chat, thread.id, id, true);
    renderFeed();
    await persist().catch(() => {});
    return;
  }

  const toggleBtn = e.target.closest('[data-toggle-meta-id]');
  if (toggleBtn) {
    const id = toggleBtn.getAttribute('data-toggle-meta-id');
    if (state.expandedMetaMessageIds.has(id)) {
      state.expandedMetaMessageIds.delete(id);
    } else {
      state.expandedMetaMessageIds.add(id);
    }
    renderFeed();
    return;
  }

  const promptBtn = e.target.closest('.quick-prompt-btn');
  if (promptBtn && els.input) {
    const promptText = promptBtn.getAttribute('data-prompt');
    if (promptText) {
      els.input.value = promptText;
      autoResizeComposer();
      els.input.focus();
    }
    return;
  }

  const retryBtn = e.target.closest('[data-retry-message-id]');
  if (retryBtn) {
    const thread = getActiveThread();
    if (!thread || state.loading) return;

    const failedMessage = thread.messages.find((m) => m.id === retryBtn.dataset.retryMessageId);
    const promptText = failedMessage?.meta?.requestForContent
      || thread.messages.filter((m) => m.role === 'user').at(-1)?.content
      || '';
    if (!failedMessage || !promptText) return;

    const includeStockContext = failedMessage.meta?.includeStockData ?? shouldIncludeStockDataForSend(thread);

    setLoading(true);
    try {
      state.chat = updateThreadMessage(state.chat, thread.id, failedMessage.id, {
        content: '',
        meta: {
          ...(failedMessage.meta || {}),
          pending: true,
          failed: false,
          requestForContent: promptText,
          includeStockData: includeStockContext
        }
      });
      renderFeed();
      persist().catch(() => {});

      const activeThread = getActiveThread();
      const requestMessages = buildRequestMessages(activeThread, includeStockContext);
      const completion = await requestCompletion(requestMessages, activeThread, failedMessage.id);

      state.chat = updateThreadMessage(state.chat, thread.id, failedMessage.id, {
        content: completion.text,
        meta: {
          pending: false,
          failed: false,
          requestForContent: promptText,
          includeStockData: includeStockContext,
          ...completion.meta
        }
      });
      state.expandedMetaMessageIds.add(failedMessage.id);
    } catch (err) {
      state.chat = updateThreadMessage(state.chat, thread.id, failedMessage.id, {
        content: `Failed to generate AI response: ${err.message}`,
        meta: {
          ...(failedMessage.meta || {}),
          pending: false,
          failed: true,
          error: err.message,
          requestForContent: promptText,
          includeStockData: includeStockContext
        }
      });
    } finally {
      setLoading(false);
      syncIncludeStockDataControl();
      renderFeed();
      renderThreadList();
      await persist().catch(() => {});
    }
  }
});

els.composer?.addEventListener('submit', (e) => {
  e.preventDefault();
  sendMessage(els.input.value);
});

els.input?.addEventListener('input', autoResizeComposer);
els.input?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage(els.input.value);
  }
});

els.includeStockData?.addEventListener('change', () => {
  state.includeStockData = Boolean(els.includeStockData.checked);
});

els.reportForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const thread = getActiveThread();
  const messageId = state.reportingMessageId;
  const message = thread?.messages?.find((item) => item.id === messageId && item.role === 'assistant');
  if (!thread || !message) {
    closeReportModal();
    return;
  }

  const checkedReason = els.reportForm.querySelector('input[name="report-reason"]:checked');
  const reasonId = checkedReason?.value || 'other';
  const note = els.reportNote?.value || '';
  const reportedAt = new Date().toISOString();

  const reportDoc = buildReportDocument({
    reasonId,
    note,
    model: message.meta?.model || '',
    content: message.content,
    reportedAt
  });

  state.chat = flagThreadMessage(state.chat, thread.id, message.id, {
    reasonId: reportDoc.reasonId,
    reasonLabel: reportDoc.reasonLabel,
    note: reportDoc.note,
    reportedAt: reportDoc.reportedAt
  });

  renderFeed();
  renderThreadList();
  showReportConfirmation(reportDoc);
  await persist().catch(() => {});
});

els.reportCopy?.addEventListener('click', async () => {
  if (!state.lastReportText) return;
  try {
    await copyTextToClipboard(state.lastReportText);
    if (els.reportCopyStatus) {
      els.reportCopyStatus.textContent = 'Sanitized report copied to clipboard.';
    }
  } catch {
    if (els.reportCopyStatus) {
      els.reportCopyStatus.textContent = 'Unable to copy automatically. You can use Email Report instead.';
    }
  }
});

els.reportClose?.addEventListener('click', closeReportModal);
els.reportCancel?.addEventListener('click', closeReportModal);
els.reportDone?.addEventListener('click', closeReportModal);
els.reportModal?.addEventListener('click', (e) => {
  if (e.target === els.reportModal) {
    closeReportModal();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && els.reportModal && !els.reportModal.hidden) {
    closeReportModal();
  }
});

init();
