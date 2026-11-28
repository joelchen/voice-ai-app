'use strict';

require('dotenv').config();

const path = require('path');
const express = require('express');
const http = require('http');
const WebSocket = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws' });

const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = __dirname;
const CLIENT_DIST = path.join(ROOT_DIR, 'client', 'dist');
const OPENAI_LIVE_URL = 'wss://api.openai.com/v1/live/sessions';
const OPENAI_SCORECARD_URL = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_TURN_LIMIT = parseTurnLimit(process.env.DEFAULT_DEBATE_TURN_LIMIT, 4);
const OPENAI_LIVE_MODEL = process.env.OPENAI_LIVE_MODEL || 'gpt-live-1.1';
const OPENAI_RESPONSES_MODEL = process.env.OPENAI_RESPONSES_MODEL || 'gpt-5.6-luna';
const OPENAI_SCORECARD_MODEL = process.env.OPENAI_SCORECARD_MODEL || 'gpt-4o-mini';
const LIVE_TRANSCRIPT_DEBOUNCE_MS = Number(process.env.LIVE_TRANSCRIPT_DEBOUNCE_MS || 1100);

// Inworld Inference uses an OpenAI-compatible Chat Completions endpoint.
// INWORLD_API_KEY must be the complete credential copied from Inworld Portal.
const INWORLD_DEFAULT_ENDPOINT = 'https://api.inworld.ai/v1/chat/completions';
const INWORLD_DEFAULT_MODEL = process.env.INWORLD_MODEL || 'inworld/models/gemma-4-26b-a4b-it';

// Inworld Text-to-Speech (streaming, newline-delimited JSON). It shares the same
// INWORLD_API_KEY as text generation, so the key needs TTS access in Inworld Portal.
const INWORLD_TTS_DEFAULT_ENDPOINT = 'https://api.inworld.ai/tts/v1/voice:stream';
const INWORLD_TTS_DEFAULT_MODEL = 'inworld-tts-2-flash'; // lowest-latency TTS model
const INWORLD_TTS_MAX_CHARS = 2000; // conservative per-request input limit

const VOICES = {
  BULL: (process.env.INWORLD_BULL_VOICE_ID || 'Alex').trim(),
  BEAR: (process.env.INWORLD_BEAR_VOICE_ID || 'Ashley').trim(),
};

const TICKER_STOP_WORDS = new Set([
  'BUY', 'SELL', 'HOLD', 'LONG', 'SHORT', 'AHEAD', 'AFTER', 'BEFORE',
  'EARNINGS', 'STOCK', 'STOCKS', 'SHARES', 'PRICE', 'VALUE', 'GROWTH',
  'RISK', 'REWARD', 'THE', 'AND', 'FOR', 'WITH', 'FROM', 'THAT', 'THIS',
  'WHAT', 'WHEN', 'WHY', 'HOW', 'WILL', 'WOULD', 'SHOULD', 'COULD', 'ARE',
  'CEO', 'CFO', 'ETF', 'IPO', 'USA', 'USD', 'PE', 'FCF', 'YOY', 'QOQ',
  'OR', 'AT', 'IT', 'ON', 'IN', 'BY', 'OF', 'BE', 'IS', 'AS', 'AN', 'TO',
]);

app.use(express.json({ limit: '1mb' }));
app.use(express.static(CLIENT_DIST));

app.get('/api/config', (_req, res) => {
  res.json({ defaultTurnLimit: DEFAULT_TURN_LIMIT });
});

function parseTurnLimit(value, fallback = DEFAULT_TURN_LIMIT) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 30) return fallback;
  return parsed;
}

function clampTurnLimit(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 30) {
    return DEFAULT_TURN_LIMIT;
  }
  return parsed;
}

function sendJson(socket, payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch (error) {
    console.warn('WebSocket send failed:', error.message);
    return false;
  }
}

function safeParseJson(raw) {
  try {
    return JSON.parse(raw.toString());
  } catch {
    return null;
  }
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const raw = value && typeof value === 'object' && 'raw' in value
    ? value.raw
    : value;
  if (raw === null || raw === undefined || raw === '') return null;
  const number = Number(raw);
  return Number.isFinite(number) ? number : null;
}

