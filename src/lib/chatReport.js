export const REPORT_EMAIL = 'aamtechbd@gmail.com';

export const REPORT_REASONS = Object.freeze([
  { id: 'inappropriate', label: 'Inappropriate or offensive content' },
  { id: 'inaccurate_financial', label: 'Inaccurate or misleading financial info' },
  { id: 'harmful_unsafe', label: 'Harmful or unsafe content' },
  { id: 'other', label: 'Other' }
]);

const SECRET_PATTERNS = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]'],
  [/\bsk-or-v\d+-[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED_KEY]'],
  [/\bsk-or-[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED_KEY]'],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/gi, '[REDACTED_KEY]'],
  [/\bcursor_[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED_KEY]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_TOKEN]'],
  [
    /\b(api[_-]?key|openrouter[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|secret|password|authorization)\s*([:=])\s*([^\s,;'"`]+)/gi,
    '$1$2[REDACTED]'
  ]
];

export const getReportReasonLabel = (reasonId) => {
  const match = REPORT_REASONS.find((item) => item.id === reasonId);
  return match ? match.label : 'Other';
};

export const sanitizeReportText = (value, maxLength = 400) => {
  let text = String(value || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }

  if (maxLength > 0 && text.length > maxLength) {
    return `${text.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
  }

  return text;
};

export const buildReportDocument = ({
  reasonId = 'other',
  reasonLabel = '',
  note = '',
  model = '',
  content = '',
  reportedAt = new Date().toISOString()
} = {}) => {
  const resolvedLabel = reasonLabel ? sanitizeReportText(reasonLabel, 80) : getReportReasonLabel(reasonId);
  const safeModel = sanitizeReportText(model, 120) || 'Unknown';
  const safeNote = sanitizeReportText(note, 300);
  const safeSnippet = sanitizeReportText(content, 400) || '(Empty response)';
  const safeTime = sanitizeReportText(reportedAt, 64) || new Date().toISOString();

  const subject = `DSE Toolkit AI Response Report: ${resolvedLabel}`;
  const lines = [
    'App: DSE Toolkit (The Prime Project)',
    `Reason: ${resolvedLabel}`,
    `Model: ${safeModel}`,
    `Reported At: ${safeTime}`
  ];

  if (safeNote) {
    lines.push(`User Note: ${safeNote}`);
  }

  lines.push(
    '',
    'Sanitized Response Snippet:',
    safeSnippet,
    '',
    'Note: API keys, auth tokens, and local settings are excluded from this report.'
  );

  return {
    reasonId: REPORT_REASONS.some((item) => item.id === reasonId) ? reasonId : 'other',
    reasonLabel: resolvedLabel,
    model: safeModel,
    note: safeNote,
    snippet: safeSnippet,
    reportedAt: safeTime,
    subject,
    body: lines.join('\n')
  };
};

export const buildReportMailtoUrl = (reportInput, maxUrlLength = 1800) => {
  const doc = reportInput?.body && reportInput?.subject
    ? reportInput
    : buildReportDocument(reportInput);

  const encode = (subject, body) =>
    `mailto:${REPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

  let url = encode(doc.subject, doc.body);
  if (url.length <= maxUrlLength) {
    return url;
  }

  const trimmedDoc = buildReportDocument({
    reasonId: doc.reasonId,
    reasonLabel: doc.reasonLabel,
    note: sanitizeReportText(doc.note, 120),
    model: doc.model,
    content: sanitizeReportText(doc.snippet, 160),
    reportedAt: doc.reportedAt
  });

  url = encode(trimmedDoc.subject, trimmedDoc.body);
  return url;
};

export const isAiConfigured = (appSettings) => {
  const ai = appSettings?.ai || {};
  if (ai.mode === 'server') {
    return Boolean(String(appSettings?.serverUrl || '').trim());
  }
  return Boolean(String(ai.localOpenRouterApiKey || '').trim());
};
