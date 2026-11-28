# Full updated source code

This file contains the complete contents of every changed project file. The ZIP archive includes these files plus the unchanged Vite/React project files.

## `server.js`

```javascript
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

const VOICES = {
  BULL: process.env.ELEVENLABS_BULL_VOICE_ID || 'pNInz6obpgDQGcFmaJgB',
  BEAR: process.env.ELEVENLABS_BEAR_VOICE_ID || 'EXAVITQu4vr4xnSDxMaL',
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

async function generateInvestorReply(activeRole, state) {
  const marketContext = Object.keys(state.liveMetricsCache).length > 0
    ? `Live market data (use only values present; identify unavailable metrics): ${JSON.stringify(state.liveMetricsCache)}`
    : 'No live stock metrics are currently available. Do not invent prices or financial ratios.';

  const personaPrompt = activeRole === 'BULL'
    ? 'You are an optimistic Growth VC. Make the strongest credible upside case in 2-3 concise sentences. Cite current price, valuation and fundamentals only when present in the supplied data.'
    : 'You are a skeptical Risk & Value Analyst. Challenge the thesis in 2-3 concise sentences. Discuss valuation, revenue quality, free cash flow and downside risks only when supported by the supplied data.';

  const prompt = `${personaPrompt}\n${marketContext}\nDebate topic: ${state.topic}\nRecent transcript: ${JSON.stringify(state.history.slice(-6))}`;
  const roleEndpoint = activeRole === 'BULL'
    ? process.env.INWORLD_BULL_ENDPOINT
    : process.env.INWORLD_BEAR_ENDPOINT;
  const endpoint = roleEndpoint || process.env.INWORLD_TEXT_ENDPOINT;

  if (endpoint && process.env.INWORLD_API_KEY) {
    try {
      const response = await fetch(endpoint.replace('{role}', activeRole.toLowerCase()), {
        method: 'POST',
        headers: {
          Authorization: `Basic ${process.env.INWORLD_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: prompt }),
        signal: AbortSignal.timeout(20_000),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.message || `Inworld returned HTTP ${response.status}`);
      }

      const text = Array.isArray(payload.textList)
        ? payload.textList.join(' ').trim()
        : String(payload.text || '').trim();
      if (text) return text;
    } catch (error) {
      console.error('Inworld reply generation failed:', error.message);
    }
  }

  // Keep the debate usable without optional Inworld credentials/configuration.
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

  streamReplyWithElevenLabs(clientWs, replyText, activeRole);
}

function streamReplyWithElevenLabs(clientWs, replyText, activeRole) {
  if (!process.env.ELEVENLABS_API_KEY) {
    sendJson(clientWs, { type: 'AUDIO_STREAM_END' });
    return;
  }

  const voiceId = VOICES[activeRole];
  const url = `wss://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream-input?model_id=eleven_flash_v2_5&output_format=mp3_44100_128`;
  const elevenWs = new WebSocket(url);
  let ended = false;

  const finish = () => {
    if (ended) return;
    ended = true;
    sendJson(clientWs, { type: 'AUDIO_STREAM_END' });
    if (elevenWs.readyState === WebSocket.OPEN || elevenWs.readyState === WebSocket.CONNECTING) {
      elevenWs.close();
    }
  };

  elevenWs.on('open', () => {
    elevenWs.send(JSON.stringify({
      text: ' ',
      voice_settings: { stability: 0.45, similarity_boost: 0.8 },
      xi_api_key: process.env.ELEVENLABS_API_KEY,
    }));
    elevenWs.send(JSON.stringify({ text: `${replyText} `, try_trigger_generation: true }));
    elevenWs.send(JSON.stringify({ text: '' }));
  });

  elevenWs.on('message', (raw) => {
    const payload = safeParseJson(raw);
    if (!payload) return;
    if (payload.audio) sendJson(clientWs, { type: 'AUDIO_CHUNK', audio: payload.audio });
    if (payload.isFinal) finish();
    if (payload.error) {
      console.warn('ElevenLabs stream error:', payload.error);
      finish();
    }
  });

  elevenWs.on('error', (error) => {
    console.error('ElevenLabs WebSocket error:', error.message);
    finish();
  });

  elevenWs.on('close', () => finish());
}