function extractTickers(text) {
  const matches = String(text || '').toUpperCase().match(/\b[A-Z][A-Z0-9.-]{1,5}\b/g) || [];
  return [...new Set(matches)]
    .filter((ticker) => !TICKER_STOP_WORDS.has(ticker))
    .slice(0, 5);
}

async function fetchYahooJson(url) {
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; VoiceAIDebate/1.0)',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(9000),
  });

  if (!response.ok) {
    throw new Error(`Yahoo Finance returned HTTP ${response.status}`);
  }
  return response.json();
}

/**
 * Retrieves a quote and basic fundamentals from Yahoo Finance's chart and
 * quoteSummary endpoints. This is an unofficial data source: fields can be
 * delayed, unavailable, or changed by Yahoo without notice.
 */
async function fetchLiveStockMetrics(ticker) {
  const cleanTicker = String(ticker || '')
    .toUpperCase()
    .replace(/[^A-Z0-9.-]/g, '')
    .slice(0, 12);

  if (!cleanTicker) {
    return { ticker: '', error: 'A valid ticker symbol is required.' };
  }

  try {
    const encodedTicker = encodeURIComponent(cleanTicker);
    const chartUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodedTicker}?interval=1d&range=5d`;
    const fundamentalsUrl = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodedTicker}?modules=summaryDetail,financialData,defaultKeyStatistics`;

    const [chartResult, fundamentalsResult] = await Promise.allSettled([
      fetchYahooJson(chartUrl),
      fetchYahooJson(fundamentalsUrl),
    ]);

    const chart = chartResult.status === 'fulfilled'
      ? chartResult.value?.chart?.result?.[0]
      : null;
    const meta = chart?.meta || {};

    if (chartResult.status === 'rejected' && fundamentalsResult.status === 'rejected') {
      throw chartResult.reason || fundamentalsResult.reason;
    }

    const fundamentalsRoot = fundamentalsResult.status === 'fulfilled'
      ? fundamentalsResult.value?.quoteSummary?.result?.[0]
      : null;
    const summary = fundamentalsRoot?.summaryDetail || {};
    const financial = fundamentalsRoot?.financialData || {};
    const keyStats = fundamentalsRoot?.defaultKeyStatistics || {};

    const price = finiteNumber(meta.regularMarketPrice);
    const previousClose = finiteNumber(meta.chartPreviousClose)
      ?? finiteNumber(meta.previousClose)
      ?? price;
    const changePercent = price !== null && previousClose
      ? ((price - previousClose) / previousClose) * 100
      : null;

    const trailingPe = finiteNumber(summary.trailingPE)
      ?? finiteNumber(keyStats.trailingPE);
    const forwardPe = finiteNumber(summary.forwardPE)
      ?? finiteNumber(keyStats.forwardPE);
    const revenueGrowth = finiteNumber(financial.revenueGrowth);
    const freeCashFlow = finiteNumber(financial.freeCashflow);

    const fundamentalsUnavailable = !fundamentalsRoot;

    return {
      ticker: cleanTicker,
      currency: meta.currency || 'USD',
      price,
      changePercent: changePercent === null ? null : Number(changePercent.toFixed(2)),
      fiftyTwoWeekHigh: finiteNumber(summary.fiftyTwoWeekHigh)
        ?? finiteNumber(meta.fiftyTwoWeekHigh),
      fiftyTwoWeekLow: finiteNumber(summary.fiftyTwoWeekLow)
        ?? finiteNumber(meta.fiftyTwoWeekLow),
      exchange: meta.exchangeName || meta.fullExchangeName || null,
      peRatio: trailingPe ?? forwardPe,
      peRatioType: trailingPe !== null ? 'trailing' : (forwardPe !== null ? 'forward' : null),
      revenueGrowthPercent: revenueGrowth === null ? null : Number((revenueGrowth * 100).toFixed(2)),
      freeCashFlow,
      fundamentalsUnavailable,
      source: 'Yahoo Finance',
      retrievedAt: new Date().toISOString(),
    };
  } catch (error) {
    console.error(`Stock metrics lookup failed for ${cleanTicker}:`, error.message);
    return {
      ticker: cleanTicker,
      error: 'Stock data is temporarily unavailable.',
      detail: process.env.NODE_ENV === 'development' ? error.message : undefined,
    };
  }
}

