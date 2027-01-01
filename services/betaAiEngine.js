/**
 * Beta AI Auto-Reply & Persona Cloning Engine
 *
 * Modular CommonJS service for Infinity MD (Baileys v7).
 * - Attaches a bounded per-session message & unread-chat store to Baileys sockets
 * - Integrates @google/genai (gemini-helium default, gemini-4-neon, gemini-4-carbon)
 * - Clones the account owner's communication style from historical fromMe messages
 * - Processes unread chats strictly sequentially (FIFO) with human-like anti-ban timing
 * - Streams real-time multi-stage progress via EventEmitter (consumed by SSE endpoint)
 */

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const CONFIG_PATH = path.join(__dirname, '..', 'config', 'beta-ai.json');
const HISTORY_PATH = path.join(__dirname, '..', 'database', 'beta-ai-history.json');

const ALLOWED_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-helium',
  'gemini-4-neon',
  'gemini-4-carbon'
];
const MAX_MESSAGES_PER_CHAT = 120;
const MAX_PERSIST_MESSAGES = 100;
const MAX_CHATS_PER_SESSION = 800;
const MAX_OWNER_CORPUS = 400;
const MAX_RECENT_LOGS = 20;
const STYLE_HISTORY_LIMIT = 40;
const STYLE_FALLBACK_LIMIT = 20;
const MIN_TYPING_MS = 3500;
const MAX_TYPING_MS = 8000;
const PER_CHAT_COOLDOWN_MS = 8000;

const DEFAULT_CONFIG = {
  enabled: false,
  realTimeEnabled: true,
  apiKey: '',
  model: 'gemini-3.5-flash-lite',
  customRules: '',
  replyDelaySec: 6, // slider 3s-10s (controls dynamic typing window)
  includeGroups: false,
  blacklist: '',
  maxRepliesPerBatch: 25,
  batchCooldownSec: 30,
  sessionId: ''
};

function normalizeModel(model) {
  if (typeof model !== 'string') return DEFAULT_CONFIG.model;
  const trimmed = model.trim();
  return ALLOWED_MODELS.includes(trimmed) ? trimmed : DEFAULT_CONFIG.model;
}

// Common English / Singlish / Sri Lankan slang markers for style extraction
const SLANG_MARKERS = [
  'bro', 'machan', 'mchn', 'machn', 'bn', 'bng', 'ela', 'elakiri', 'hari',
  'ok', 'okay', 'kk', 'k', 'gn', 'gm', 'tc', 'ty', 'thx', 'thanks', 'pls',
  'plz', 'lol', 'haha', 'hahaha', 'lmao', 'btw', 'idk', 'omg', 'tbh', 'fr',
  'ngl', 'ado', 'aiye', 'malli', 'nangi', 'akka', 'ow', 'na', 'ne', 'eka',
  'eka', 'mokada', 'kohomada', 'innawa', 'yanawa', 'anna', 'balanna',
  'wt', 'wat', 'u', 'ur', 'r', 'ya', 'yup', 'nope', 'nah', 'cool', 'nice',
  'sure', 'np', 'brb', 'ttyl', 'gg', 'wtf', 'sry', 'sorry'
];

const EMOJI_REGEX = /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu;

// Sub-stage fractional weights inside a single chat slot for smooth progress bar movement
const STAGE_FRACTION = {
  READING: 0.15,
  THINKING: 0.42,
  TYPING: 0.72,
  SENT: 1.0
};

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function normalizePhoneDigits(value) {
  return String(value || '').replace(/[^0-9]/g, '');
}

function unwrapMessageContent(rawMsg) {
  if (!rawMsg) return null;
  let m = rawMsg;
  for (let i = 0; i < 4; i++) {
    if (!m) break;
    if (m.ephemeralMessage?.message) { m = m.ephemeralMessage.message; continue; }
    if (m.viewOnceMessageV2?.message) { m = m.viewOnceMessageV2.message; continue; }
    if (m.viewOnceMessageV2Extension?.message) { m = m.viewOnceMessageV2Extension.message; continue; }
    if (m.viewOnceMessage?.message) { m = m.viewOnceMessage.message; continue; }
    if (m.documentWithCaptionMessage?.message) { m = m.documentWithCaptionMessage.message; continue; }
    break;
  }
  return m;
}

function extractMessageText(msg) {
  const content = unwrapMessageContent(msg?.message);
  if (!content) return '';

  // Skip system/protocol noise
  if (
    content.protocolMessage ||
    content.senderKeyDistributionMessage ||
    content.reactionMessage ||
    content.keepInChatMessage ||
    content.pollUpdateMessage
  ) {
    return '';
  }

  if (typeof content.conversation === 'string' && content.conversation.trim()) {
    return content.conversation.trim();
  }
  if (typeof content.extendedTextMessage?.text === 'string' && content.extendedTextMessage.text.trim()) {
    return content.extendedTextMessage.text.trim();
  }
  if (content.imageMessage) {
    return content.imageMessage.caption?.trim() || '[Photo]';
  }
  if (content.videoMessage) {
    return content.videoMessage.caption?.trim() || '[Video]';
  }
  if (content.documentMessage) {
    return content.documentMessage.caption?.trim() || `[Document: ${content.documentMessage.fileName || 'file'}]`;
  }
  if (content.audioMessage) {
    return content.audioMessage.ptt ? '[Voice note]' : '[Audio]';
  }
  if (content.stickerMessage) {
    return '[Sticker]';
  }
  if (content.locationMessage) {
    return content.locationMessage.name ? `[Location: ${content.locationMessage.name}]` : '[Location]';
  }
  if (content.contactMessage) {
    return `[Contact: ${content.contactMessage.displayName || 'contact'}]`;
  }
  if (content.buttonsResponseMessage?.selectedDisplayText) {
    return content.buttonsResponseMessage.selectedDisplayText.trim();
  }
  if (content.listResponseMessage?.title) {
    return content.listResponseMessage.title.trim();
  }
  return '';
}

function toTimestampMs(ts) {
  if (!ts) return Date.now();
  if (typeof ts === 'object' && typeof ts.toNumber === 'function') {
    const n = ts.toNumber();
    return n < 1e12 ? n * 1000 : n;
  }
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return Date.now();
  return n < 1e12 ? n * 1000 : n;
}

function maskPhone(digits) {
  const d = normalizePhoneDigits(digits);
  if (d.length >= 10) {
    const cc = d.slice(0, d.length - 9);
    const localFirst = d.slice(d.length - 9, d.length - 8);
    const tail = d.slice(-4);
    return `+${cc} ${localFirst}X XXX ${tail}`;
  }
  if (d.length >= 6) {
    return `+${d.slice(0, 2)} XX XXX ${d.slice(-2)}`;
  }
  return d ? `+${d}` : 'Unknown';
}

function formatContactLabel(jid, chatName) {
  if (chatName && typeof chatName === 'string' && chatName.trim()) {
    const clean = chatName.trim();
    // Avoid exposing raw phone numbers as full digits if chat name is just a number
    if (/^\+?\d[\d\s-]{6,}$/.test(clean)) {
      return maskPhone(clean);
    }
    return clean.slice(0, 40);
  }
  if (!jid) return 'Unknown';
  if (jid.endsWith('@g.us')) {
    return `Group (${jid.split('@')[0].slice(-6)})`;
  }
  return maskPhone(jid.split(':')[0].split('@')[0]);
}

