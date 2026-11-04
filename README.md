# Gemini 3.8 Flash Live: Parallel Interim Speech & Asynchronous Function Calling Lab

A full-stack React + FastAPI WebSocket reference implementation for **Gemini 3.8 Flash Live (`gemini-3.8-live`)** on Google Cloud Vertex AI / Gemini Enterprise Agent Platform.

This repository demonstrates and benchmarks how to trigger an **immediate `NON_BLOCKING` function call** as soon as user speech ends (~270ms), speak a **natural interim response in parallel** while a slow backend tool executes (simulated with a 5-second sleep), and attach the **`FunctionResponse`** back into the live session context so the model vocalizes the grounded answer without dead air.

---

## Why Interim Speech + Async Function Calling Needs Careful Orchestration

In real-time voice applications, external API lookups (warehouse order tracking, flight status, CRM queries, or database searches) frequently take 2 to 8 seconds. Leaving the audio stream silent during that window causes users to say *"Hello?"* or *"Are you still there?"*, interrupting the turn and re-triggering duplicate tool calls.

When building on **`gemini-3.8-live`**, naive single-turn prompting runs into two fundamental token-generation behaviors:

* **Behavior 1 (Speech-First Single Turn Delays Tool Start)**:
  * If your system instruction asks the model to *"speak a brief filler sentence and call the tool in the same turn"*, the model generates ~3.5s to 4.5s of spoken audio tokens **before** emitting the `tool_call` frame.
  * As a result, a 5-second backend tool does not even start executing until `t ≈ +4.7s` and finishes at `t ≈ +9.7s`, nearly doubling end-to-end latency.
* **Behavior 2 (Tool-First Single Turn Closes the Turn Immediately)**:
  * Conversely, if you instruct the model to emit the `function_call` token **before** speaking any words, emitting the `function_call` immediately terminates that model generation turn (`turn_complete: true` at `t ≈ +0.27s` to `+0.37s`) with **zero spoken interim audio**, leaving 5 seconds of dead silence until `FunctionResponse` returns.
* **Behavior 3 (Unguarded Mid-Tool Client Prompts Risk Duplicate Calls)**:
  * Sending an unguarded user prompt into the Live session while a `NON_BLOCKING` tool call is pending can cause the model to re-invoke the same tool unless the prompt explicitly scopes the turn to an interim status update and the backend deduplicates in-flight tool names.

---

## Core Architecture: How Immediate Async Tool Call + Parallel Interim Speech Works

The default **`parallel_interim`** architecture in this repo achieves **both** immediate backend tool execution (~270ms after speech end) **and** concurrent spoken interim feedback during the 5-second tool window.

```text
User Microphone (16 kHz PCM)          FastAPI Backend Bridge                   Gemini 3.8 Flash Live (gemini-3.8-live)
============================          ======================                   =======================================
1. User finishes speaking  ---------> Forward 16 kHz PCM chunks -------------> Server VAD (500ms) or audio_stream_end
   (t = 0.00s)                        (or Hybrid audio_stream_end=True)
                                                                               Model emits NON_BLOCKING tool_call ONLY
                                      <--------------------------------------- tool_call: lookup_order_status(ORD-9042)
                                      (t ≈ +0.27s)                             + turn_complete (no pre-tool delay)

                                      +--[Branch A: Background Async Task]---+
                                      | asyncio.create_task(run_tool())      |
                                      | Guarded by in_flight_calls map       |
                                      | Sleeps 5.0s (t = +0.27s -> +5.27s)   |
                                      +--------------------------------------+

                                      +--[Branch B: Parallel Interim Turn]---+
                                      | session.send_realtime_input(text=    |
                                      |   "[SYSTEM_INTERIM_NOTICE] ...")     |---> Generates 1-sentence spoken interim
                                      +--------------------------------------+     ("Let me check on that order right now...")
   Plays 24 kHz interim   <---------- Streams 24 kHz PCM audio chunks <----------- (t ≈ +0.70s -> +3.60s, IN PARALLEL
   speech in browser!                 (phase = "interim")                           with the 5.0s backend sleep!)

                                      [5.0s Backend Tool Finishes @ +5.27s]
                                      session.send_tool_response(
                                        FunctionResponse(
                                          id=call_id,
                                          name="lookup_order_status",
                                          scheduling=WHEN_IDLE,
                                          response={status, stage, eta, ...}
                                        )
                                      ) -------------------------------------> Attaches FunctionResponse to model context
                                                                               and triggers grounded response turn

   Plays 24 kHz final     <---------- Streams 24 kHz PCM audio chunks <------- Speaks grounded order status & ETA
   grounded answer!                   (phase = "post_tool_final")              (t ≈ +5.76s -> +10.6s)
```