server.listen(PORT, () => {
  console.log(`Voice AI debate server listening on http://localhost:${PORT}`);
  if (!process.env.OPENAI_API_KEY) console.warn('OPENAI_API_KEY is not configured.');
});

module.exports = {
  extractTickers,
  fetchLiveStockMetrics,
  parseTurnLimit,
};

```

## `client/src/App.jsx`

```jsx
import { useCallback, useEffect, useRef, useState } from 'react';
import './App.css';

const TURN_LIMIT_OPTIONS = [4, 6, 8, 10, 12];

export default function App() {
  const [topic, setTopic] = useState('');
  const [turnLimit, setTurnLimit] = useState(4);
  const [turnProgress, setTurnProgress] = useState({ turnCount: 0, maxTurns: 4 });
  const [isSpectator, setIsSpectator] = useState(true);
  const [activeSpeaker, setActiveSpeaker] = useState(null);
  const [transcript, setTranscript] = useState([]);
  const [marketData, setMarketData] = useState({});
  const [isDebating, setIsDebating] = useState(false);
  const [serverStatus, setServerStatus] = useState('');
  const [scorecardReason, setScorecardReason] = useState('');

  const [scorecard, setScorecard] = useState(null);
  const [isGeneratingScorecard, setIsGeneratingScorecard] = useState(false);

  const wsRef = useRef(null);
  const audioChunksRef = useRef([]);
  const micStreamRef = useRef(null);
  const audioCtxRef = useRef(null);
  const processorRef = useRef(null);
  const sourceRef = useRef(null);
  const isSpectatorRef = useRef(isSpectator);
  const transcriptEndRef = useRef(null);
  const transcriptRef = useRef([]);
  const marketDataRef = useRef({});
  const topicRef = useRef(topic);
  const scorecardInFlightRef = useRef(false);
  const generateScorecardRef = useRef(null);

  useEffect(() => {
    isSpectatorRef.current = isSpectator;
  }, [isSpectator]);

  useEffect(() => {
    topicRef.current = topic;
  }, [topic]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [transcript]);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/config')
      .then((response) => (response.ok ? response.json() : null))
      .then((config) => {
        if (cancelled || !Number.isInteger(config?.defaultTurnLimit)) return;
        setTurnLimit(config.defaultTurnLimit);
        setTurnProgress({ turnCount: 0, maxTurns: config.defaultTurnLimit });
      })
      .catch((error) => console.warn('Could not load server configuration:', error));
    return () => { cancelled = true; };
  }, []);

  const appendTranscript = useCallback((entry) => {
    transcriptRef.current = [...transcriptRef.current, entry];
    setTranscript(transcriptRef.current);
  }, []);

  const setMarketMetric = useCallback((metrics) => {
    marketDataRef.current = {
      ...marketDataRef.current,
      [metrics.ticker]: metrics,
    };
    setMarketData(marketDataRef.current);
  }, []);

  const playCollectedAudio = useCallback(() => {
    if (audioChunksRef.current.length === 0) {
      wsRef.current?.send(JSON.stringify({ type: 'AUDIO_FINISHED' }));
      return;
    }

    const blob = new Blob(audioChunksRef.current, { type: 'audio/mpeg' });
    audioChunksRef.current = [];
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    let notified = false;

    const finishPlayback = () => {
      if (notified) return;
      notified = true;
      URL.revokeObjectURL(url);
      wsRef.current?.send(JSON.stringify({ type: 'AUDIO_FINISHED' }));
    };

    audio.onended = finishPlayback;
    audio.onerror = finishPlayback;
    audio.play().catch((error) => {
      console.warn('Audio playback blocked:', error);
      finishPlayback();
    });
  }, []);

  const stopMicStreaming = useCallback(() => {
    if (processorRef.current) {
      processorRef.current.onaudioprocess = null;
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    sourceRef.current?.disconnect();
    sourceRef.current = null;

    micStreamRef.current?.getTracks().forEach((track) => track.stop());
    micStreamRef.current = null;

    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      audioCtxRef.current.close().catch((error) => {
        console.warn('Could not close microphone AudioContext:', error);
      });
    }
    audioCtxRef.current = null;
  }, []);

  const requestScorecard = useCallback(async ({ automatic = false } = {}) => {
    if (scorecardInFlightRef.current) return;
    const history = transcriptRef.current;
    const currentTopic = topicRef.current;

    wsRef.current?.send(JSON.stringify({ type: 'STOP_DEBATE' }));
    setIsDebating(false);
    setActiveSpeaker(null);
    stopMicStreaming();

    if (history.length === 0) return;

    scorecardInFlightRef.current = true;
    setIsGeneratingScorecard(true);
    if (automatic) setScorecardReason('The configured turn limit was reached.');
    else setScorecardReason('');

    try {
      const response = await fetch('/api/scorecard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: currentTopic, history }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Failed to generate scorecard.');
      setScorecard(data);
    } catch (error) {
      console.error('Failed to load scorecard:', error);
      setServerStatus(`Scorecard error: ${error.message}`);
    } finally {
      scorecardInFlightRef.current = false;
      setIsGeneratingScorecard(false);
    }
  }, [stopMicStreaming]);

  useEffect(() => {
    generateScorecardRef.current = requestScorecard;
  }, [requestScorecard]);

  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
    wsRef.current = ws;

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (error) {
        console.warn('Ignoring invalid server message:', error);
        return;
      }

      if (msg.type === 'SPEAKER_CHANGE') setActiveSpeaker(msg.speaker);

      if (msg.type === 'SERVER_STATUS') {
        setServerStatus(msg.message || '');
      }

      if (msg.type === 'DEBATE_STARTED') {
        setTurnProgress({ turnCount: 0, maxTurns: msg.maxTurns });
        setScorecardReason('');
      }

      if (msg.type === 'TURN_PROGRESS') {
        setTurnProgress({ turnCount: msg.turnCount, maxTurns: msg.maxTurns });
      }

      if (msg.type === 'DEBATE_ENDED') {
        setIsDebating(false);
        setActiveSpeaker(null);
        stopMicStreaming();
        if (msg.reason === 'turn_limit') {
          generateScorecardRef.current?.({ automatic: true });
        }
      }

      if (msg.type === 'MARKET_DATA') setMarketMetric(msg.metrics);

      if (msg.type === 'TRANSCRIPT') {
        appendTranscript({ speaker: msg.speaker, text: msg.text });
      }

      if (msg.type === 'AUDIO_CHUNK') {
        audioChunksRef.current.push(base64ToUint8Array(msg.audio));
      }

      if (msg.type === 'AUDIO_STREAM_END') playCollectedAudio();
    };

    ws.onerror = () => setServerStatus('WebSocket connection error. Check that the server is running.');
    ws.onclose = () => setServerStatus((previous) => previous || 'Disconnected from debate server.');

    return () => {
      stopMicStreaming();
      ws.close();
    };
  }, [appendTranscript, playCollectedAudio, setMarketMetric, stopMicStreaming]);

  const handleStartDebate = () => {
    if (!topic.trim() || wsRef.current?.readyState !== WebSocket.OPEN) return;

    transcriptRef.current = [];
    marketDataRef.current = {};
    topicRef.current = topic.trim();
    setTranscript([]);
    setMarketData({});
    setScorecard(null);
    setScorecardReason('');
    setTurnProgress({ turnCount: 0, maxTurns: turnLimit });
    setIsDebating(true);
    setActiveSpeaker(null);
    setServerStatus('');

    wsRef.current.send(JSON.stringify({
      type: 'START_DEBATE',
      topic: topic.trim(),
      isSpectator,
      maxTurns: turnLimit,
    }));
  };

  const handleToggleSpectator = async (checked) => {
    setIsSpectator(checked);
    isSpectatorRef.current = checked;
    wsRef.current?.send(JSON.stringify({ type: 'TOGGLE_SPECTATOR', isSpectator: checked }));

    if (!checked) {
      try {
        await startMicStreaming();
      } catch (error) {
        console.error('Could not start microphone:', error);
        setServerStatus(`Microphone error: ${error.message}`);
        setIsSpectator(true);
        isSpectatorRef.current = true;
        wsRef.current?.send(JSON.stringify({ type: 'TOGGLE_SPECTATOR', isSpectator: true }));
      }
    } else {
      stopMicStreaming();
    }
  };

  const startMicStreaming = async () => {
    if (micStreamRef.current) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('This browser does not support microphone capture.');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { sampleRate: 24000, channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    micStreamRef.current = stream;

    const audioCtx = new AudioContext({ sampleRate: 24000 });
    audioCtxRef.current = audioCtx;
    const source = audioCtx.createMediaStreamSource(stream);
    sourceRef.current = source;
    const processor = audioCtx.createScriptProcessor(4096, 1, 1);
    processorRef.current = processor;

    processor.onaudioprocess = (event) => {
      if (isSpectatorRef.current || wsRef.current?.readyState !== WebSocket.OPEN) return;
      const float32 = event.inputBuffer.getChannelData(0);
      const pcm16 = new Int16Array(float32.length);
      for (let index = 0; index < float32.length; index += 1) {
        const sample = Math.max(-1, Math.min(1, float32[index]));
        pcm16[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      }
      const bytes = new Uint8Array(pcm16.buffer);
      let binary = '';
      for (let index = 0; index < bytes.length; index += 1) {
        binary += String.fromCharCode(bytes[index]);
      }
      wsRef.current.send(JSON.stringify({ type: 'USER_AUDIO_CHUNK', audio: btoa(binary) }));
    };

    source.connect(processor);
    processor.connect(audioCtx.destination);
  };

  const base64ToUint8Array = (base64) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  };

  const formatMoney = (value, currency) => {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'N/A';
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: currency || 'USD',
      maximumFractionDigits: 0,
    }).format(Number(value));
  };

  const formatNumber = (value, digits = 2) => {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'N/A';
    return Number(value).toFixed(digits);
  };

  const tickers = Object.values(marketData);
  const selectableTurnLimits = [...new Set([...TURN_LIMIT_OPTIONS, turnLimit])]
    .filter((limit) => limit > 0)
    .sort((left, right) => left - right);
  const turnLimitLabel = turnProgress.maxTurns === 0
    ? 'Unlimited'
    : `${turnProgress.turnCount}/${turnProgress.maxTurns}`;

  const exportScorecardMarkdown = () => {
    if (!scorecard) return;
    const markdown = `# Investment Debate Scorecard
**Topic:** ${scorecard.topic || topic}
**Date:** ${new Date().toLocaleDateString()}

## Scores
- **Growth VC (Bull):** ${scorecard.bullScore}/10
- **Risk Analyst (Bear):** ${scorecard.bearScore}/10

## Key Arguments
- **Strongest Bull Point:** ${scorecard.strongestBullPoint}
- **Strongest Bear Point:** ${scorecard.strongestBearPoint}

## Live Metrics Cited
${(scorecard.keyMetricsCited || []).map((metric) => `- ${metric}`).join('\n') || '- None'}

## Blind Spots to Research
${(scorecard.blindSpots || []).map((blindSpot) => `- ${blindSpot}`).join('\n') || '- None listed'}

## Adjudicator Synthesis
${scorecard.synthesisSummary}

---
*Generated by AI Investment Debate Arena. Simulation only; not financial advice.*`;

    downloadFile(markdown, `debate-scorecard-${Date.now()}.md`, 'text/markdown');
  };

  const exportScorecardJSON = () => {
    if (!scorecard) return;
    const payload = {
      exportedAt: new Date().toISOString(),
      marketDataSnapshot: marketDataRef.current,
      scorecard,
      fullTranscript: transcriptRef.current,
    };
    downloadFile(JSON.stringify(payload, null, 2), `debate-scorecard-${Date.now()}.json`, 'application/json');
  };

  const downloadFile = (content, filename, mimeType) => {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="app-container">
      <header className="controls">
        <input
          type="text"
          value={topic}
          onChange={(event) => setTopic(event.target.value)}
          placeholder="e.g., Buy NVDA or MSFT ahead of next earnings?"
          aria-label="Investment debate topic"
        />

        <div className="control-row">
          <label className="toggle-label">
            <input
              type="checkbox"
              checked={isSpectator}
              onChange={(event) => handleToggleSpectator(event.target.checked)}
            />
            Spectator Mode (Exclude Me)
          </label>

          <label className="turn-limit-control">
            Turn limit
            <select value={turnLimit} onChange={(event) => setTurnLimit(Number(event.target.value))}>
              {selectableTurnLimits.map((limit) => (
                <option key={limit} value={limit}>{limit} turns</option>
              ))}
              <option value={0}>Unlimited</option>
            </select>
          </label>

          <div className="btn-group">
            <button onClick={handleStartDebate} disabled={!topic.trim() || isGeneratingScorecard}>
              {isDebating ? 'Restart' : 'Start'}
            </button>
            {transcript.length > 0 && (
              <button className="btn-secondary" onClick={() => requestScorecard()} disabled={isGeneratingScorecard}>
                {isGeneratingScorecard ? 'Scoring...' : 'Scorecard'}
              </button>
            )}
          </div>
        </div>

        <div className="turn-progress" aria-live="polite">
          <span>Panelist turns: {turnLimitLabel}</span>
          {isDebating && turnProgress.maxTurns > 0 && <span>Auto-scorecard at turn {turnProgress.maxTurns}</span>}
        </div>
      </header>

      {serverStatus && <div className="server-status" role="status">{serverStatus}</div>}

      {tickers.length > 0 && (
        <div className="ticker-strip" aria-label="Live stock metrics">
          {tickers.map((metric) => (
            <div key={metric.ticker} className="ticker-pill">
              <div className="ticker-heading">
                <strong>{metric.ticker}</strong>
                <span>
                  {metric.price === null ? 'Price N/A' : `${metric.currency} ${formatNumber(metric.price)}`}
                  {metric.changePercent === null ? '' : ` (${metric.changePercent > 0 ? '+' : ''}${formatNumber(metric.changePercent)}%)`}
                </span>
              </div>
              <div>52W: {formatNumber(metric.fiftyTwoWeekLow, 2)}–{formatNumber(metric.fiftyTwoWeekHigh, 2)}</div>
              <div>P/E ({metric.peRatioType || 'N/A'}): {formatNumber(metric.peRatio)}</div>
              <div>Revenue growth: {metric.revenueGrowthPercent === null ? 'N/A' : `${formatNumber(metric.revenueGrowthPercent)}%`}</div>
              <div>Free cash flow: {formatMoney(metric.freeCashFlow, metric.currency)}</div>
              {metric.fundamentalsUnavailable && <small>Fundamentals unavailable from data provider</small>}
            </div>
          ))}
        </div>
      )}

      <section className="stage">
        <div className={`card ${activeSpeaker === 'BULL' ? 'active-bull' : ''}`}>
          <div className="avatar">📈</div>
          <strong>Growth VC</strong>
          <span>Bull Case</span>
        </div>

        <div className={`card ${activeSpeaker === 'BEAR' ? 'active-bear' : ''}`}>
          <div className="avatar">🛡️</div>
          <strong>Risk Analyst</strong>
          <span>Bear Case</span>
        </div>
      </section>

      <main className="transcript" aria-live="polite">
        {transcript.map((item, index) => (
          <div key={`${index}-${item.speaker}`} className={`msg ${item.speaker}`}>
            <strong>{item.speaker}:</strong> {item.text}
          </div>
        ))}
        <div ref={transcriptEndRef} />
      </main>

      {scorecard && (
        <div className="modal-backdrop">
          <div className="scorecard-modal" role="dialog" aria-modal="true" aria-labelledby="scorecard-title">
            <div className="modal-header">
              <div>
                <h3 id="scorecard-title">Post-Debate Scorecard</h3>
                {scorecardReason && <small>{scorecardReason}</small>}
              </div>
              <button className="close-btn" onClick={() => setScorecard(null)} aria-label="Close scorecard">✕</button>
            </div>

            <div className="score-bars">
              <div className="score-box bull">
                <span>Growth VC</span>
                <strong>{scorecard.bullScore}/10</strong>
              </div>
              <div className="score-box bear">
                <span>Risk Analyst</span>
                <strong>{scorecard.bearScore}/10</strong>
              </div>
            </div>

            <div className="scorecard-body">
              <p><strong>Strongest Bull Point:</strong> {scorecard.strongestBullPoint}</p>
              <p><strong>Strongest Bear Point:</strong> {scorecard.strongestBearPoint}</p>
              <p><strong>Synthesis:</strong> {scorecard.synthesisSummary}</p>

              {scorecard.keyMetricsCited?.length > 0 && (
                <div>
                  <strong>Key Metrics Cited:</strong>
                  <ul>
                    {scorecard.keyMetricsCited.map((metric, index) => <li key={index}>{metric}</li>)}
                  </ul>
                </div>
              )}

              {scorecard.blindSpots?.length > 0 && (
                <div>
                  <strong>Blind Spots to Research:</strong>
                  <ul>
                    {scorecard.blindSpots.map((blindSpot, index) => <li key={index}>{blindSpot}</li>)}
                  </ul>
                </div>
              )}
            </div>

            <div className="export-actions">
              <button onClick={exportScorecardMarkdown}>Export Markdown (.md)</button>
              <button className="btn-secondary" onClick={exportScorecardJSON}>Export JSON</button>
            </div>
          </div>
        </div>
      )}

      {isGeneratingScorecard && <div className="scoring-indicator">Generating scorecard…</div>}

      <footer className="footer">
        <div className="mic-status">
          {isSpectator
            ? 'Spectator Mode active — AI panelists debating automatically'
            : '🎙️ Mic Live — Speak anytime to interrupt the panel'}
        </div>
        <div className="disclaimer">
          Simulation only for brainstorming. Market data may be delayed or incomplete. Not financial advice.
        </div>
      </footer>
    </div>
  );
}