async function getCachedStockMetrics(state, ticker) {
  const key = String(ticker || '').toUpperCase();
  const cached = state.liveMetricsCache[key];
  const cacheAgeMs = cached?.retrievedAt
    ? Date.now() - new Date(cached.retrievedAt).getTime()
    : Number.POSITIVE_INFINITY;

  if (cached && cacheAgeMs < 60_000) return cached;

  const metrics = await fetchLiveStockMetrics(key);
  if (!metrics.error) state.liveMetricsCache[key] = metrics;
  return metrics;
}

function notifyMarketData(clientWs, metrics) {
  if (metrics && !metrics.error) {
    sendJson(clientWs, { type: 'MARKET_DATA', metrics });
  }
}

async function lookupTickersInText(clientWs, state, text) {
  const tickers = extractTickers(text);
  if (tickers.length === 0) return;

  await Promise.all(tickers.map(async (ticker) => {
    const metrics = await getCachedStockMetrics(state, ticker);
    notifyMarketData(clientWs, metrics);
  }));
}

function createOpenAILiveSession(clientWs, state) {
  if (!process.env.OPENAI_API_KEY) {
    sendJson(clientWs, {
      type: 'SERVER_STATUS',
      level: 'warning',
      message: 'OPENAI_API_KEY is missing. Live transcription and automatic ticker lookup are unavailable.',
    });
    return null;
  }

  const liveWs = new WebSocket(OPENAI_LIVE_URL, {
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    handshakeTimeout: 15_000,
  });

  const pendingLiveEvents = [];
  const pendingAudioChunks = [];
  let openAiLiveReady = false;
  let liveSessionStarted = false;

  function sendLiveEvent(event) {
    if (openAiLiveReady && liveWs.readyState === WebSocket.OPEN) {
      liveWs.send(JSON.stringify(event));
      return true;
    }
    if (pendingLiveEvents.length < 100) pendingLiveEvents.push(event);
    return false;
  }

  function sendAudioChunk(audio) {
    if (typeof audio !== 'string' || audio.length === 0) return;
    if (openAiLiveReady && liveWs.readyState === WebSocket.OPEN) {
      liveWs.send(JSON.stringify({ type: 'session.input_audio.append', audio }));
      return;
    }
    // Prevent an unbounded queue if OpenAI session startup fails.
    if (pendingAudioChunks.length < 30) pendingAudioChunks.push(audio);
  }

  function flushPendingEvents() {
    while (pendingLiveEvents.length > 0 && liveWs.readyState === WebSocket.OPEN) {
      liveWs.send(JSON.stringify(pendingLiveEvents.shift()));
    }
    while (pendingAudioChunks.length > 0 && liveWs.readyState === WebSocket.OPEN) {
      liveWs.send(JSON.stringify({
        type: 'session.input_audio.append',
        audio: pendingAudioChunks.shift(),
      }));
    }
  }

  function startLiveSession() {
    if (liveSessionStarted || liveWs.readyState !== WebSocket.OPEN) return;
    liveSessionStarted = true;

    // Current Live API: session.start is the first client event. The API key
    // stays on this server and session.started must arrive before other events.
    liveWs.send(JSON.stringify({
      type: 'session.start',
      event_id: `start_${Date.now()}`,
      session: {
        model: OPENAI_LIVE_MODEL,
        instructions: [
          'You are the speech and ticker-recognition component for an investment debate app.',
          'Do not give investment advice and do not speak to the user.',
          'Transcribe the user accurately. When a publicly traded company ticker is clearly mentioned, use get_stock_metrics to retrieve current quote and fundamental data.',
          'Do not guess ticker symbols. Ask for clarification only when the user clearly intends a ticker but it is ambiguous.',
        ].join(' '),
        audio: {
          format: { type: 'audio/pcm', rate: 24000 },
        },
        delegation: {
          type: 'responses',
          responses: {
            model: OPENAI_RESPONSES_MODEL,
            instructions: 'Use the get_stock_metrics function for ticker-specific data. Return the tool result to the calling Live session. Do not provide a separate spoken answer.',
            tools: [
              {
                type: 'function',
                name: 'get_stock_metrics',
                description: 'Fetch a recent stock quote and fundamental metrics: trailing or forward P/E, revenue growth, free cash flow, and 52-week range.',
                parameters: {
                  type: 'object',
                  properties: {
                    ticker: {
                      type: 'string',
                      description: 'Exchange ticker symbol, for example NVDA, AAPL, MSFT, or TSLA.',
                    },
                  },
                  required: ['ticker'],
                  additionalProperties: false,
                },
                strict: true,
              },
            ],
            tool_choice: 'auto',
            max_output_tokens: 500,
          },
        },
      },
    }));
  }

  liveWs.on('open', startLiveSession);

  liveWs.on('message', async (raw) => {
    const event = safeParseJson(raw);
    if (!event || typeof event.type !== 'string') return;

    if (event.type === 'session.started') {
      openAiLiveReady = true;
      state.openAiLiveReady = true;
      flushPendingEvents();
      sendJson(clientWs, { type: 'SERVER_STATUS', level: 'info', message: 'OpenAI Live session connected.' });
      return;
    }

    if (event.type === 'session.input_transcript.delta') {
      // The current Live API emits transcript fragments without a transcript-done
      // event. Debounce the fragments to form an application-level user utterance.
      state.liveTranscriptBuffer += event.delta || '';
      if (state.liveTranscriptTimer) clearTimeout(state.liveTranscriptTimer);
      state.liveTranscriptTimer = setTimeout(() => {
        finalizeLiveInterjection(clientWs, state).catch((error) => {
          console.error('Could not finalize Live transcript:', error.message);
        });
      }, LIVE_TRANSCRIPT_DEBOUNCE_MS);
      return;
    }

    if (event.type === 'response.event') {
      const nestedEvent = event.event || {};
      const outputItem = nestedEvent.item || nestedEvent.output_item;
      if (
        nestedEvent.type === 'response.output_item.done'
        && outputItem?.type === 'function_call'
        && outputItem.name === 'get_stock_metrics'
      ) {
        await handleStockToolCall(liveWs, clientWs, state, outputItem);
      }
      return;
    }

    if (event.type === 'error') {
      console.error('OpenAI Live API error:', event.error?.message || event.error || event);
      sendJson(clientWs, {
        type: 'SERVER_STATUS',
        level: 'warning',
        message: event.error?.message || 'OpenAI Live reported an API error.',
      });
      return;
    }

    if (event.type === 'session.closed') {
      openAiLiveReady = false;
      state.openAiLiveReady = false;
    }
  });

  liveWs.on('error', (error) => {
    console.error('OpenAI Live WebSocket error:', error.message);
    sendJson(clientWs, {
      type: 'SERVER_STATUS',
      level: 'warning',
      message: 'OpenAI Live connection error. Check the API key and Live API access.',
    });
  });

  liveWs.on('close', (code) => {
    openAiLiveReady = false;
    state.openAiLiveReady = false;
    console.warn(`OpenAI Live WebSocket closed (${code}).`);
  });

  return {
    socket: liveWs,
    sendEvent: sendLiveEvent,
    sendAudio: sendAudioChunk,
  };
}

