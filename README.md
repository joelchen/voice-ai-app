# Voice AI Investment Debate Arena

- **Live Demo:** [AI Investment Debate Arena on Lovable](https://investmentdebate.lovable.app)
- **Architecture & Presentation:** [Voice AI Investment Debate Architecture](https://claude.ai/artifact/3jC3UKgpMbt2UobEVoqJJ6)

A React/Vite debate UI with a Node/Express WebSocket server, OpenAI Live speech transcription and delegated stock-metric tool calls, optional Inworld debate text generation, and optional Inworld speech output.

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

- Inworld text: configure `INWORLD_API_KEY` (and optionally `INWORLD_*_ENDPOINT` / `INWORLD_*_MODEL` values). When Inworld is not configured or a request fails, the server uses a deterministic fallback debate response.
- Inworld speech: uses the same `INWORLD_API_KEY` (the key needs TTS access) and the streaming endpoint `POST /tts/v1/voice:stream`. Choose the model with `INWORLD_TTS_MODEL` (`inworld-tts-2-flash` for lowest latency, `inworld-tts-2` for highest quality) and the speaker voices with `INWORLD_BULL_VOICE_ID` and `INWORLD_BEAR_VOICE_ID`. Without `INWORLD_API_KEY`, text debate turns still work but audio is skipped.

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
