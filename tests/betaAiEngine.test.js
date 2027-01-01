const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const {
  BetaAiEngine,
  ALLOWED_MODELS,
  analyzeStyleProfile,
  buildPersonaPrompt,
  humanizeReplyText,
  extractMessageText,
  matchesBlacklist,
  isIgnoredSystemJid,
  maskPhone
} = require('../services/betaAiEngine');

describe('BetaAiEngine', () => {
  it('exposes valid public Gemini models and falls back safely', () => {
    assert.deepEqual(ALLOWED_MODELS, [
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash',
      'gemini-helium',
      'gemini-4-neon',
      'gemini-4-carbon'
    ]);

    const engine = new BetaAiEngine();
    assert.equal(engine._sanitizeConfig({ model: 'gemini-3.5-flash-lite' }).model, 'gemini-3.5-flash-lite');
    assert.equal(engine._sanitizeConfig({ model: 'gemini-3.5-flash' }).model, 'gemini-3.5-flash');
    assert.equal(engine._sanitizeConfig({ model: 'gemini-helium' }).model, 'gemini-helium');
    assert.equal(engine._sanitizeConfig({ model: 'unknown-model' }).model, 'gemini-3.5-flash-lite');
  });

  it('extracts text and ignores protocol/system messages', () => {
    assert.equal(extractMessageText({ message: { conversation: '  hello machan  ' } }), 'hello machan');
    assert.equal(
      extractMessageText({ message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'yo' } } } } }),
      'yo'
    );
    assert.equal(extractMessageText({ message: { imageMessage: { caption: 'pic' } } }), 'pic');
    assert.equal(extractMessageText({ message: { audioMessage: { ptt: true } } }), '[Voice note]');
    assert.equal(extractMessageText({ message: { protocolMessage: { type: 0 } } }), '');
  });

  it('filters system JIDs and matches blacklist entries', () => {
    assert.equal(isIgnoredSystemJid('status@broadcast'), true);
    assert.equal(isIgnoredSystemJid('12345@newsletter'), true);
    assert.equal(isIgnoredSystemJid('94771234567@s.whatsapp.net'), false);

    assert.equal(matchesBlacklist('94771234567@s.whatsapp.net', null, ['94771234567']), true);
    assert.equal(matchesBlacklist('94779999999@s.whatsapp.net', null, ['94771234567']), false);
    assert.match(maskPhone('94771234567'), /\+94 7X XXX 4567/);
  });

  it('analyzes owner style and builds persona prompt', () => {
    const profile = analyzeStyleProfile([
      { text: 'ela machan ok' },
      { text: 'hari bn mama ennam 😂' }
    ]);
    assert.equal(profile.sampleCount, 2);
    assert.ok(profile.slangUsed.includes('machan'));
    assert.ok(profile.topEmojis.includes('😂'));

    const { systemInstruction, userPrompt } = buildPersonaPrompt({
      contactName: 'Kasun',
      historyMessages: [{ fromMe: true, text: 'ela machan' }],
      unreadMessages: [{ fromMe: false, text: 'koheda inne?' }],
      styleProfile: profile,
      ownerExamples: [{ text: 'hari bn mama passe gannam' }],
      customRules: 'Keep it brief',
      isGroup: false
    });
    assert.match(systemInstruction, /Keep it brief/);
    assert.match(systemInstruction, /hari bn mama passe gannam/);
    assert.match(systemInstruction, /ANTI-AI RULES/);
    assert.match(userPrompt, /Kasun: koheda inne\?/);

    assert.equal(humanizeReplyText('ME: "**ela** — ok"'), 'ela, ok');
  });

  it('processes unread messages end-to-end with mocked socket and generator', async () => {
    const engine = new BetaAiEngine();
    // Prevent writing test state to disk
    engine._saveConfig = () => {};
    engine._saveHistory = () => {};
    engine._schedulePersist = () => {};

    const sentMessages = [];
    const presences = [];
    const readReceipts = [];

    const mockSock = {
      ev: new EventEmitter(),
      user: { id: '94770000000:1@s.whatsapp.net' },
      readMessages: async (keys) => { readReceipts.push(...keys); },
      sendPresenceUpdate: async (state, jid) => { presences.push({ state, jid }); },
      sendMessage: async (jid, content, opts) => {
        sentMessages.push({ jid, content, opts });
        return { key: { id: 'ai_sent_1', remoteJid: jid, fromMe: true } };
      }
    };

    const sessions = new Map([['sess1', mockSock]]);
    engine.setActiveSessionsMap(sessions);
    engine.attachSocket('sess1', mockSock);
    engine.config.replyDelaySec = 3; // minimum typing delay
    engine.config.sessionId = 'sess1';
    engine._computeTypingDelayMs = () => 10; // speed up unit test
    engine._customGenerator = async ({ model }) => ({
      text: 'ela machan mama passe gannam',
      latencyMs: 12,
      model
    });

    // Seed an unread incoming message
    mockSock.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [
        {
          key: { remoteJid: '94771112233@s.whatsapp.net', id: 'in_1', fromMe: false },
          pushName: 'Amal',
          message: { conversation: 'machan call ekak gannada?' },
          messageTimestamp: Math.floor(Date.now() / 1000)
        }
      ]
    });

    const scanRes = await engine.startScan({ source: 'test', force: true });
    assert.equal(scanRes.success, true);
    assert.equal(scanRes.totalChats, 1);

    // Wait for async queue worker to finish
    for (let i = 0; i < 50 && engine.running; i++) {
      await new Promise(r => setTimeout(r, 25));
    }

    assert.equal(engine.running, false);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].jid, '94771112233@s.whatsapp.net');
    assert.equal(sentMessages[0].content.text, 'ela machan mama passe gannam');
    assert.equal(sentMessages[0].opts, undefined);
    assert.equal(readReceipts.length, 1);
    assert.deepEqual(presences.map(p => p.state), ['composing', 'paused']);
    assert.equal(engine.getTelemetry().status, 'COMPLETED');
  });

  it('permanently learns manual owner messages while ignoring AI echoes', () => {
    const engine = new BetaAiEngine();
    engine._saveConfig = () => {};
    engine._saveHistory = () => {};
    engine._schedulePersist = () => {};

    // Manual owner message -> learned
    engine.recordMessage('sess_learn', {
      key: { remoteJid: '94771112233@s.whatsapp.net', id: 'manual_1', fromMe: true },
      message: { conversation: 'ado mama passe ennam bn' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    });

    // AI-sent reply -> NOT learned into ownerCorpus
    engine.recordMessage('sess_learn', {
      key: { remoteJid: '94771112233@s.whatsapp.net', id: 'ai_1', fromMe: true },
      message: { conversation: 'AI generated reply' },
      messageTimestamp: Math.floor(Date.now() / 1000)
    }, { isAiEcho: true });

    const store = engine._getSessionStore('sess_learn');
    assert.equal(store.ownerCorpus.length, 1);
    assert.equal(store.ownerCorpus[0].text, 'ado mama passe ennam bn');
  });
});