async function handleStockToolCall(liveWs, clientWs, state, functionCall) {
  const callId = functionCall.call_id;
  let result;
  try {
    const args = JSON.parse(functionCall.arguments || '{}');
    result = await getCachedStockMetrics(state, args.ticker || '');
    notifyMarketData(clientWs, result);
  } catch (error) {
    result = { error: 'Invalid get_stock_metrics arguments.', detail: error.message };
  }

  if (liveWs.readyState !== WebSocket.OPEN || !callId) return;

  // Live API Responses delegation uses response.item.create for tool output,
  // followed by response.create to continue the delegated response.
  liveWs.send(JSON.stringify({
    type: 'response.item.create',
    item: {
      type: 'function_call_output',
      call_id: callId,
      output: JSON.stringify(result),
    },
  }));
  liveWs.send(JSON.stringify({ type: 'response.create' }));
}

async function finalizeLiveInterjection(clientWs, state) {
  const text = state.liveTranscriptBuffer.trim();
  state.liveTranscriptBuffer = '';
  state.liveTranscriptTimer = null;

  if (!text || !state.topic || !state.isRunning || state.isSpectator) return;

  state.history.push({ role: 'USER_INTERJECTION', text });
  state.hasPendingInterjection = true;
  sendJson(clientWs, { type: 'TRANSCRIPT', speaker: 'YOU', text });

  // Fast deterministic lookup complements model tool-calling, so stock metrics
  // are still fetched when a tool call is not emitted for a spoken ticker.
  lookupTickersInText(clientWs, state, text).catch((error) => {
    console.error('Ticker lookup failed:', error.message);
  });

  if (!state.isGeneratingTurn && !state.awaitingAudioCompletion) {
    state.hasPendingInterjection = false;
    runInvestorTurn(clientWs, state).catch((error) => {
      console.error('Could not run investor turn after interruption:', error.message);
    });
  }
}