### The Four Core Mechanics Under the Hood

1. **Declaring Tools as `Behavior.NON_BLOCKING` (`backend/tools.py`)**:
   * Each `types.FunctionDeclaration` sets `behavior=types.Behavior.NON_BLOCKING`.
   * Unlike `BLOCKING` tools (which freeze model generation until `FunctionResponse` returns and cancel the call if the user speaks), `NON_BLOCKING` keeps the bidirectional session alive so Gemini can speak an interim update or answer unrelated side questions while your backend task runs.

2. **Non-Blocking Event-Loop Dispatch (`asyncio.create_task` in `backend/app.py`)**:
   * A critical rule in `google-genai` Live sessions is **never `await` a slow tool directly inside `async for msg in session.receive():`**. Doing so halts WebSocket frame reads for 5 seconds and starves audio playback.
   * Instead, `receive_from_gemini()` spawns `asyncio.create_task(run_async_function_call(fc))` and immediately resumes reading incoming audio and transcription frames.

3. **Guarded Parallel Interim Trigger (`[SYSTEM_INTERIM_NOTICE]` + `in_flight_calls`)**:
   * `build_system_instruction("parallel_interim")` establishes a strict 3-part contract:
     * **Step 1**: On user order/flight queries, emit `lookup_order_status` or `check_flight_gate` immediately with zero pre-speech tokens.
     * **Step 2**: When `[SYSTEM_INTERIM_NOTICE]` arrives, **never** invoke a tool; speak a warm 1-sentence interim update while the background tool executes.
     * **Step 3**: Once `FunctionResponse` arrives, vocalize the exact status, hub or gate, and ETA without fabricating details beforehand.
   * On the server, `in_flight_calls` tracks active tool executions by function name and drops any accidental duplicate invocation while the 5-second task is running.

4. **Context Attachment & `FunctionResponseScheduling` (`WHEN_IDLE`, `INTERRUPT`, `SILENT`)**:
   * When the 5-second sleep finishes, `session.send_tool_response(...)` attaches a `types.FunctionResponse` matching `id=call.id` and `name=call.name`:
     * `WHEN_IDLE` (recommended default): If the model is still finishing its interim sentence or the user is speaking, waits for the active turn to finish cleanly before speaking the grounded tool result.
     * `INTERRUPT`: Immediately interrupts active model output to announce the tool result (if the user is currently speaking, `gemini-3.8-live` waits for the user to finish speaking before playing).
     * `SILENT`: Attaches the `FunctionResponse` payload into the model's conversation context silently without triggering immediate speech, making the result available for subsequent user turns.
   * Every tool payload includes informative status metadata (`status: "success"`, `retryable: False`, and structured fields) following Gemini 3.8 Live best practices to prevent redundant parameter-sweeping retries.

---

## Audio Pipeline Details

* **Browser Capture (`public/pcm-capture-worklet.js`)**:
  * Uses the Web Audio API `AudioWorkletProcessor` off the main UI thread to capture microphone audio (`echoCancellation`, `noiseSuppression`, `autoGainControl`), downsample from the host sample rate (44.1 kHz / 48 kHz) to **16,000 Hz**, convert `Float32` samples to Little-Endian `Int16` mono PCM (`audio/pcm;rate=16000`), and stream 32ms (512-sample) chunks over `/ws/live`.
* **End-of-Speech Detection (Auto Server VAD + Hybrid Instant Commit)**:
  * **Auto Server VAD**: Configured via `AutomaticActivityDetection` (`silence_duration_ms=500`, `prefix_padding_ms=250`).
  * **Instant Commit (`Done Speaking` button)**: Sends `session.send_realtime_input(audio_stream_end=True)` immediately so you can test zero-VAD-wait tool triggering.