```

## `client/src/App.css`

```css
* { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
body { margin: 0; background: #0f172a; color: #f8fafc; }

.app-container {
  display: flex;
  flex-direction: column;
  height: 100dvh;
  max-width: 600px;
  margin: 0 auto;
  padding: 14px;
}

.controls {
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: #1e293b;
  padding: 12px;
  border-radius: 12px;
}

.controls input[type="text"] {
  width: 100%;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid #334155;
  background: #0f172a;
  color: #fff;
  font-size: 15px;
}

.control-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}

.toggle-label {
  font-size: 13px;
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.btn-group { display: flex; gap: 6px; }

button {
  padding: 9px 14px;
  border: none;
  border-radius: 8px;
  font-weight: 600;
  font-size: 13px;
  cursor: pointer;
  background: #3b82f6;
  color: #fff;
}

button.btn-secondary {
  background: #334155;
  border: 1px solid #475569;
}

.ticker-strip {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  margin-top: 10px;
  padding-bottom: 4px;
}

.ticker-pill {
  background: rgba(59, 130, 246, 0.15);
  border: 1px solid #3b82f6;
  color: #93c5fd;
  padding: 6px 10px;
  border-radius: 999px;
  font-size: 12px;
  white-space: nowrap;
}

.stage {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin: 12px 0;
}

.card {
  background: #1e293b;
  padding: 12px;
  border-radius: 12px;
  text-align: center;
  border: 2px solid transparent;
  transition: 0.25s;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.card .avatar { font-size: 22px; }
.card span { font-size: 12px; color: #94a3b8; }
.card.active-bull { border-color: #22c55e; box-shadow: 0 0 16px rgba(34, 197, 94, 0.35); }
.card.active-bear { border-color: #ef4444; box-shadow: 0 0 16px rgba(239, 68, 68, 0.35); }

.transcript {
  flex: 1;
  overflow-y: auto;
  background: #1e293b;
  border-radius: 12px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.msg { padding: 8px 12px; border-radius: 8px; font-size: 14px; line-height: 1.4; }
.msg.BULL { background: rgba(34, 197, 94, 0.15); border-left: 3px solid #22c55e; }
.msg.BEAR { background: rgba(239, 68, 68, 0.15); border-left: 3px solid #ef4444; }
.msg.YOU { background: rgba(59, 130, 246, 0.15); border-left: 3px solid #3b82f6; }

/* Scorecard Modal */
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(2, 6, 23, 0.8);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 50;
}

.scorecard-modal {
  background: #1e293b;
  border: 1px solid #334155;
  border-radius: 14px;
  width: 100%;
  max-width: 500px;
  max-height: 85dvh;
  overflow-y: auto;
  padding: 16px;
}

.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}

.modal-header h3 { margin: 0; font-size: 18px; }
.close-btn { background: transparent; font-size: 16px; padding: 4px 8px; }

.score-bars {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-bottom: 14px;
}

.score-box {
  padding: 10px;
  border-radius: 10px;
  text-align: center;
  display: flex;
  flex-direction: column;
}

.score-box.bull { background: rgba(34, 197, 94, 0.15); border: 1px solid #22c55e; }
.score-box.bear { background: rgba(239, 68, 68, 0.15); border: 1px solid #ef4444; }
.score-box strong { font-size: 20px; margin-top: 2px; }

.scorecard-body { font-size: 13px; line-height: 1.5; color: #e2e8f0; }
.scorecard-body ul { padding-left: 18px; margin: 6px 0; }

.export-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-top: 16px;
}

.footer { text-align: center; padding-top: 10px; }
.mic-status { font-size: 13px; color: #94a3b8; }
.disclaimer { font-size: 11px; color: #64748b; margin-top: 4px; }
.turn-limit-control {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #cbd5e1;
  font-size: 12px;
  white-space: nowrap;
}

.turn-limit-control select {
  max-width: 104px;
  padding: 7px 8px;
  border-radius: 8px;
  border: 1px solid #475569;
  background: #0f172a;
  color: #f8fafc;
  font-size: 12px;
}

.turn-progress {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  color: #94a3b8;
  font-size: 11px;
}

.server-status {
  margin-top: 8px;
  border: 1px solid #475569;
  border-radius: 8px;
  padding: 7px 10px;
  color: #cbd5e1;
  background: rgba(51, 65, 85, 0.5);
  font-size: 12px;
}

.ticker-pill {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  border-radius: 12px;
  min-width: 220px;
}

.ticker-heading {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
}

.ticker-pill small {
  color: #fbbf24;
}

.scoring-indicator {
  padding: 8px;
  text-align: center;
  color: #93c5fd;
  font-size: 12px;
}

@media (max-width: 520px) {
  .control-row {
    align-items: flex-start;
    flex-wrap: wrap;
  }

  .btn-group {
    margin-left: auto;
  }

  .turn-progress {
    flex-wrap: wrap;
  }
}

```

## `package.json`

```json
{
  "name": "voice-ai-app",
  "version": "1.0.0",
  "main": "server.js",
  "scripts": {
    "start": "node server.js",
    "dev": "node --watch server.js",
    "build": "npm --prefix client run build",
    "client:dev": "npm --prefix client run dev",
    "check": "node --check server.js"
  },
  "keywords": [],
  "author": "",
  "license": "ISC",
  "description": "",
  "dependencies": {
    "@elevenlabs/elevenlabs-js": "^2.80.0",
    "@openai/agents-realtime": "^0.22.0",
    "dotenv": "^18.0.10",
    "express": "^5.3.0",
    "ws": "^8.23.1"
  }
}

```

## `.env.example`

```dotenv
# Required for OpenAI Live transcription, stock tool calls, and scorecards.
OPENAI_API_KEY=

# Optional: official OpenAI Live model and delegated Responses model.
OPENAI_LIVE_MODEL=gpt-live-1.1
OPENAI_RESPONSES_MODEL=gpt-5.6-luna
OPENAI_SCORECARD_MODEL=gpt-4o-mini

# Default number of panelist turns. 0 means unlimited.
DEFAULT_DEBATE_TURN_LIMIT=4
LIVE_TRANSCRIPT_DEBOUNCE_MS=1100

# Optional Inworld SimpleSendText endpoint(s) and API key.
# Configure the actual endpoint(s) from your Inworld workspace.
INWORLD_API_KEY=
INWORLD_TEXT_ENDPOINT=
INWORLD_BULL_ENDPOINT=
INWORLD_BEAR_ENDPOINT=

# Optional ElevenLabs text-to-speech key and voice IDs.
ELEVENLABS_API_KEY=
ELEVENLABS_BULL_VOICE_ID=pNInz6obpgDQGcFmaJgB
ELEVENLABS_BEAR_VOICE_ID=EXAVITQu4vr4xnSDxMaL

PORT=3000

```

## `.gitignore`

```gitignore
node_modules/
client/node_modules/
client/dist/
.env
*.log
.DS_Store

```

## `README.md`

```markdown
# Voice AI Investment Debate Arena

A React/Vite debate UI with a Node/Express WebSocket server, OpenAI Live speech transcription and delegated stock-metric tool calls, optional Inworld debate text generation, and optional ElevenLabs speech output.

## Setup

1. Use Node.js 20 or later (the server uses the built-in `fetch` API and `AbortSignal.timeout`).
2. Copy `.env.example` to `.env` and set `OPENAI_API_KEY`.
3. Install dependencies:

   ```bash
   npm install
   cd client && npm install
   ```

4. Build the client and start the server:

   ```bash
   cd client && npm run build
   cd ..
   npm start
   ```

5. Open `http://localhost:3000`.

For client development with hot reload, run `npm run dev` inside `client` and run `npm start` from the project root in a second terminal.

## Debate turn limit

The UI lets you choose 4, 6, 8, 10, 12, or unlimited panelist turns. A panelist turn is one Bull or Bear statement. Once the selected number of statements has finished playing, the debate stops and the scorecard is generated automatically.

The server-side default can be changed with `DEFAULT_DEBATE_TURN_LIMIT` in `.env`. Set it to `0` for unlimited turns. The value selected in the UI overrides the server default for that debate.

## Stock metrics

`get_stock_metrics` returns a recent quote, daily percentage change, 52-week high/low, trailing P/E (or forward P/E when trailing P/E is unavailable), revenue growth, and free cash flow. The fundamentals are requested from Yahoo Finance's quote summary endpoint; the quote comes from Yahoo Finance's chart endpoint.

Yahoo Finance endpoints are unofficial and can throttle requests or omit individual fields. Missing fundamentals are shown as `N/A`; do not treat missing values as zero. This integration is for experimentation, not investment advice.

## Optional providers

- Inworld: configure `INWORLD_API_KEY` and one or more `INWORLD_*_ENDPOINT` values using the endpoint(s) from your Inworld workspace. When no endpoint is configured, the server uses a deterministic fallback debate response.
- ElevenLabs: configure `ELEVENLABS_API_KEY`. Without it, text debate turns still work but audio is skipped.

## OpenAI Live WebSocket implementation

The server follows the current Live primary WebSocket lifecycle:

- Connect to `wss://api.openai.com/v1/live/sessions` with the server-side bearer key.
- Send `session.start` first and wait for `session.started` before forwarding input.
- Forward raw mono PCM16LE microphone chunks at 24 kHz using `session.input_audio.append` (base64 payload, no WAV header).
- Aggregate `session.input_transcript.delta` fragments with a short debounce because the Live API does not emit a transcript-done event for these fragments.
- Use Responses delegation for the `get_stock_metrics` function tool; return tool output with `response.item.create` and continue with `response.create`.
- Send `session.close` when the browser WebSocket disconnects.

Official references:

- https://developers.openai.com/api/docs/guides/voice-websockets
- https://developers.openai.com/api/reference/resources/live/primary-websocket

```