async function generateScorecard(topic, history) {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY is missing.');
  }

  const response = await fetch(OPENAI_SCORECARD_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: OPENAI_SCORECARD_MODEL,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You are an impartial investment committee adjudicator. Analyze the debate transcript and return strict JSON with this schema:
{
  "topic": "string",
  "bullScore": 0,
  "bearScore": 0,
  "strongestBullPoint": "string",
  "strongestBearPoint": "string",
  "keyMetricsCited": ["string"],
  "blindSpots": ["string"],
  "synthesisSummary": "string"
}
Scores must be numbers from 1 to 10. Distinguish cited facts from assumptions, call out missing or unavailable data, and do not invent financial metrics. Keep the tone objective. Do not give personalized financial advice.`,
        },
        {
          role: 'user',
          content: `Topic: ${topic}\nTranscript:\n${JSON.stringify(history)}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(45_000),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload.error?.message || `OpenAI returned HTTP ${response.status}`;
    throw new Error(message);
  }

  const content = payload.choices?.[0]?.message?.content;
  if (!content) throw new Error('OpenAI returned an empty scorecard.');

  try {
    return JSON.parse(content);
  } catch {
    throw new Error('OpenAI returned scorecard content that was not valid JSON.');
  }
}

app.post('/api/scorecard', async (req, res) => {
  const topic = String(req.body?.topic || '').trim();
  const history = Array.isArray(req.body?.history) ? req.body.history : [];

  if (history.length === 0) {
    return res.status(400).json({ error: 'No debate transcript available.' });
  }

  try {
    const scorecard = await generateScorecard(topic, history);
    return res.json(scorecard);
  } catch (error) {
    console.error('Scorecard error:', error.message);
    return res.status(502).json({ error: error.message || 'Failed to generate scorecard.' });
  }
});

