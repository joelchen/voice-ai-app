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