* **Gapless 24 kHz Playback & Barge-In Flushing (`src/App.jsx`)**:
  * Decodes incoming **24,000 Hz** 16-bit mono PCM chunks, tags them visually by phase (`interim` vs `post_tool_final`), schedules gapless `AudioBufferSourceNode` playback against `AudioContext.currentTime`, and flushes queued buffers immediately on `server_content.interrupted`.

---

## Compare All Three Modes Live in the UI

The React dashboard includes a mode selector so you can directly observe and measure the difference on the millisecond timeline:

* **`Immediate Tool + Parallel Interim (Recommended)` (`parallel_interim`)**:
  * Fires `tool_call` at ~270ms, starts the 5.0s countdown immediately, and speaks the interim response in parallel (~700ms onset) while the 5.0s sleep is running.
* **`Single-Turn Speech + Tool Call` (`native_single_turn`)**:
  * Demonstrates Behavior 1: the model speaks its interim sentence first and emits `tool_call` at the end of speaking (~4s+ later).
* **`Immediate Tool + UI-Only Interim` (`ui_only_interim`)**:
  * Fires `tool_call` immediately at ~270ms, displays a visual interim status bar during the 5.0s sleep without spoken filler, and speaks once `FunctionResponse` attaches.

---

## Project Structure

```text
.
├── backend/
│   ├── app.py                     # FastAPI WebSocket bridge to Vertex AI gemini-3.8-live
│   └── tools.py                   # NON_BLOCKING tool declarations & 5s async simulated handlers
├── public/
│   └── pcm-capture-worklet.js     # Off-main-thread 16 kHz Int16 PCM microphone AudioWorklet
├── src/
│   ├── App.jsx                    # React UI: mic controls, 4-stage parallel timeline, wire log
│   ├── index.css                  # Tailwind CSS v4 entry
│   └── main.jsx                   # React root mount
├── tests/
│   └── test_async_fc.py           # Unit & live end-to-end WebSocket tests
├── .env.example                   # Environment variable template (no secrets)
├── package.json                   # React 19 + Vite 6 + Tailwind v4 + Lucide icons
├── requirements.txt               # Python dependencies (google-genai, fastapi, uvicorn)
├── run_server.sh                  # Production server launcher
└── vite.config.js                 # Vite dev server + /ws and /api proxy config
```

---

## Getting Started

### 1. Prerequisites

* **Python 3.11+** and **Node.js 20+**
* A Google Cloud project with the **Vertex AI API** enabled and access to `gemini-3.8-live` in `us-central1`
* Google Cloud CLI (`gcloud`) authenticated via short-lived Application Default Credentials (no static API keys or service-account JSON key files required):

```bash
gcloud auth application-default login
export GOOGLE_CLOUD_PROJECT="your-gcp-project-id"
export GOOGLE_CLOUD_LOCATION="us-central1"
```

Alternatively, copy `.env.example` to `.env` (which is gitignored) and set `GOOGLE_CLOUD_PROJECT`.

### 2. Install Dependencies & Build Frontend

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

npm install
npm run build
```

### 3. Run the Application

```bash
chmod +x run_server.sh
./run_server.sh
```

Open `http://localhost:8089` in Chrome (using headphones is recommended so speaker audio does not feed back into your microphone):

1. Click **Connect Live Session**.
2. Click **Start Speaking (16 kHz Mic)** and ask: *"Can you check the status of my Pixel Buds order ORD-9042?"* (or *"Which gate is flight AI-173 to San Francisco boarding from?"*).
3. Pause briefly for automatic VAD or click **Done Speaking (Trigger Now)** to watch:
   * **Stage 1**: User speech committed (`t = 0.00s`)
   * **Stage 2**: `lookup_order_status` triggered (~0.27s) with a live 5.0s progress bar
   * **Stage 3**: Gemini speaking the interim update in parallel while Stage 2 is still sleeping
   * **Stage 4**: `FunctionResponse` (`WHEN_IDLE`) attached at ~5.27s and Gemini speaking the grounded delivery status and ETA

### 4. Development Mode (Hot Reload)

Run the FastAPI backend in one terminal on port `8089` and Vite in a second terminal on port `5179`:

```bash
# Terminal 1
./run_server.sh

# Terminal 2
npm run dev
```

### 5. Run Tests

```bash
PYTHONPATH=. pytest tests/test_async_fc.py -v
```