wss.on('connection', (clientWs) => {
  const state = {
    isSpectator: true,
    topic: '',
    turn: 'BULL',
    turnCount: 0,
    maxTurns: DEFAULT_TURN_LIMIT,
    history: [],
    liveMetricsCache: {},
    isRunning: false,
    isGeneratingTurn: false,
    awaitingAudioCompletion: false,
    hasPendingInterjection: false,
    liveTranscriptBuffer: '',
    liveTranscriptTimer: null,
    openAiLiveReady: false,
    liveConnection: null,
    debateId: 0,
  };

  state.liveConnection = createOpenAILiveSession(clientWs, state);

  clientWs.on('message', async (raw) => {
    const msg = safeParseJson(raw);
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'START_DEBATE') {
      state.debateId += 1;
      const thisDebateId = state.debateId;
      state.topic = String(msg.topic || '').trim();
      state.isSpectator = Boolean(msg.isSpectator);
      state.isRunning = Boolean(state.topic);
      state.turn = 'BULL';
      state.turnCount = 0;
      state.maxTurns = clampTurnLimit(msg.maxTurns);
      state.history = [{ role: 'TOPIC', text: state.topic }];
      state.liveMetricsCache = {};
      state.isGeneratingTurn = false;
      state.awaitingAudioCompletion = false;
      state.hasPendingInterjection = false;

      if (state.liveTranscriptTimer) clearTimeout(state.liveTranscriptTimer);
      state.liveTranscriptTimer = null;
      state.liveTranscriptBuffer = '';

      sendJson(clientWs, {
        type: 'DEBATE_STARTED',
        maxTurns: state.maxTurns,
        turnCount: 0,
      });

      // Pass the topic into the Live conversation as a text item. Tool calls
      // generated from this item use the current Responses delegation protocol.
      state.liveConnection?.sendEvent({
        type: 'response.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{
            type: 'input_text',
            text: `Start a new, independent investment debate. Ignore any earlier debate topic. Current topic: ${state.topic}. Identify any clearly stated stock ticker and call get_stock_metrics for it. Do not answer the debate topic.`,
          }],
        },
      });
      state.liveConnection?.sendEvent({ type: 'response.create' });

      lookupTickersInText(clientWs, state, state.topic).catch((error) => {
        console.error('Initial topic ticker lookup failed:', error.message);
      });

      // Let the first quote request begin before the opening statement.
      setTimeout(() => {
        if (state.debateId === thisDebateId && state.isRunning) {
          runInvestorTurn(clientWs, state).catch((error) => {
            console.error('Could not start the debate:', error.message);
          });
        }
      }, 500);
      return;
    }

    if (msg.type === 'TOGGLE_SPECTATOR') {
      state.isSpectator = Boolean(msg.isSpectator);
      if (state.topic && (state.maxTurns === 0 || state.turnCount < state.maxTurns)) {
        state.isRunning = true;
      }

      if (state.isSpectator && !state.awaitingAudioCompletion && !state.isGeneratingTurn) {
        runInvestorTurn(clientWs, state).catch((error) => {
          console.error('Could not resume spectator debate:', error.message);
        });
      }
      return;
    }

    if (msg.type === 'STOP_DEBATE') {
      state.isRunning = false;
      state.awaitingAudioCompletion = false;
      state.hasPendingInterjection = false;
      if (state.liveTranscriptTimer) clearTimeout(state.liveTranscriptTimer);
      state.liveTranscriptTimer = null;
      state.liveTranscriptBuffer = '';
      return;
    }

    if (msg.type === 'USER_AUDIO_CHUNK' && !state.isSpectator) {
      state.liveConnection?.sendAudio(msg.audio);
      return;
    }

    if (msg.type === 'AUDIO_FINISHED') {
      if (!state.awaitingAudioCompletion) return;
      state.awaitingAudioCompletion = false;

      if (state.maxTurns > 0 && state.turnCount >= state.maxTurns) {
        finishDebate(clientWs, state, 'turn_limit');
      } else if (state.isSpectator && state.isRunning) {
        state.hasPendingInterjection = false;
        setTimeout(() => {
          runInvestorTurn(clientWs, state).catch((error) => {
            console.error('Could not continue the debate:', error.message);
          });
        }, 150);
      } else if (state.hasPendingInterjection && state.isRunning) {
        state.hasPendingInterjection = false;
        setTimeout(() => {
          runInvestorTurn(clientWs, state).catch((error) => {
            console.error('Could not answer the user interruption:', error.message);
          });
        }, 150);
      }
    }
  });

  clientWs.on('close', () => {
    state.isRunning = false;
    if (state.liveTranscriptTimer) clearTimeout(state.liveTranscriptTimer);
    if (state.liveConnection?.socket?.readyState === WebSocket.OPEN) {
      state.liveConnection.socket.send(JSON.stringify({ type: 'session.close' }));
      // Do not hold the browser connection open waiting indefinitely for close.
      setTimeout(() => {
        if (state.liveConnection?.socket?.readyState === WebSocket.OPEN) {
          state.liveConnection.socket.close();
        }
      }, 1000).unref?.();
    } else {
      state.liveConnection?.socket?.close();
    }
  });
});

function finishDebate(clientWs, state, reason) {
  if (!state.isRunning && state.turnCount === 0) return;
  state.isRunning = false;
  state.awaitingAudioCompletion = false;
  state.isGeneratingTurn = false;
  state.hasPendingInterjection = false;
  if (state.liveTranscriptTimer) clearTimeout(state.liveTranscriptTimer);
  state.liveTranscriptTimer = null;
  state.liveTranscriptBuffer = '';
  sendJson(clientWs, {
    type: 'DEBATE_ENDED',
    reason,
    turnCount: state.turnCount,
    maxTurns: state.maxTurns,
  });
}

function extractInworldMessage(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => typeof part === 'string' ? part : (part?.text || ''))
      .join('')
      .trim();
  }
  return '';
}