function isIgnoredSystemJid(jid) {
  if (!jid || typeof jid !== 'string') return true;
  const lower = jid.toLowerCase();
  return (
    lower === 'status@broadcast' ||
    lower === 'status.broadcast' ||
    lower.includes('@broadcast') ||
    lower.includes('@newsletter')
  );
}

function parseBlacklist(blacklistStr) {
  if (!blacklistStr) return [];
  const raw = Array.isArray(blacklistStr) ? blacklistStr : String(blacklistStr).split(',');
  return raw
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
}

function matchesBlacklist(jid, senderJid, blacklistEntries) {
  if (!blacklistEntries.length) return false;
  const candidates = [jid, senderJid].filter(Boolean).map(v => String(v).toLowerCase());
  const candidateDigits = candidates.map(c => normalizePhoneDigits(c.split(':')[0].split('@')[0])).filter(Boolean);

  for (const entry of blacklistEntries) {
    if (candidates.some(c => c === entry)) return true;
    const entryDigits = normalizePhoneDigits(entry.split(':')[0].split('@')[0]);
    if (entryDigits && entryDigits.length >= 6) {
      if (candidateDigits.some(d => d === entryDigits || d.endsWith(entryDigits) || entryDigits.endsWith(d))) {
        return true;
      }
    }
  }
  return false;
}

function isSelfChat(jid, sock) {
  if (!jid || !sock?.user) return false;
  const targetUser = jid.split(':')[0].split('@')[0];
  const selfIds = [sock.user.id, sock.user.lid, sock._customConfig?.ownerNumber]
    .filter(Boolean)
    .map(v => String(v).split(':')[0].split('@')[0]);
  return Boolean(targetUser && selfIds.includes(targetUser));
}

function maskApiKey(key) {
  if (!key || typeof key !== 'string') return '';
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 4)}••••••••${trimmed.slice(-4)}`;
}

/**
 * Analyze owner's past sent messages (`fromMe: true`) to build a concise persona profile.
 */
function analyzeStyleProfile(ownerMessages = []) {
  const texts = ownerMessages
    .map(m => (m.text || '').trim())
    .filter(t => t && !/^\[(Photo|Video|Voice note|Audio|Sticker|Document:|Location|Contact:)/.test(t));

  if (texts.length === 0) {
    return {
      sampleCount: 0,
      avgWords: 5,
      avgChars: 24,
      lengthStyle: 'short and casual',
      capitalization: 'casual/lowercase',
      punctuation: 'minimal',
      emojiRate: 'occasionally',
      topEmojis: [],
      slangUsed: [],
      languageHint: 'Match the incoming message language (English, Singlish, or native script naturally).'
    };
  }

  let totalWords = 0;
  let totalChars = 0;
  let lowerStartCount = 0;
  let endingPeriodCount = 0;
  let questionCount = 0;
  let exclaimCount = 0;
  let emojiMsgCount = 0;
  let sinhalaChars = 0;
  let tamilChars = 0;
  let arabicChars = 0;
  let latinChars = 0;

  const emojiFreq = new Map();
  const slangFreq = new Map();
  const uniqueMarkers = new Set(SLANG_MARKERS);

  for (const text of texts) {
    const words = text.split(/\s+/).filter(Boolean);
    totalWords += words.length;
    totalChars += text.length;

    const firstAlpha = text.match(/[a-zA-Z]/);
    if (firstAlpha && firstAlpha[0] === firstAlpha[0].toLowerCase()) {
      lowerStartCount++;
    }
    if (text.endsWith('.')) endingPeriodCount++;
    if (text.includes('?')) questionCount++;
    if (text.includes('!')) exclaimCount++;

    const emojis = text.match(EMOJI_REGEX) || [];
    if (emojis.length > 0) emojiMsgCount++;
    for (const e of emojis) {
      emojiFreq.set(e, (emojiFreq.get(e) || 0) + 1);
    }

    const lowerWords = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    for (const w of lowerWords) {
      if (uniqueMarkers.has(w)) {
        slangFreq.set(w, (slangFreq.get(w) || 0) + 1);
      }
    }

    sinhalaChars += (text.match(/[\u0D80-\u0DFF]/g) || []).length;
    tamilChars += (text.match(/[\u0B80-\u0BFF]/g) || []).length;
    arabicChars += (text.match(/[\u0600-\u06FF]/g) || []).length;
    latinChars += (text.match(/[a-zA-Z]/g) || []).length;
  }

  const n = texts.length;
  const avgWords = Math.round((totalWords / n) * 10) / 10;
  const avgChars = Math.round(totalChars / n);

  let lengthStyle = 'very short (1-6 words, snappy WhatsApp texts)';
  if (avgWords > 16) lengthStyle = 'detailed (1-2 conversational sentences)';
  else if (avgWords > 7) lengthStyle = 'medium-short (1 casual sentence)';

  const lowerRatio = lowerStartCount / n;
  const capitalization = lowerRatio >= 0.65
    ? 'mostly lowercase / relaxed typing'
    : lowerRatio <= 0.25
      ? 'standard sentence capitalization'
      : 'mixed casual capitalization';

  const periodRatio = endingPeriodCount / n;
  const punctuation = periodRatio < 0.2
    ? 'rarely uses trailing full stops'
    : periodRatio > 0.6
      ? 'usually ends sentences with periods'
      : 'light casual punctuation';

  const emojiRatio = emojiMsgCount / n;
  const emojiRate = emojiRatio === 0
    ? 'rarely/never uses emojis'
    : emojiRatio < 0.25
      ? 'occasional emojis'
      : emojiRatio < 0.6
        ? 'frequent emojis'
        : 'heavy emoji user';

  const topEmojis = [...emojiFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([e]) => e);

  const slangUsed = [...slangFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([w]) => w);

  const singlishHits = ['machan', 'mchn', 'machn', 'bn', 'bng', 'ela', 'elakiri', 'hari', 'ado', 'aiye', 'malli', 'nangi', 'akka', 'ow', 'na', 'ne', 'eka', 'mokada', 'kohomada', 'innawa', 'yanawa', 'balanna']
    .filter(w => slangFreq.has(w));

  let languageHint = 'Mostly English (casual WhatsApp style).';
  if (sinhalaChars > latinChars * 0.25 && latinChars > 10) {
    languageHint = 'Mix of Sinhala script and English/Singlish.';
  } else if (sinhalaChars > latinChars * 0.25) {
    languageHint = 'Mostly Sinhala script.';
  } else if (tamilChars > latinChars * 0.25) {
    languageHint = 'Mostly Tamil / code-switched.';
  } else if (arabicChars > latinChars * 0.25) {
    languageHint = 'Mostly Urdu / Arabic script.';
  } else if (singlishHits.length > 0) {
    languageHint = `Code-switches between English and Singlish (uses terms like: ${singlishHits.join(', ')}).`;
  }

  return {
    sampleCount: n,
    avgWords,
    avgChars,
    lengthStyle,
    capitalization,
    punctuation,
    emojiRate,
    topEmojis,
    slangUsed,
    questionRate: Math.round((questionCount / n) * 100),
    exclaimRate: Math.round((exclaimCount / n) * 100),
    languageHint
  };
}

function buildPersonaPrompt({ contactName, historyMessages, unreadMessages, styleProfile, ownerExamples = [], customRules, isGroup }) {
  const historyLines = historyMessages.map(m => {
    const speaker = m.fromMe ? 'ME' : (isGroup && m.senderName ? m.senderName : (contactName || 'CONTACT'));
    return `${speaker}: ${m.text}`;
  });

  const unreadLines = unreadMessages.map(m => {
    const speaker = isGroup && m.senderName ? m.senderName : (contactName || 'CONTACT');
    return `${speaker}: ${m.text}`;
  });

  const styleLines = [
    `- Language & code-switching: ${styleProfile.languageHint}`,
    `- Typical reply length: ${styleProfile.lengthStyle} (~${styleProfile.avgWords} words / ${styleProfile.avgChars} chars avg)`,
    `- Capitalization: ${styleProfile.capitalization}`,
    `- Punctuation: ${styleProfile.punctuation}`,
    `- Emoji habit: ${styleProfile.emojiRate}${styleProfile.topEmojis.length ? ` (favorites: ${styleProfile.topEmojis.join(' ')})` : ''}`,
    styleProfile.slangUsed.length ? `- Frequent slang/abbreviations: ${styleProfile.slangUsed.join(', ')}` : null
  ].filter(Boolean);

  const exampleTexts = [...new Set(
    (ownerExamples || [])
      .map(m => (typeof m === 'string' ? m : m?.text || '').trim())
      .filter(t => t && !/^\[(Photo|Video|Voice note|Audio|Sticker|Document:|Location|Contact:)/.test(t))
  )].slice(0, 10);

  const systemInstruction = [
    'You are texting on WhatsApp AS ME (a real human). Nobody must ever suspect this is an AI or bot.',
    'Mimic my exact texting voice, slang, Singlish/English code-switching, typos/casual grammar, capitalization, and short message length.',
    'ANTI-AI RULES (CRITICAL):',
    '- NEVER use robotic or customer-service phrases ("How can I help", "Feel free to", "Certainly", "I understand", "Let me know if you need anything", "Hope you are doing well").',
    '- NEVER use markdown (**bold**, *italic*, bullet points, numbered lists) or em-dashes (—).',
    '- NEVER over-explain or write formal paragraphs. Text like a real person replying quickly on their phone.',
    '- Read all unread messages together as one context and send ONE natural reply (no quotes, no "ME:" prefix).',
    '',
    'MY STYLE FINGERPRINT:',
    ...styleLines,
    exampleTexts.length
      ? `\nREAL EXAMPLES OF HOW I TEXT (copy this exact vibe & length):\n${exampleTexts.map(t => `- "${t}"`).join('\n')}`
      : '',
    customRules && customRules.trim()
      ? `\nCUSTOM RULES FROM ME (follow strictly):\n${customRules.trim()}`
      : ''
  ].filter(Boolean).join('\n');

  const userPrompt = [
    historyLines.length
      ? `RECENT CHAT HISTORY (oldest → newest):\n${historyLines.join('\n')}`
      : 'RECENT CHAT HISTORY:\n(First time chatting or no prior history)',
    '',
    `UNREAD MESSAGES FROM ${contactName || 'CONTACT'} (${unreadLines.length} message${unreadLines.length === 1 ? '' : 's'} — reply naturally as ME):`,
    unreadLines.join('\n')
  ].join('\n');

  return { systemInstruction, userPrompt };
}

function humanizeReplyText(rawText) {
  let out = String(rawText || '').trim();
  out = out
    .replace(/^\s*(ME|OWNER|REPLY)\s*:\s*/i, '')
    .replace(/^["“]([\s\S]*)["”]$/, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s*—\s*/g, ', ')
    .replace(/^\s*[-*•]\s+/gm, '')
    .trim();
  return out || String(rawText || '').trim();
}

class BetaAiEngine extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(100);

    this.config = this._loadConfig();
    this.stores = new Map(); // sessionId -> { chats: Map<jid, ChatEntry>, contacts: Map<jid, ContactEntry> }
    this.attachedSockets = new WeakSet();
    this.recentAiMsgIds = new Set();
    this.lastReplyAtByChat = new Map(); // `${sessionId}:${jid}` -> ts
    this.activeSessionsRef = null; // Map injected by index.js

    // Runtime state
    this.queue = [];
    this.queuedJids = new Set();
    this.running = false;
    this.abortRequested = false;
    this.currentAbortSleep = null;
    this.activeTypingTarget = null; // { sock, jid }
    this.cooldownUntil = 0;
    this.persistTimer = null;

    // Telemetry state
    this.state = {
      status: 'IDLE',
      totalChats: 0,
      processedChats: 0,
      totalMessages: 0,
      percentage: 0,
      currentContact: '',
      currentStepText: 'Idle — waiting for Beta AI trigger.',
      recentLogs: [],
      lastError: null,
      lastRunAt: null
    };

    // Cached @google/genai module promise
    this._genaiModulePromise = null;
    // Optional test override for Gemini generation
    this._customGenerator = null;

    this._loadHistory();
  }

  setActiveSessionsMap(map) {
    this.activeSessionsRef = map;
  }

  // ── Config Management ──────────────────────────────────────────────────────

  _loadConfig() {
    try {
      if (fs.existsSync(CONFIG_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        return this._sanitizeConfig({ ...DEFAULT_CONFIG, ...parsed });
      }
    } catch (err) {
      console.warn('[BetaAI] Failed to load config/beta-ai.json:', err.message);
    }
    return { ...DEFAULT_CONFIG };
  }

  _sanitizeConfig(raw) {
    const model = normalizeModel(raw.model);
    const replyDelaySec = clamp(Number(raw.replyDelaySec) || DEFAULT_CONFIG.replyDelaySec, 3, 10);
    const maxRepliesPerBatch = clamp(Math.floor(Number(raw.maxRepliesPerBatch) || DEFAULT_CONFIG.maxRepliesPerBatch), 1, 100);
    const batchCooldownSec = clamp(Math.floor(Number(raw.batchCooldownSec) || DEFAULT_CONFIG.batchCooldownSec), 0, 600);
    return {
      enabled: Boolean(raw.enabled),
      realTimeEnabled: raw.realTimeEnabled !== undefined ? Boolean(raw.realTimeEnabled) : true,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
      model,
      customRules: typeof raw.customRules === 'string' ? raw.customRules.slice(0, 2000) : '',
      replyDelaySec,
      includeGroups: Boolean(raw.includeGroups),
      blacklist: typeof raw.blacklist === 'string' ? raw.blacklist : '',
      maxRepliesPerBatch,
      batchCooldownSec,
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
    };
  }

  _saveConfig() {
    try {
      ensureDir(CONFIG_PATH);
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(this.config, null, 2), 'utf8');
    } catch (err) {
      console.error('[BetaAI] Failed to save config/beta-ai.json:', err.message);
    }
  }

  getEffectiveApiKey(overrideKey) {
    if (overrideKey && typeof overrideKey === 'string' && overrideKey.trim()) {
      return overrideKey.trim();
    }
    return this.config.apiKey || process.env.GEMINI_API_KEY || '';
  }

  getPublicConfig() {
    const effectiveKey = this.getEffectiveApiKey();
    const envProvided = !this.config.apiKey && Boolean(process.env.GEMINI_API_KEY);
    return {
      enabled: this.config.enabled,
      realTimeEnabled: this.config.realTimeEnabled,
      hasApiKey: Boolean(effectiveKey),
      apiKeyMasked: maskApiKey(effectiveKey),
      apiKeySource: this.config.apiKey ? 'dashboard' : (envProvided ? 'env' : 'none'),
      model: this.config.model,
      allowedModels: ALLOWED_MODELS,
      customRules: this.config.customRules,
      replyDelaySec: this.config.replyDelaySec,
      includeGroups: this.config.includeGroups,
      blacklist: this.config.blacklist,
      maxRepliesPerBatch: this.config.maxRepliesPerBatch,
      batchCooldownSec: this.config.batchCooldownSec,
      sessionId: this.config.sessionId
    };
  }

  updateConfig(patch = {}) {
    const next = { ...this.config };
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    if (patch.realTimeEnabled !== undefined) next.realTimeEnabled = Boolean(patch.realTimeEnabled);
    if (patch.model !== undefined) next.model = normalizeModel(patch.model);
    if (patch.customRules !== undefined) next.customRules = String(patch.customRules).slice(0, 2000);
    if (patch.replyDelaySec !== undefined) next.replyDelaySec = clamp(Number(patch.replyDelaySec) || 6, 3, 10);
    if (patch.includeGroups !== undefined) next.includeGroups = Boolean(patch.includeGroups);
    if (patch.blacklist !== undefined) next.blacklist = String(patch.blacklist);
    if (patch.maxRepliesPerBatch !== undefined) next.maxRepliesPerBatch = clamp(Math.floor(Number(patch.maxRepliesPerBatch) || 25), 1, 100);
    if (patch.batchCooldownSec !== undefined) next.batchCooldownSec = clamp(Math.floor(Number(patch.batchCooldownSec) || 30), 0, 600);
    if (patch.sessionId !== undefined) next.sessionId = String(patch.sessionId || '').trim();

    // Only overwrite apiKey when explicitly sent (and not a masked placeholder)
    if (typeof patch.apiKey === 'string') {
      const candidate = patch.apiKey.trim();
      if (candidate === '' && patch.clearApiKey === true) {
        next.apiKey = '';
      } else if (candidate && !candidate.includes('••••')) {
        next.apiKey = candidate;
      }
    }

    const wasEnabled = this.config.enabled;
    this.config = this._sanitizeConfig(next);
    this._saveConfig();
    this._emitTelemetry();

    // If toggled ON, automatically trigger a full inbox scan; if toggled OFF, halt queue
    if (!wasEnabled && this.config.enabled && patch.autoScan !== false) {
      this.startScan({ source: 'toggle' }).catch(err => {
        this._setError(`Auto-scan failed: ${err.message}`);
      });
    } else if (wasEnabled && !this.config.enabled) {
      this.stop('Beta AI Mode disabled.');
    }

    return this.getPublicConfig();
  }

  // ── Persistent Message & Unread Store ──────────────────────────────────────

  _getSessionStore(sessionId) {
    const key = sessionId || 'default';
    if (!this.stores.has(key)) {
      this.stores.set(key, {
        chats: new Map(),
        contacts: new Map(),
        ownerCorpus: []
      });
    }
    return this.stores.get(key);
  }

  _learnOwnerMessage(sessionId, { text, timestamp, jid }) {
    const clean = String(text || '').trim();
    if (!clean || /^\[(Photo|Video|Voice note|Audio|Sticker|Document:|Location|Contact:)/.test(clean)) {
      return;
    }
    const store = this._getSessionStore(sessionId);
    const norm = clean.toLowerCase();
    // Deduplicate exact repeats while refreshing recency
    const existingIdx = store.ownerCorpus.findIndex(item => item.text.toLowerCase() === norm);
    if (existingIdx !== -1) {
      store.ownerCorpus.splice(existingIdx, 1);
    }
    store.ownerCorpus.push({
      text: clean.slice(0, 500),
      timestamp: timestamp || Date.now(),
      jid: jid || ''
    });
    if (store.ownerCorpus.length > MAX_OWNER_CORPUS) {
      store.ownerCorpus = store.ownerCorpus.slice(-MAX_OWNER_CORPUS);
    }
  }

  flushPersistence() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this._saveHistory();
  }

  _schedulePersist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this._saveHistory();
    }, 3000);
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref();
  }

  _saveHistory() {
    try {
      ensureDir(HISTORY_PATH);
      const serialized = {};
      for (const [sid, store] of this.stores.entries()) {
        const chats = {};
        for (const [jid, chat] of store.chats.entries()) {
          chats[jid] = {
            jid: chat.jid,
            name: chat.name || '',
            unreadCount: chat.unreadCount || 0,
            lastMsgTs: chat.lastMsgTs || 0,
            messages: (chat.messages || []).slice(-MAX_PERSIST_MESSAGES) // keep last 100 per chat on disk
          };
        }
        const contacts = {};
        for (const [jid, c] of store.contacts.entries()) {
          contacts[jid] = c;
        }
        serialized[sid] = {
          chats,
          contacts,
          ownerCorpus: (store.ownerCorpus || []).slice(-MAX_OWNER_CORPUS)
        };
      }
      fs.writeFileSync(HISTORY_PATH, JSON.stringify(serialized), 'utf8');
    } catch (err) {
      console.warn('[BetaAI] History persist warning:', err.message);
    }
  }

  _loadHistory() {
    try {
      if (!fs.existsSync(HISTORY_PATH)) return;
      const raw = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8'));
      for (const [sid, data] of Object.entries(raw || {})) {
        const store = this._getSessionStore(sid);
        if (Array.isArray(data.ownerCorpus)) {
          store.ownerCorpus = data.ownerCorpus
            .filter(item => item && typeof item.text === 'string' && item.text.trim())
            .slice(-MAX_OWNER_CORPUS);
        }
        if (data.contacts && typeof data.contacts === 'object') {
          for (const [jid, c] of Object.entries(data.contacts)) {
            store.contacts.set(jid, c);
          }
        }
        if (data.chats && typeof data.chats === 'object') {
          for (const [jid, chat] of Object.entries(data.chats)) {
            store.chats.set(jid, {
              jid,
              name: chat.name || '',
              unreadCount: Number(chat.unreadCount) || 0,
              lastMsgTs: Number(chat.lastMsgTs) || 0,
              messages: Array.isArray(chat.messages) ? chat.messages.slice(-MAX_MESSAGES_PER_CHAT) : []
            });
          }
        }
      }
    } catch (err) {
      console.warn('[BetaAI] History load warning:', err.message);
    }
  }

  _pruneChats(store) {
    if (store.chats.size <= MAX_CHATS_PER_SESSION) return;
    const sorted = [...store.chats.values()].sort((a, b) => (a.lastMsgTs || 0) - (b.lastMsgTs || 0));
    const toRemove = sorted.slice(0, store.chats.size - MAX_CHATS_PER_SESSION);
    for (const c of toRemove) {
      store.chats.delete(c.jid);
    }
  }

  _upsertContact(sessionId, contact) {
    if (!contact?.id || isIgnoredSystemJid(contact.id)) return;
    const store = this._getSessionStore(sessionId);
    const existing = store.contacts.get(contact.id) || {};
    const name = contact.notify || contact.name || contact.verifiedName || existing.name || '';
    if (name) {
      store.contacts.set(contact.id, { name, notify: contact.notify || existing.notify || '' });
      const chat = store.chats.get(contact.id);
      if (chat && !chat.name) chat.name = name;
    }
  }

  _upsertChat(sessionId, chat) {
    if (!chat?.id || isIgnoredSystemJid(chat.id)) return;
    const store = this._getSessionStore(sessionId);
    let entry = store.chats.get(chat.id);
    if (!entry) {
      entry = {
        jid: chat.id,
        name: chat.name || store.contacts.get(chat.id)?.name || '',
        unreadCount: 0,
        lastMsgTs: 0,
        messages: []
      };
      store.chats.set(chat.id, entry);
      this._pruneChats(store);
    }
    if (chat.name) entry.name = chat.name;
    if (chat.conversationTimestamp) {
      entry.lastMsgTs = Math.max(entry.lastMsgTs, toTimestampMs(chat.conversationTimestamp));
    }
    if (typeof chat.unreadCount === 'number' && Number.isFinite(chat.unreadCount)) {
      if (chat.unreadCount === 0) {
        entry.unreadCount = 0;
        for (const m of entry.messages) m.unread = false;
      } else if (chat.unreadCount > 0) {
        entry.unreadCount = chat.unreadCount;
      }
    }
  }

  recordMessage(sessionId, msg, { markUnread = false, isAiEcho = false } = {}) {
    if (!msg?.key?.remoteJid) return null;
    const jid = msg.key.remoteJid;
    if (isIgnoredSystemJid(jid)) return null;

    const text = extractMessageText(msg);
    if (!text) return null;

    const msgId = msg.key.id || `m_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const fromMe = Boolean(msg.key.fromMe);
    const timestamp = toTimestampMs(msg.messageTimestamp);
    const sender = msg.key.participant || jid;
    const pushName = msg.pushName || '';

    const store = this._getSessionStore(sessionId);
    if (pushName && !fromMe) {
      const contactJid = jid.endsWith('@g.us') ? sender : jid;
      this._upsertContact(sessionId, { id: contactJid, notify: pushName });
    }

    let chat = store.chats.get(jid);
    if (!chat) {
      chat = {
        jid,
        name: (!jid.endsWith('@g.us') && !fromMe ? pushName : '') || store.contacts.get(jid)?.name || '',
        unreadCount: 0,
        lastMsgTs: 0,
        messages: []
      };
      store.chats.set(jid, chat);
      this._pruneChats(store);
    } else if (!chat.name && !jid.endsWith('@g.us') && !fromMe && pushName) {
      chat.name = pushName;
    }

    // Dedup by message ID
    if (chat.messages.some(m => m.id === msgId)) {
      return chat;
    }

    const record = {
      id: msgId,
      fromMe,
      sender,
      senderName: fromMe ? 'ME' : (pushName || store.contacts.get(sender)?.name || ''),
      text: text.slice(0, 1200),
      timestamp,
      unread: !fromMe && markUnread,
      key: {
        remoteJid: jid,
        id: msgId,
        fromMe,
        ...(msg.key.participant ? { participant: msg.key.participant } : {})
      }
    };

    chat.messages.push(record);
    chat.messages.sort((a, b) => a.timestamp - b.timestamp);
    if (chat.messages.length > MAX_MESSAGES_PER_CHAT) {
      chat.messages = chat.messages.slice(-MAX_MESSAGES_PER_CHAT);
    }
    chat.lastMsgTs = Math.max(chat.lastMsgTs, timestamp);

    if (fromMe) {
      // Permanently learn from real manual owner messages (never from AI's own replies)
      if (!isAiEcho) {
        this._learnOwnerMessage(sessionId, { text, timestamp, jid });
      }
      // Owner answered manually (or AI sent reply) -> clear prior unread markers
      chat.unreadCount = 0;
      for (const m of chat.messages) {
        if (m.timestamp <= timestamp) m.unread = false;
      }
    } else if (markUnread) {
      chat.unreadCount = Math.max(chat.unreadCount + 1, chat.messages.filter(m => m.unread).length);
    }

    this._schedulePersist();
    return chat;
  }

  /**
   * Bind Baileys socket events to keep chat history, unread counts, and contacts synced.
   */
  attachSocket(sessionId, sock) {
    if (!sock?.ev || this.attachedSockets.has(sock)) return;
    this.attachedSockets.add(sock);

    // Ensure store exists
    this._getSessionStore(sessionId);

    sock.ev.on('contacts.upsert', (contacts) => {
      if (!Array.isArray(contacts)) return;
      for (const c of contacts) this._upsertContact(sessionId, c);
      this._schedulePersist();
    });

    sock.ev.on('contacts.update', (contacts) => {
      if (!Array.isArray(contacts)) return;
      for (const c of contacts) this._upsertContact(sessionId, c);
      this._schedulePersist();
    });

    sock.ev.on('chats.upsert', (chats) => {
      if (!Array.isArray(chats)) return;
      for (const c of chats) this._upsertChat(sessionId, c);
      this._schedulePersist();
    });

    sock.ev.on('chats.update', (updates) => {
      if (!Array.isArray(updates)) return;
      for (const c of updates) this._upsertChat(sessionId, c);
      this._schedulePersist();
    });

    sock.ev.on('messaging-history.set', ({ chats, contacts, messages }) => {
      if (Array.isArray(contacts)) {
        for (const c of contacts) this._upsertContact(sessionId, c);
      }
      if (Array.isArray(chats)) {
        for (const c of chats) this._upsertChat(sessionId, c);
      }
      if (Array.isArray(messages)) {
        for (const m of messages) {
          this.recordMessage(sessionId, m, { markUnread: false });
        }
        // Reconcile unread flags against chat.unreadCount
        const store = this._getSessionStore(sessionId);
        for (const chat of store.chats.values()) {
          if (chat.unreadCount > 0) {
            let remaining = chat.unreadCount;
            for (let i = chat.messages.length - 1; i >= 0 && remaining > 0; i--) {
              const m = chat.messages[i];
              if (m.fromMe) break;
              m.unread = true;
              remaining--;
            }
          }
        }
      }
      this._schedulePersist();
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (!Array.isArray(messages)) return;
      for (const msg of messages) {
        if (!msg?.key?.remoteJid) continue;
        const msgId = msg.key.id;
        // Avoid double-reacting to our own AI echoes
        const isAiEcho = Boolean(msgId && this.recentAiMsgIds.has(msgId));
        const shouldMarkUnread = type === 'notify' && !msg.key.fromMe && !isAiEcho;
        this.recordMessage(sessionId, msg, { markUnread: shouldMarkUnread, isAiEcho });

        // Live real-time auto-reply when Beta Mode stays ON
        if (
          shouldMarkUnread &&
          this.config.enabled &&
          this.config.realTimeEnabled &&
          !this.abortRequested
        ) {
          this._handleRealtimeIncoming(sessionId, sock, msg);
        }
      }
    });
  }

  _handleRealtimeIncoming(sessionId, sock, msg) {
    const jid = msg.key.remoteJid;
    const targetSession = this._resolveTargetSession();
    if (!targetSession || targetSession.sessionId !== sessionId) return;

    const blacklist = parseBlacklist(this.config.blacklist);
    if (!this._isChatEligible(jid, msg.key.participant || jid, sock, blacklist)) return;

    const lastReply = this.lastReplyAtByChat.get(`${sessionId}:${jid}`) || 0;
    if (Date.now() - lastReply < PER_CHAT_COOLDOWN_MS) return;

    // Enqueue sequentially instead of firing in parallel
    this._enqueueChat(sessionId, sock, jid, { trigger: 'realtime' });
    if (!this.running) {
      this._processQueue({ isRealtime: true }).catch(err => {
        this._setError(err.message);
      });
    }
  }

  // ── Filtering & Target Session Resolution ──────────────────────────────────

  _resolveTargetSession() {
    if (!this.activeSessionsRef || this.activeSessionsRef.size === 0) return null;
    if (this.config.sessionId && this.activeSessionsRef.has(this.config.sessionId)) {
      return {
        sessionId: this.config.sessionId,
        sock: this.activeSessionsRef.get(this.config.sessionId)
      };
    }
    const first = this.activeSessionsRef.entries().next().value;
    if (!first) return null;
    return { sessionId: first[0], sock: first[1] };
  }

  _isChatEligible(jid, senderJid, sock, blacklistEntries) {
    if (isIgnoredSystemJid(jid)) return false;
    if (isSelfChat(jid, sock)) return false;
    if (jid.endsWith('@g.us') && !this.config.includeGroups) return false;
    if (matchesBlacklist(jid, senderJid, blacklistEntries)) return false;
    return true;
  }

  getUnreadChats(sessionId, sock) {
    const store = this._getSessionStore(sessionId);
    const blacklist = parseBlacklist(this.config.blacklist);
    const eligible = [];

    for (const chat of store.chats.values()) {
      const lastSender = chat.messages.length
        ? chat.messages[chat.messages.length - 1].sender
        : chat.jid;
      if (!this._isChatEligible(chat.jid, lastSender, sock, blacklist)) continue;

      let unreadMsgs = chat.messages.filter(m => m.unread && !m.fromMe);
      if (unreadMsgs.length === 0 && chat.unreadCount > 0) {
        // Reconstruct unread tail up to unreadCount, stopping at last fromMe
        const tail = [];
        for (let i = chat.messages.length - 1; i >= 0 && tail.length < chat.unreadCount; i--) {
          if (chat.messages[i].fromMe) break;
          tail.unshift(chat.messages[i]);
        }
        unreadMsgs = tail;
      }

      if (unreadMsgs.length > 0) {
        eligible.push({
          jid: chat.jid,
          name: chat.name || store.contacts.get(chat.jid)?.name || '',
          unreadMsgs,
          lastMsgTs: chat.lastMsgTs || unreadMsgs[unreadMsgs.length - 1].timestamp
        });
      }
    }

    // Oldest unread chat first for fair FIFO processing
    eligible.sort((a, b) => a.lastMsgTs - b.lastMsgTs);
    return eligible;
  }

  // ── Gemini SDK Integration (@google/genai) ─────────────────────────────────

  async _getGenAIClient(apiKeyOverride) {
    const apiKey = this.getEffectiveApiKey(apiKeyOverride);
    if (!apiKey) {
      throw new Error('Gemini API key not configured. Add it in Beta AI settings.');
    }
    if (!this._genaiModulePromise) {
      this._genaiModulePromise = import('@google/genai');
    }
    const mod = await this._genaiModulePromise;
    const GoogleGenAI = mod.GoogleGenAI || mod.default?.GoogleGenAI || mod.default;
    if (typeof GoogleGenAI !== 'function') {
      throw new Error('@google/genai SDK loaded without GoogleGenAI constructor.');
    }
    return new GoogleGenAI({ apiKey });
  }

  async _generateWithGemini({ model, systemInstruction, userPrompt, apiKeyOverride }) {
    if (typeof this._customGenerator === 'function') {
      return this._customGenerator({ model, systemInstruction, userPrompt });
    }

    const ai = await this._getGenAIClient(apiKeyOverride);
    const chosenModel = model ? normalizeModel(model) : this.config.model;
    const started = Date.now();

    const response = await ai.models.generateContent({
      model: chosenModel,
      contents: userPrompt,
      config: {
        systemInstruction,
        temperature: 0.72,
        maxOutputTokens: 280
      }
    });

    const text = (
      (typeof response?.text === 'string' ? response.text : '') ||
      response?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') ||
      ''
    ).trim();

    if (!text) {
      throw new Error(`Model ${chosenModel} returned an empty response.`);
    }

    const cleaned = humanizeReplyText(text);

    return {
      text: cleaned || text,
      latencyMs: Date.now() - started,
      model: chosenModel
    };
  }

  async testApiKey(apiKeyOverride, modelOverride) {
    const model = modelOverride ? normalizeModel(modelOverride) : this.config.model;
    const started = Date.now();
    try {
      const result = await this._generateWithGemini({
        model,
        systemInstruction: 'Respond with exactly: OK',
        userPrompt: 'Ping',
        apiKeyOverride
      });
      return {
        success: true,
        model: result.model || model,
        latencyMs: result.latencyMs || (Date.now() - started),
        sample: String(result.text || 'OK').slice(0, 40)
      };
    } catch (err) {
      return {
        success: false,
        model,
        latencyMs: Date.now() - started,
        message: err?.message || 'Failed to verify Gemini API key.'
      };
    }
  }

  // ── Queue & Sequential Anti-Ban Execution ──────────────────────────────────

  _enqueueChat(sessionId, sock, jid, meta = {}) {
    const key = `${sessionId}:${jid}`;
    if (this.queuedJids.has(key)) return false;
    this.queuedJids.add(key);
    this.queue.push({ sessionId, sock, jid, ...meta });
    return true;
  }

  _abortableSleep(ms) {
    if (ms <= 0 || this.abortRequested) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.currentAbortSleep = null;
        resolve();
      }, ms);
      this.currentAbortSleep = () => {
        clearTimeout(timer);
        this.currentAbortSleep = null;
        resolve();
      };
    });
  }

  _computeTypingDelayMs(replyText) {
    // Scale dynamically with reply length between 3.5s and 8s (bounded by dashboard slider 3s-10s)
    const sliderMs = clamp(Number(this.config.replyDelaySec) || 6, 3, 10) * 1000;
    const maxAllowed = Math.max(MIN_TYPING_MS, Math.min(sliderMs, 10000));
    const minAllowed = Math.min(MIN_TYPING_MS, maxAllowed);
    const charMs = String(replyText || '').length * 42; // ~24 chars/sec natural typing pace
    const jitter = Math.floor(Math.random() * 650);
    return clamp(minAllowed + Math.min(charMs, 4200) + jitter, MIN_TYPING_MS, Math.max(MIN_TYPING_MS, Math.min(MAX_TYPING_MS, maxAllowed)));
  }

  _pushLog(entry) {
    const logItem = {
      id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      ...entry
    };
    this.state.recentLogs = [logItem, ...this.state.recentLogs].slice(0, MAX_RECENT_LOGS);
  }

  _setProgress(stage, { contact = '', stepText = '', chatIndex = 0, totalChats = 0 } = {}) {
    const safeTotal = Math.max(totalChats, 1);
    const fraction = STAGE_FRACTION[stage] ?? 0;
    const percentage = stage === 'COMPLETED'
      ? 100
      : stage === 'IDLE'
        ? this.state.percentage
        : stage === 'SCANNING'
          ? 2
          : clamp(Math.round(((chatIndex + fraction) / safeTotal) * 100), 1, 99);

    this.state.status = stage;
    this.state.totalChats = totalChats;
    this.state.currentContact = contact;
    this.state.currentStepText = stepText;
    this.state.percentage = percentage;
    this._emitTelemetry();
  }

  _setError(message) {
    this.state.status = 'ERROR';
    this.state.lastError = message;
    this.state.currentStepText = `Error: ${message}`;
    this._emitTelemetry();
  }

  async startScan({ source = 'manual', force = false } = {}) {
    if (this.running) {
      return { success: false, message: 'A scan or auto-reply batch is already running.' };
    }

    const now = Date.now();
    if (!force && this.cooldownUntil > now) {
      const waitSec = Math.ceil((this.cooldownUntil - now) / 1000);
      return { success: false, message: `Batch cooldown active. Please wait ${waitSec}s before scanning again.` };
    }

    const target = this._resolveTargetSession();
    if (!target) {
      const msg = 'No online WhatsApp session found. Connect a bot first.';
      this._setError(msg);
      return { success: false, message: msg };
    }

    if (!this.getEffectiveApiKey() && typeof this._customGenerator !== 'function') {
      const msg = 'Gemini API key is missing. Configure it in Beta AI Settings first.';
      this._setError(msg);
      return { success: false, message: msg };
    }

    this.abortRequested = false;
    this.state.lastError = null;
    this.state.lastRunAt = new Date().toISOString();
    this.state.processedChats = 0;
    this.state.totalMessages = 0;
    this.state.percentage = 0;
    this._setProgress('SCANNING', {
      contact: '',
      stepText: `Scanning inbox (${source}) for unread chats...`,
      chatIndex: 0,
      totalChats: 0
    });

    const unreadChats = this.getUnreadChats(target.sessionId, target.sock);
    if (unreadChats.length === 0) {
      this.state.status = 'COMPLETED';
      this.state.totalChats = 0;
      this.state.processedChats = 0;
      this.state.totalMessages = 0;
      this.state.percentage = 100;
      this.state.currentContact = '';
      this.state.currentStepText = 'Scan complete — no unread eligible chats found.';
      this._emitTelemetry();
      return { success: true, totalChats: 0, totalMessages: 0, message: 'No unread eligible chats found.' };
    }

    const maxBatch = this.config.maxRepliesPerBatch;
    const batch = unreadChats.slice(0, maxBatch);
    const skippedOverflow = unreadChats.slice(maxBatch);

    for (const skipped of skippedOverflow) {
      const contactLabel = formatContactLabel(skipped.jid, skipped.name);
      this._pushLog({
        contact: contactLabel,
        jid: skipped.jid,
        incomingSnippet: skipped.unreadMsgs.map(m => m.text).join(' | ').slice(0, 120),
        incomingCount: skipped.unreadMsgs.length,
        reply: '',
        status: 'Skipped',
        model: this.config.model,
        error: `Exceeded max batch limit (${maxBatch})`
      });
    }

    let totalMsgs = 0;
    for (const chat of batch) {
      totalMsgs += chat.unreadMsgs.length;
      this._enqueueChat(target.sessionId, target.sock, chat.jid, { trigger: source });
    }

    this.state.totalChats = batch.length;
    this.state.totalMessages = totalMsgs;
    this._emitTelemetry();

    // Launch sequential worker asynchronously so HTTP request returns right away
    this._processQueue({ isRealtime: false }).catch(err => {
      this._setError(err.message);
    });

    return {
      success: true,
      totalChats: batch.length,
      totalMessages: totalMsgs,
      skippedOverflow: skippedOverflow.length,
      message: `Queued ${batch.length} unread chat(s) (${totalMsgs} messages).`
    };
  }

  async _processQueue({ isRealtime = false } = {}) {
    if (this.running) return;
    this.running = true;

    const batchTotal = this.queue.length;
    this.state.totalChats = batchTotal;
    if (isRealtime) {
      this.state.processedChats = 0;
      this.state.totalMessages = 0;
    }

    let processed = 0;
    try {
      while (this.queue.length > 0) {
        if (this.abortRequested) break;

        const item = this.queue.shift();
        const qKey = `${item.sessionId}:${item.jid}`;
        this.queuedJids.delete(qKey);

        const totalChats = Math.max(batchTotal, processed + this.queue.length + 1);
        this.state.totalChats = totalChats;

        await this._processSingleChat(item, processed, totalChats, isRealtime);
        processed++;
        this.state.processedChats = processed;
        this._emitTelemetry();
      }

      if (this.abortRequested) {
        this.state.status = 'IDLE';
        this.state.currentContact = '';
        this.state.currentStepText = 'Stopped by emergency abort.';
        this.abortRequested = false;
      } else {
        this.state.status = 'COMPLETED';
        this.state.percentage = 100;
        this.state.currentContact = '';
        this.state.currentStepText = `Completed ${processed} / ${this.state.totalChats} chat(s).`;
        if (!isRealtime && this.config.batchCooldownSec > 0) {
          this.cooldownUntil = Date.now() + (this.config.batchCooldownSec * 1000);
        }
      }
    } finally {
      this.running = false;
      this.activeTypingTarget = null;
      this._emitTelemetry();
    }
  }

  async _processSingleChat({ sessionId, sock, jid }, chatIndex, totalChats, isRealtime) {
    const store = this._getSessionStore(sessionId);
    const chat = store.chats.get(jid);
    if (!chat) return;

    const contactLabel = formatContactLabel(jid, chat.name || store.contacts.get(jid)?.name);
    const isGroup = jid.endsWith('@g.us');

    // Stage 1: READING
    let unreadMsgs = chat.messages.filter(m => m.unread && !m.fromMe);
    if (unreadMsgs.length === 0 && chat.unreadCount > 0) {
      const tail = [];
      for (let i = chat.messages.length - 1; i >= 0 && tail.length < chat.unreadCount; i--) {
        if (chat.messages[i].fromMe) break;
        tail.unshift(chat.messages[i]);
      }
      unreadMsgs = tail;
    }

    if (unreadMsgs.length === 0) {
      this._pushLog({
        contact: contactLabel,
        jid,
        incomingSnippet: '(already read)',
        incomingCount: 0,
        reply: '',
        status: 'Skipped',
        model: this.config.model
      });
      return;
    }

    if (isRealtime) {
      this.state.totalMessages += unreadMsgs.length;
    }

    const incomingSnippet = unreadMsgs.map(m => m.text).join(' | ').slice(0, 140);
    this._setProgress('READING', {
      contact: contactLabel,
      stepText: `Reading ${unreadMsgs.length} unread message${unreadMsgs.length === 1 ? '' : 's'} from ${contactLabel}...`,
      chatIndex,
      totalChats
    });

    // Fetch last 25-40 messages from this thread (both incoming and fromMe)
    const unreadIds = new Set(unreadMsgs.map(m => m.id));
    const historyWindow = chat.messages.slice(-STYLE_HISTORY_LIMIT);
    const priorHistory = historyWindow.filter(m => !unreadIds.has(m.id));
    let ownerSamples = historyWindow.filter(m => m.fromMe);

    // Fallback: pull from permanent learned ownerCorpus (lives forever) + other DMs
    if (ownerSamples.length < STYLE_FALLBACK_LIMIT) {
      const corpusSamples = (store.ownerCorpus || []).slice(-STYLE_FALLBACK_LIMIT).reverse();
      if (corpusSamples.length > 0) {
        ownerSamples = [...ownerSamples, ...corpusSamples].slice(0, STYLE_FALLBACK_LIMIT);
      } else {
        const globalSamples = [];
        for (const otherChat of store.chats.values()) {
          if (otherChat.jid === jid || otherChat.jid.endsWith('@g.us')) continue;
          for (const m of otherChat.messages) {
            if (m.fromMe) globalSamples.push(m);
          }
        }
        globalSamples.sort((a, b) => b.timestamp - a.timestamp);
        ownerSamples = [...ownerSamples, ...globalSamples.slice(0, STYLE_FALLBACK_LIMIT - ownerSamples.length)];
      }
    }

    await this._abortableSleep(350);
    if (this.abortRequested) return;

    // Stage 2: THINKING
    this._setProgress('THINKING', {
      contact: contactLabel,
      stepText: `Generating reply in your style (${this.config.model})...`,
      chatIndex,
      totalChats
    });

    const styleProfile = analyzeStyleProfile(ownerSamples);
    const { systemInstruction, userPrompt } = buildPersonaPrompt({
      contactName: contactLabel,
      historyMessages: priorHistory.slice(-30),
      unreadMessages: unreadMsgs,
      styleProfile,
      ownerExamples: ownerSamples,
      customRules: this.config.customRules,
      isGroup
    });

    let generated;
    try {
      generated = await this._generateWithGemini({
        model: this.config.model,
        systemInstruction,
        userPrompt
      });
    } catch (err) {
      const errMsg = err?.message || 'Gemini generation failed';
      this._pushLog({
        contact: contactLabel,
        jid,
        incomingSnippet,
        incomingCount: unreadMsgs.length,
        reply: '',
        status: 'Error',
        model: this.config.model,
        error: errMsg
      });
      this.state.lastError = errMsg;
      return;
    }

    if (this.abortRequested) return;

    const replyText = generated.text;
    const typingDelayMs = this._computeTypingDelayMs(replyText);

    // Stage 3: TYPING (mark read -> brief human reading pause -> composing -> brief pause -> send)
    this._setProgress('TYPING', {
      contact: contactLabel,
      stepText: `Typing reply (${(typingDelayMs / 1000).toFixed(1)}s) to ${contactLabel}...`,
      chatIndex,
      totalChats
    });

    try {
      const readKeys = unreadMsgs.map(m => m.key).filter(Boolean);
      if (readKeys.length && typeof sock.readMessages === 'function') {
        await sock.readMessages(readKeys).catch(() => {});
      }
    } catch (_) {}

    // Human pause between reading a message and starting to type
    const preTypePauseMs = typingDelayMs >= 1000 ? 750 + Math.floor(Math.random() * 750) : 0;
    if (preTypePauseMs > 0) {
      await this._abortableSleep(preTypePauseMs);
      if (this.abortRequested) return;
    }

    try {
      if (typeof sock.sendPresenceUpdate === 'function') {
        await sock.sendPresenceUpdate('composing', jid).catch(() => {});
      }
      this.activeTypingTarget = { sock, jid };
    } catch (_) {}

    await this._abortableSleep(typingDelayMs);

    // Clear composing indicator regardless of abort
    try {
      if (typeof sock.sendPresenceUpdate === 'function') {
        await sock.sendPresenceUpdate('paused', jid).catch(() => {});
      }
    } catch (_) {}
    this.activeTypingTarget = null;

    if (this.abortRequested) return;

    // Stage 4: SENT
    try {
      const lastUnread = unreadMsgs[unreadMsgs.length - 1];
      const shouldQuote = Boolean(lastUnread?.key && (isGroup || unreadMsgs.length > 1));
      const sendOpts = shouldQuote
        ? { quoted: { key: lastUnread.key, message: { conversation: lastUnread.text } } }
        : undefined;
      const sentResult = await sock.sendMessage(jid, { text: replyText }, sendOpts);
      const sentId = sentResult?.key?.id;
      if (sentId) {
        this.recentAiMsgIds.add(sentId);
        const t = setTimeout(() => this.recentAiMsgIds.delete(sentId), 60000);
        if (typeof t.unref === 'function') t.unref();
      }

      // Record outgoing message into local store & clear unread flags (mark isAiEcho so AI doesn't learn from itself)
      this.recordMessage(sessionId, {
        key: { remoteJid: jid, id: sentId || `ai_${Date.now()}`, fromMe: true },
        message: { conversation: replyText },
        messageTimestamp: Math.floor(Date.now() / 1000)
      }, { markUnread: false, isAiEcho: true });

      this.lastReplyAtByChat.set(`${sessionId}:${jid}`, Date.now());

      this._pushLog({
        contact: contactLabel,
        jid,
        incomingSnippet,
        incomingCount: unreadMsgs.length,
        reply: replyText,
        status: 'Sent',
        model: generated.model || this.config.model,
        latencyMs: generated.latencyMs || 0
      });

      this._setProgress('SENT', {
        contact: contactLabel,
        stepText: `Sent reply to ${contactLabel}!`,
        chatIndex,
        totalChats
      });
    } catch (err) {
      this._pushLog({
        contact: contactLabel,
        jid,
        incomingSnippet,
        incomingCount: unreadMsgs.length,
        reply: replyText,
        status: 'Error',
        model: generated.model || this.config.model,
        error: err?.message || 'Failed to send WhatsApp message'
      });
      this.state.lastError = err?.message || 'Send failed';
    }
  }

  stop(reason = 'Emergency stop triggered.') {
    this.abortRequested = true;
    this.queue = [];
    this.queuedJids.clear();

    if (typeof this.currentAbortSleep === 'function') {
      this.currentAbortSleep();
    }

    if (this.activeTypingTarget?.sock && typeof this.activeTypingTarget.sock.sendPresenceUpdate === 'function') {
      this.activeTypingTarget.sock.sendPresenceUpdate('paused', this.activeTypingTarget.jid).catch(() => {});
    }
    this.activeTypingTarget = null;

    if (!this.running) {
      this.abortRequested = false;
      this.state.status = 'IDLE';
      this.state.currentContact = '';
      this.state.currentStepText = reason;
    } else {
      this.state.currentStepText = `Stopping... (${reason})`;
    }
    this._emitTelemetry();
    return { success: true, message: reason };
  }

  // ── Telemetry Snapshot & SSE Emission ──────────────────────────────────────

  getTelemetry() {
    const target = this._resolveTargetSession();
    let trackedChats = 0;
    let unreadChatCount = 0;
    let learnedExamplesCount = 0;
    if (target) {
      const store = this._getSessionStore(target.sessionId);
      trackedChats = store.chats.size;
      unreadChatCount = this.getUnreadChats(target.sessionId, target.sock).length;
      learnedExamplesCount = Array.isArray(store.ownerCorpus) ? store.ownerCorpus.length : 0;
    }

    const cooldownRemaining = this.cooldownUntil > Date.now()
      ? Math.ceil((this.cooldownUntil - Date.now()) / 1000)
      : 0;

    return {
      status: this.state.status,
      totalChats: this.state.totalChats,
      processedChats: this.state.processedChats,
      totalMessages: this.state.totalMessages,
      percentage: this.state.percentage,
      currentContact: this.state.currentContact,
      currentStepText: this.state.currentStepText,
      recentLogs: this.state.recentLogs,
      lastError: this.state.lastError,
      lastRunAt: this.state.lastRunAt,
      running: this.running,
      enabled: this.config.enabled,
      model: this.config.model,
      trackedChats,
      unreadChatCount,
      learnedExamplesCount,
      queueLength: this.queue.length,
      batchCooldownRemainingSec: cooldownRemaining,
      activeSessionsCount: this.activeSessionsRef ? this.activeSessionsRef.size : 0,
      targetSessionId: target ? target.sessionId : null
    };
  }

  _emitTelemetry() {
    this.emit('telemetry', this.getTelemetry());
  }

  clearLogs() {
    this.state.recentLogs = [];
    this._emitTelemetry();
    return { success: true };
  }
}

const instance = new BetaAiEngine();

module.exports = instance;
module.exports.BetaAiEngine = BetaAiEngine;
module.exports.ALLOWED_MODELS = ALLOWED_MODELS;
module.exports.analyzeStyleProfile = analyzeStyleProfile;
module.exports.buildPersonaPrompt = buildPersonaPrompt;
module.exports.humanizeReplyText = humanizeReplyText;
module.exports.extractMessageText = extractMessageText;
module.exports.matchesBlacklist = matchesBlacklist;
module.exports.isIgnoredSystemJid = isIgnoredSystemJid;
module.exports.maskPhone = maskPhone;