function getInworldConfig(activeRole) {
  const role = activeRole === 'BULL' ? 'BULL' : 'BEAR';
  const endpointOverride = process.env[`INWORLD_${role}_ENDPOINT`];
  const endpoint = (endpointOverride || process.env.INWORLD_TEXT_ENDPOINT || INWORLD_DEFAULT_ENDPOINT).trim();
  const model = (
    process.env[`INWORLD_${role}_MODEL`]
    || process.env.INWORLD_MODEL
    || INWORLD_DEFAULT_MODEL
  ).trim();

  // Fail early for accidental non-HTTP URLs or empty model names.
  const parsedUrl = new URL(endpoint);
  if (!['https:', 'http:'].includes(parsedUrl.protocol)) {
    throw new Error('Inworld endpoint must use HTTP or HTTPS.');
  }
  if (!model) throw new Error('INWORLD_MODEL must not be empty.');
  return { endpoint: parsedUrl.toString(), model };
}

async function generateInvestorReply(activeRole, state) {
  const marketContext = Object.keys(state.liveMetricsCache).length > 0
    ? `Live market data (use only values present; identify unavailable metrics): ${JSON.stringify(state.liveMetricsCache)}`
    : 'No live stock metrics are currently available. Do not invent prices or financial ratios.';

  const personaPrompt = activeRole === 'BULL'
    ? 'You are the Bull, an optimistic but evidence-led growth investor. Make the strongest credible upside case in 2-3 concise spoken sentences. Cite price, valuation, revenue growth and free cash flow only when present in the supplied data. Acknowledge material risks.'
    : 'You are the Bear, a skeptical risk and value investor. Challenge the Bull thesis in 2-3 concise spoken sentences. Discuss valuation, revenue quality, free cash flow and downside risks only when supported by supplied data. Do not invent facts.';

  const prompt = `${personaPrompt}\n${marketContext}\nDebate topic: ${state.topic}\nRecent transcript: ${JSON.stringify(state.history.slice(-6))}\nRespond only with the investor's spoken statement. Do not add a speaker label.`;

  if (process.env.INWORLD_API_KEY) {
    try {
      const { endpoint, model } = getInworldConfig(activeRole);
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          // Inworld Portal provides a complete Base64 credential. Do not encode it again.
          Authorization: `Basic ${process.env.INWORLD_API_KEY.trim()}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: 'system',
              content: 'You are one participant in a structured stock-investment debate. Be concise, factual, and natural when spoken aloud. Never fabricate financial data.',
            },
            { role: 'user', content: prompt },
          ],
          temperature: 0.7,
          max_tokens: 220,
          stream: false,
        }),
        signal: AbortSignal.timeout(30_000),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const detail = payload?.error?.message
          || payload?.message
          || `Inworld returned HTTP ${response.status}`;
        throw new Error(detail);
      }

      const generatedText = extractInworldMessage(payload);
      if (!generatedText) {
        throw new Error('Inworld returned an empty Chat Completions message.');
      }
      return generatedText;
    } catch (error) {
      // Continue with the local deterministic fallback so a temporary provider
      // outage does not leave the debate waiting forever.
      console.error(`Inworld ${activeRole} reply generation failed:`, error.message);
    }
  }

  // Keep the debate usable without Inworld credentials/configuration.
  return activeRole === 'BULL'
    ? `The upside case for ${state.topic} depends on durable execution and a market opportunity large enough to compound over time. The available evidence should be weighed against the company's valuation and cash generation rather than relying on optimism alone.`
    : `The key risk in ${state.topic} is that expectations may already price in much of the future growth. Before accepting the bullish case, examine valuation, revenue durability, free cash flow and the downside if execution falls short.`;
}

async function runInvestorTurn(clientWs, state) {
  if (
    !state.isRunning
    || state.isGeneratingTurn
    || state.awaitingAudioCompletion
    || clientWs.readyState !== WebSocket.OPEN
  ) return;

  if (state.maxTurns > 0 && state.turnCount >= state.maxTurns) {
    finishDebate(clientWs, state, 'turn_limit');
    return;
  }

  state.isGeneratingTurn = true;
  const activeRole = state.turn;
  sendJson(clientWs, { type: 'SPEAKER_CHANGE', speaker: activeRole });

  let replyText;
  try {
    replyText = await generateInvestorReply(activeRole, state);
  } catch (error) {
    console.error('Investor turn generation failed:', error.message);
    replyText = `We should evaluate ${state.topic} against both its growth opportunity and the risks to valuation and cash generation.`;
  } finally {
    state.isGeneratingTurn = false;
  }

  if (!state.isRunning || clientWs.readyState !== WebSocket.OPEN) return;

  state.turnCount += 1;
  state.turn = activeRole === 'BULL' ? 'BEAR' : 'BULL';
  state.history.push({ role: activeRole, text: replyText });
  state.awaitingAudioCompletion = true;

  sendJson(clientWs, { type: 'TRANSCRIPT', speaker: activeRole, text: replyText });
  sendJson(clientWs, {
    type: 'TURN_PROGRESS',
    turnCount: state.turnCount,
    maxTurns: state.maxTurns,
  });

  streamReplyWithInworld(clientWs, replyText, activeRole);
}

/**
 * Parses one line of the Inworld streaming TTS response (NDJSON) and returns the
 * Base64 MP3 chunk it carries, or null for blank/unparseable/audio-less lines.
 * Inworld can return HTTP 200 and then report a failure as an `error` object
 * inside the stream, so that case throws.
 */
function extractInworldAudioChunk(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  const payload = safeParseJson(trimmed);
  if (!payload) return null;
  if (payload.error) {
    throw new Error(payload.error.message || `Inworld TTS error code ${payload.error.code}`);
  }
  return payload.result?.audioContent || null;
}

async function streamReplyWithInworld(clientWs, replyText, activeRole) {
  if (!process.env.INWORLD_API_KEY) {
    sendJson(clientWs, { type: 'AUDIO_STREAM_END' });
    return;
  }

  // The browser plays the turn once AUDIO_STREAM_END arrives, so it must be sent
  // exactly once whether synthesis succeeds, fails, or times out.
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    sendJson(clientWs, { type: 'AUDIO_STREAM_END' });
  };

  const forwardLine = (line) => {
    const audio = extractInworldAudioChunk(line);
    if (audio) sendJson(clientWs, { type: 'AUDIO_CHUNK', audio });
  };

  try {
    const endpoint = (process.env.INWORLD_TTS_ENDPOINT || INWORLD_TTS_DEFAULT_ENDPOINT).trim();
    const modelId = (process.env.INWORLD_TTS_MODEL || INWORLD_TTS_DEFAULT_MODEL).trim();

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        // Inworld Portal provides a complete Base64 credential. Do not encode it again.
        Authorization: `Basic ${process.env.INWORLD_API_KEY.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: String(replyText).trim().slice(0, INWORLD_TTS_MAX_CHARS),
        voiceId: VOICES[activeRole],
        modelId,
        // MP3 chunks are independent Base64 payloads; the client concatenates them
        // and plays the finished turn as audio/mpeg.
        audioConfig: { audioEncoding: 'MP3', sampleRateHertz: 24000, bitRate: 128000 },
      }),
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(
        payload?.error?.message || payload?.message || `Inworld TTS returned HTTP ${response.status}`,
      );
    }
    if (!response.body) throw new Error('Inworld TTS returned an empty response body.');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (clientWs.readyState !== WebSocket.OPEN) {
        // Browser went away mid-turn; stop synthesizing for nobody.
        await reader.cancel().catch(() => {});
        return;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep the trailing partial line for the next read
      lines.forEach(forwardLine);
    }

    buffer += decoder.decode();
    forwardLine(buffer); // final line may have no trailing newline
  } catch (error) {
    // Text debate keeps working; the client plays whatever audio already arrived.
    console.error(`Inworld TTS ${activeRole} synthesis failed:`, error.message);
  } finally {
    finish();
  }
}

server.listen(PORT, () => {
  console.log(`Voice AI debate server listening on http://localhost:${PORT}`);
  if (!process.env.OPENAI_API_KEY) console.warn('OPENAI_API_KEY is not configured.');
});

module.exports = {
  extractTickers,
  fetchLiveStockMetrics,
  parseTurnLimit,
  extractInworldMessage,
  getInworldConfig,
  extractInworldAudioChunk,
  streamReplyWithInworld,
};
