import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Clock,
  Cpu,
  Mic,
  MicOff,
  Play,
  Power,
  Radio,
  Send,
  Sparkles,
  Terminal,
  Volume2,
  Zap,
} from 'lucide-react';

const SAMPLE_PROMPTS = [
  {
    label: 'Order ORD-9042 (Pixel Buds Pro 2)',
    text: 'Can you check the shipping status of my Pixel Buds order ORD-9042?',
  },
  {
    label: 'Order ORD-1088 (Pixel Watch 4)',
    text: 'Where is my Pixel Watch order ORD-1088 right now?',
  },
  {
    label: 'Flight AI-173 Gate Lookup',
    text: 'Which gate is flight AI-173 to San Francisco boarding from?',
  },
];

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

function base64ToInt16Array(b64) {
  const binary = window.atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

export default function App() {
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [micActive, setMicActive] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [sessionMeta, setSessionMeta] = useState(null);
  const [errorBanner, setErrorBanner] = useState('');

  // Configuration state
  const [interimMode, setInterimMode] = useState('parallel_interim');
  const [sleepSeconds, setSleepSeconds] = useState(5.0);
  const [scheduling, setScheduling] = useState('WHEN_IDLE');
  const [voiceName, setVoiceName] = useState('Aoede');
  const [customPrompt, setCustomPrompt] = useState('');

  // Live flow state for current function-call cycle
  const [flowRun, setFlowRun] = useState({
    speechEndMs: null,
    speechSource: null,
    userTranscript: '',
    toolCall: null, // { call_id, name, args, rel_ms, latency_since_speech_end_ms }
    toolProgress: { elapsed_s: 0, total_s: 5, percent: 0, running: false },
    interimNoticeMs: null,
    interimAudioOnsetMs: null,
    interimTranscript: '',
    toolResponse: null, // { rel_ms, tool_wall_ms, scheduling, response }
    finalAudioOnsetMs: null,
    finalTranscript: '',
    speakingPhase: null, // 'interim' | 'post_tool_final' | 'assistant' | null
  });

  const [conversation, setConversation] = useState([]);
  const [eventLog, setEventLog] = useState([]);

  const wsRef = useRef(null);
  const captureCtxRef = useRef(null);
  const mediaStreamRef = useRef(null);
  const workletNodeRef = useRef(null);

  const playbackCtxRef = useRef(null);
  const nextPlayTimeRef = useRef(0);
  const activeSourcesRef = useRef([]);

  const pushLog = (badge, detail, relMs) => {
    setEventLog((prev) => [
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        badge,
        detail,
        relMs,
      },
      ...prev.slice(0, 79),
    ]);
  };

  const appendTurnChunk = (role, text, phase = null) => {
    if (!text) return;
    setConversation((prev) => {
      if (prev.length > 0) {
        const last = prev[prev.length - 1];
        if (last.role === role && last.phase === phase && !last.sealed) {
          const updated = [...prev];
          updated[updated.length - 1] = {
            ...last,
            text: last.text + text,
          };
          return updated;
        }
      }
      return [
        ...prev,
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role,
          phase,
          text,
          sealed: false,
        },
      ];
    });
  };

  const sealLastTurns = () => {
    setConversation((prev) =>
      prev.map((item) => (item.sealed ? item : { ...item, sealed: true }))
    );
  };

  const ensurePlaybackContext = () => {
    if (!playbackCtxRef.current || playbackCtxRef.current.state === 'closed') {
      playbackCtxRef.current = new (window.AudioContext || window.webkitAudioContext)({
        sampleRate: 24000,
      });
      nextPlayTimeRef.current = 0;
    }
    if (playbackCtxRef.current.state === 'suspended') {
      playbackCtxRef.current.resume();
    }
    return playbackCtxRef.current;
  };

  const flushPlayback = () => {
    for (const src of activeSourcesRef.current) {
      try {
        src.stop();
      } catch {
        // ignore stopped nodes
      }
    }
    activeSourcesRef.current = [];
    if (playbackCtxRef.current) {
      nextPlayTimeRef.current = playbackCtxRef.current.currentTime;
    }
    setFlowRun((prev) => ({ ...prev, speakingPhase: null }));
  };

  const enqueuePcm24k = (pcmB64, phase) => {
    const ctx = ensurePlaybackContext();
    const int16 = base64ToInt16Array(pcmB64);
    if (int16.length === 0) return;

    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768.0;
    }

    const audioBuffer = ctx.createBuffer(1, float32.length, 24000);
    audioBuffer.getChannelData(0).set(float32);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.02, nextPlayTimeRef.current);
    source.start(startAt);
    nextPlayTimeRef.current = startAt + audioBuffer.duration;

    activeSourcesRef.current.push(source);
    setFlowRun((prev) => ({ ...prev, speakingPhase: phase }));

    source.onended = () => {
      activeSourcesRef.current = activeSourcesRef.current.filter((s) => s !== source);
      if (activeSourcesRef.current.length === 0) {
        setFlowRun((prev) => ({ ...prev, speakingPhase: null }));
      }
    };
  };

  const stopMicrophone = (commitSpeech = false) => {
    if (commitSpeech && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'speech_end',
          source: 'mic_done_button',
        })
      );
    }
    if (workletNodeRef.current) {
      workletNodeRef.current.disconnect();
      workletNodeRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
    if (captureCtxRef.current) {
      captureCtxRef.current.close().catch(() => {});
      captureCtxRef.current = null;
    }
    setMicActive(false);
    setMicLevel(0);
  };

  const startMicrophone = async () => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      setErrorBanner('Connect to Gemini 3.8 Flash Live first before starting microphone.');
      return;
    }
    setErrorBanner('');
    ensurePlaybackContext();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      mediaStreamRef.current = stream;

      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      captureCtxRef.current = audioCtx;
      await audioCtx.audioWorklet.addModule('/pcm-capture-worklet.js');

      const source = audioCtx.createMediaStreamSource(stream);
      const workletNode = new AudioWorkletNode(audioCtx, 'pcm-capture-processor');
      workletNodeRef.current = workletNode;

      workletNode.port.onmessage = (evt) => {
        const { pcmBuffer, rms } = evt.data;
        setMicLevel(Math.min(1, rms * 6));
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({
              type: 'audio_chunk',
              pcm_b64: arrayBufferToBase64(pcmBuffer),
            })
          );
        }
      };

      source.connect(workletNode);
      setMicActive(true);
      pushLog('MIC_START', 'Streaming 16 kHz mono PCM to Gemini 3.8 Flash Live', null);
    } catch (err) {
      setErrorBanner(`Microphone access error: ${err.message || String(err)}`);
    }
  };

  const connectSession = () => {
    if (wsRef.current) {
      wsRef.current.close();
    }
    setConnecting(true);
    setErrorBanner('');
    ensurePlaybackContext();

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams({
      interim_mode: interimMode,
      sleep_seconds: String(sleepSeconds),
      scheduling,
      voice: voiceName,
      silence_ms: '500',
    });
    const wsUrl = `${proto}//${window.location.host}/ws/live?${params.toString()}`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      switch (msg.type) {
        case 'session_ready':
          setConnected(true);
          setConnecting(false);
          setSessionMeta(msg);
          pushLog(
            'CONNECTED',
            `model=${msg.model_id} | mode=${msg.interim_mode} | sleep=${msg.sleep_seconds}s | sched=${msg.scheduling}`,
            0
          );
          break;

        case 'user_speech_committed':
          sealLastTurns();
          setFlowRun({
            speechEndMs: msg.rel_ms,
            speechSource: msg.source,
            userTranscript: '',
            toolCall: null,
            toolProgress: { elapsed_s: 0, total_s: sleepSeconds, percent: 0, running: false },
            interimNoticeMs: null,
            interimAudioOnsetMs: null,
            interimTranscript: '',
            toolResponse: null,
            finalAudioOnsetMs: null,
            finalTranscript: '',
            speakingPhase: null,
          });
          pushLog('SPEECH_END', `Committed user speech (${msg.source})`, msg.rel_ms);
          break;

        case 'user_prompt_sent':
          sealLastTurns();
          appendTurnChunk('user', msg.text, 'prompt');
          sealLastTurns();
          setFlowRun({
            speechEndMs: msg.rel_ms,
            speechSource: 'sample_prompt',
            userTranscript: msg.text,
            toolCall: null,
            toolProgress: { elapsed_s: 0, total_s: sleepSeconds, percent: 0, running: false },
            interimNoticeMs: null,
            interimAudioOnsetMs: null,
            interimTranscript: '',
            toolResponse: null,
            finalAudioOnsetMs: null,
            finalTranscript: '',
            speakingPhase: null,
          });
          pushLog('USER_TURN', msg.text, msg.rel_ms);
          break;

        case 'input_transcription':
          appendTurnChunk('user', msg.text, 'mic');
          setFlowRun((prev) => ({
            ...prev,
            speechEndMs: prev.speechEndMs ?? msg.rel_ms,
            speechSource: prev.speechSource ?? 'server_vad',
            userTranscript: (prev.userTranscript + msg.text).trimStart(),
          }));
          if (msg.finished) {
            sealLastTurns();
          }
          pushLog('USER_ASR', msg.text, msg.rel_ms);
          break;

        case 'tool_call_triggered':
          sealLastTurns();
          setFlowRun((prev) => ({
            ...prev,
            speechEndMs: prev.speechEndMs ?? msg.rel_ms,
            toolCall: msg,
            toolProgress: {
              elapsed_s: 0,
              total_s: msg.sleep_seconds,
              percent: 0,
              running: true,
            },
            interimTranscript: '',
            toolResponse: null,
            finalAudioOnsetMs: null,
            finalTranscript: '',
          }));
          pushLog(
            'TOOL_CALL',
            `${msg.name}(${JSON.stringify(msg.args)}) [+${msg.latency_since_speech_end_ms ?? 0}ms after speech end] -> sleeping ${msg.sleep_seconds}s`,
            msg.rel_ms
          );
          break;

        case 'interim_notice_dispatched':
          setFlowRun((prev) => ({
            ...prev,
            interimNoticeMs: msg.rel_ms,
          }));
          pushLog('INTERIM_REQ', 'Parallel interim speech triggered while function sleeps', msg.rel_ms);
          break;

        case 'tool_call_progress':
          setFlowRun((prev) => ({
            ...prev,
            toolProgress: {
              elapsed_s: msg.elapsed_s,
              total_s: msg.total_s,
              percent: msg.percent,
              running: msg.percent < 100,
            },
          }));
          break;

        case 'audio_onset':
          setFlowRun((prev) => ({
            ...prev,
            interimAudioOnsetMs:
              msg.phase === 'interim' && prev.interimAudioOnsetMs === null
                ? msg.rel_ms
                : prev.interimAudioOnsetMs,
            finalAudioOnsetMs:
              msg.phase === 'post_tool_final' && prev.finalAudioOnsetMs === null
                ? msg.rel_ms
                : prev.finalAudioOnsetMs,
          }));
          pushLog(
            msg.phase === 'interim'
              ? 'INTERIM_AUDIO'
              : msg.phase === 'post_tool_final'
              ? 'FINAL_AUDIO'
              : 'MODEL_AUDIO',
            `First 24 kHz PCM chunk (${msg.chunk_bytes}B) | in_flight=[${(msg.in_flight_tools || []).join(', ')}]`,
            msg.rel_ms
          );
          break;

        case 'audio_chunk':
          enqueuePcm24k(msg.pcm_b64, msg.phase);
          break;

        case 'output_transcription':
          appendTurnChunk('model', msg.text, msg.phase);
          setFlowRun((prev) => ({
            ...prev,
            interimTranscript:
              msg.phase === 'interim'
                ? prev.interimTranscript + msg.text
                : prev.interimTranscript,
            finalTranscript:
              msg.phase === 'post_tool_final'
                ? prev.finalTranscript + msg.text
                : prev.finalTranscript,
          }));
          pushLog(
            msg.phase === 'interim'
              ? 'INTERIM_TEXT'
              : msg.phase === 'post_tool_final'
              ? 'FINAL_TEXT'
              : 'MODEL_TEXT',
            msg.text,
            msg.rel_ms
          );
          break;

        case 'tool_response_attached':
          sealLastTurns();
          setFlowRun((prev) => ({
            ...prev,
            toolProgress: {
              ...prev.toolProgress,
              elapsed_s: prev.toolProgress.total_s,
              percent: 100,
              running: false,
            },
            toolResponse: msg,
          }));
          pushLog(
            'TOOL_RESP',
            `Attached FunctionResponse (scheduling=${msg.scheduling}, wall=${msg.tool_wall_ms}ms): ${msg.response?.summary || ''}`,
            msg.rel_ms
          );
          break;

        case 'interrupted':
          flushPlayback();
          sealLastTurns();
          pushLog('INTERRUPTED', 'User barge-in interrupted model audio', msg.rel_ms);
          break;

        case 'turn_complete':
          sealLastTurns();
          pushLog(
            'TURN_DONE',
            `completed=${msg.completed_phase} -> next=${msg.next_phase}`,
            msg.rel_ms
          );
          break;

        case 'tool_call_duplicate_ignored':
          pushLog('DEDUP_GUARD', `Ignored duplicate in-flight tool call ${msg.name}`, msg.rel_ms);
          break;

        case 'error':
          setErrorBanner(msg.message || 'Unknown error');
          pushLog('ERROR', msg.message || 'Unknown error', msg.rel_ms);
          break;

        default:
          break;
      }
    };

    ws.onerror = () => {
      setConnecting(false);
      setErrorBanner('WebSocket connection error.');
    };

    ws.onclose = () => {
      stopMicrophone(false);
      flushPlayback();
      setConnected(false);
      setConnecting(false);
      pushLog('CLOSED', 'Live API session disconnected', null);
    };
  };

  const disconnectSession = () => {
    stopMicrophone(false);
    flushPlayback();
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setConnected(false);
  };

  const updateRuntimeParams = (nextSleep, nextSched) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'update_runtime_params',
          sleep_seconds: nextSleep,
          scheduling: nextSched,
        })
      );
    }
  };

  const sendPrompt = (text) => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      setErrorBanner('Connect to Gemini 3.8 Flash Live first.');
      return;
    }
    ensurePlaybackContext();
    flushPlayback();
    wsRef.current.send(JSON.stringify({ type: 'text_prompt', text }));
  };

  useEffect(() => {
    return () => {
      stopMicrophone(false);
      flushPlayback();
      if (wsRef.current) {
        wsRef.current.close();
      }
    };
  }, []);

  const deltaFmt = (targetMs, baseMs) => {
    if (targetMs == null || baseMs == null) return null;
    const d = Math.max(0, targetMs - baseMs);
    return `+${(d / 1000).toFixed(2)}s (${Math.round(d)}ms)`;
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-4 md:p-6">
      <div className="max-w-7xl mx-auto space-y-5">
        {/* Header */}
        <header className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-slate-900/90 border border-slate-800 rounded-2xl p-5 shadow-lg">
          <div className="space-y-1">
            <div className="flex items-center gap-2.5">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                <Radio className="w-3.5 h-3.5" />
                gemini-3.8-live (GA)
              </span>
              <span className="text-xs text-slate-400 font-mono">
                {sessionMeta
                  ? `Vertex AI • ${sessionMeta.location} • ${sessionMeta.auth_mode.toUpperCase()}`
                  : 'Vertex AI / Agent Platform • us-central1'}
              </span>
            </div>
            <h1 className="text-xl md:text-2xl font-bold tracking-tight text-white">
              Gemini 3.8 Flash Live: Parallel Interim Speech + Async Function Call Lab
            </h1>
            <p className="text-sm text-slate-400">
              Speak into your mic to trigger an immediate <code className="text-indigo-300">NON_BLOCKING</code>{' '}
              function call with a 5s sleep while Gemini informs you with a parallel interim spoken response, then
              attaches <code className="text-emerald-300">FunctionResponse</code> to speak the grounded result.
            </p>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {!connected ? (
              <button
                onClick={connectSession}
                disabled={connecting}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl font-semibold text-sm bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white shadow-md shadow-indigo-950/50 transition cursor-pointer"
              >
                <Power className="w-4 h-4" />
                {connecting ? 'Connecting...' : 'Connect Live Session'}
              </button>
            ) : (
              <button
                onClick={disconnectSession}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl font-semibold text-sm bg-rose-600 hover:bg-rose-500 text-white shadow-md transition cursor-pointer"
              >
                <Power className="w-4 h-4" />
                Disconnect
              </button>
            )}
          </div>
        </header>

        {errorBanner && (
          <div className="bg-rose-950/70 border border-rose-700/60 text-rose-200 px-4 py-3 rounded-xl text-sm">
            {errorBanner}
          </div>
        )}

        {/* Controls + Microphone Bar */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Voice Control Card */}
          <div className="lg:col-span-5 bg-slate-900/90 border border-slate-800 rounded-2xl p-5 flex flex-col justify-between space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-2">
                <Mic className="w-4 h-4 text-indigo-400" />
                1. Speak to Trigger Async Function Call
              </h2>
              {flowRun.speakingPhase && (
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${
                    flowRun.speakingPhase === 'interim'
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                      : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                  }`}
                >
                  <Volume2 className="w-3.5 h-3.5 animate-pulse" />
                  {flowRun.speakingPhase === 'interim'
                    ? 'Speaking Interim Update'
                    : 'Speaking Tool Result'}
                </span>
              )}
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
              {!micActive ? (
                <button
                  onClick={startMicrophone}
                  disabled={!connected}
                  className="flex-1 inline-flex items-center justify-center gap-2.5 px-5 py-4 rounded-xl font-semibold text-base bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white transition cursor-pointer"
                >
                  <Mic className="w-5 h-5" />
                  Start Speaking (16 kHz Mic)
                </button>
              ) : (
                <>
                  <button
                    onClick={() => stopMicrophone(true)}
                    className="flex-1 inline-flex items-center justify-center gap-2.5 px-5 py-4 rounded-xl font-semibold text-base bg-amber-500 hover:bg-amber-400 text-slate-950 transition cursor-pointer"
                  >
                    <Zap className="w-5 h-5" />
                    Done Speaking (Trigger Now)
                  </button>
                  <button
                    onClick={() => stopMicrophone(false)}
                    className="inline-flex items-center justify-center gap-2 px-4 py-4 rounded-xl font-medium text-sm bg-slate-800 hover:bg-slate-700 text-slate-200 transition cursor-pointer"
                    title="Mute without sending audio_stream_end"
                  >
                    <MicOff className="w-4 h-4" />
                  </button>
                </>
              )}
            </div>

            {/* Mic Level Meter */}
            <div className="space-y-1.5">
              <div className="flex justify-between text-xs text-slate-400">
                <span>
                  {micActive
                    ? 'Listening... pause 500ms for auto-VAD or click "Done Speaking" for instant commit'
                    : 'Try saying: "Check the status of my Pixel Buds order ORD-9042"'}
                </span>
                <span className="font-mono">{Math.round(micLevel * 100)}%</span>
              </div>
              <div className="h-2 w-full bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-emerald-400 transition-all duration-75"
                  style={{ width: `${Math.round(micLevel * 100)}%` }}
                />
              </div>
            </div>

            {/* Quick Test Utterances */}
            <div className="pt-2 border-t border-slate-800 space-y-2">
              <div className="text-xs font-medium text-slate-400">
                Or fire an instant test utterance (same Live WebSocket session):
              </div>
              <div className="flex flex-wrap gap-2">
                {SAMPLE_PROMPTS.map((sp) => (
                  <button
                    key={sp.label}
                    disabled={!connected}
                    onClick={() => sendPrompt(sp.text)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 border border-slate-700 transition cursor-pointer"
                  >
                    <Play className="w-3 h-3 text-indigo-400" />
                    {sp.label}
                  </button>
                ))}
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (customPrompt.trim()) {
                    sendPrompt(customPrompt.trim());
                    setCustomPrompt('');
                  }
                }}
                className="flex gap-2 pt-1"
              >
                <input
                  type="text"
                  value={customPrompt}
                  onChange={(e) => setCustomPrompt(e.target.value)}
                  disabled={!connected}
                  placeholder="Type a custom prompt to test..."
                  className="flex-1 bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="submit"
                  disabled={!connected || !customPrompt.trim()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  Send
                </button>
              </form>
            </div>
          </div>

          {/* Configuration & 4-Stage Parallel Timeline */}
          <div className="lg:col-span-7 bg-slate-900/90 border border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-2">
                <Activity className="w-4 h-4 text-amber-400" />
                2. Parallel Async Execution & Interim Response Timeline
              </h2>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <label className="flex items-center gap-1.5 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5">
                  <span className="text-slate-400">Mode:</span>
                  <select
                    value={interimMode}
                    disabled={connected}
                    onChange={(e) => setInterimMode(e.target.value)}
                    className="bg-transparent text-slate-100 font-medium focus:outline-none"
                    title="Disconnect to switch session system instruction mode"
                  >
                    <option value="parallel_interim" className="bg-slate-900">
                      Immediate Tool + Parallel Interim (Recommended)
                    </option>
                    <option value="native_single_turn" className="bg-slate-900">
                      Single-Turn Speech + Tool Call
                    </option>
                    <option value="ui_only_interim" className="bg-slate-900">
                      Immediate Tool + UI-Only Interim
                    </option>
                  </select>
                </label>

                <label className="flex items-center gap-1.5 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5">
                  <span className="text-slate-400">Tool Sleep:</span>
                  <select
                    value={sleepSeconds}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setSleepSeconds(val);
                      updateRuntimeParams(val, scheduling);
                    }}
                    className="bg-transparent text-amber-300 font-mono font-semibold focus:outline-none"
                  >
                    <option value={3} className="bg-slate-900">3.0s</option>
                    <option value={5} className="bg-slate-900">5.0s</option>
                    <option value={8} className="bg-slate-900">8.0s</option>
                    <option value={10} className="bg-slate-900">10.0s</option>
                  </select>
                </label>

                <label className="flex items-center gap-1.5 bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5">
                  <span className="text-slate-400">Scheduling:</span>
                  <select
                    value={scheduling}
                    onChange={(e) => {
                      const val = e.target.value;
                      setScheduling(val);
                      updateRuntimeParams(sleepSeconds, val);
                    }}
                    className="bg-transparent text-emerald-300 font-mono font-semibold focus:outline-none"
                  >
                    <option value="WHEN_IDLE" className="bg-slate-900">WHEN_IDLE</option>
                    <option value="INTERRUPT" className="bg-slate-900">INTERRUPT</option>
                    <option value="SILENT" className="bg-slate-900">SILENT</option>
                  </select>
                </label>
              </div>
            </div>

            {/* 4-Stage Pipeline Cards */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {/* Stage 1: User Speech End */}
              <div
                className={`rounded-xl p-3.5 border ${
                  flowRun.speechEndMs !== null
                    ? 'bg-slate-950/90 border-indigo-500/40'
                    : 'bg-slate-950/40 border-slate-800/80'
                }`}
              >
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="font-semibold text-indigo-300 flex items-center gap-1.5">
                    <Mic className="w-3.5 h-3.5" />
                    Stage 1 • User Speech Over
                  </span>
                  <span className="font-mono text-slate-400">
                    {flowRun.speechEndMs !== null ? 't = 0.00s' : 'Waiting'}
                  </span>
                </div>
                <p className="text-xs text-slate-300 line-clamp-2 min-h-[2rem]">
                  {flowRun.userTranscript
                    ? `"${flowRun.userTranscript}"`
                    : 'Waiting for user speech or test prompt...'}
                </p>
              </div>

              {/* Stage 2: Immediate Function Call + 5s Sleep */}
              <div
                className={`rounded-xl p-3.5 border ${
                  flowRun.toolCall
                    ? 'bg-slate-950/90 border-amber-500/50'
                    : 'bg-slate-950/40 border-slate-800/80'
                }`}
              >
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="font-semibold text-amber-300 flex items-center gap-1.5">
                    <Cpu className="w-3.5 h-3.5" />
                    Stage 2 • Async Function Call ({sleepSeconds}s Sleep)
                  </span>
                  <span className="font-mono text-amber-300">
                    {flowRun.toolCall
                      ? deltaFmt(flowRun.toolCall.rel_ms, flowRun.speechEndMs)
                      : 'Idle'}
                  </span>
                </div>
                {flowRun.toolCall ? (
                  <div className="space-y-1.5">
                    <div className="text-xs font-mono text-slate-200 truncate">
                      {flowRun.toolCall.name}({JSON.stringify(flowRun.toolCall.args)})
                    </div>
                    <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all duration-300 ${
                          flowRun.toolProgress.running ? 'bg-amber-400' : 'bg-emerald-400'
                        }`}
                        style={{ width: `${flowRun.toolProgress.percent}%` }}
                      />
                    </div>
                    <div className="flex justify-between text-[11px] font-mono text-slate-400">
                      <span>
                        {flowRun.toolProgress.running
                          ? `Executing async sleep... ${flowRun.toolProgress.elapsed_s}s / ${flowRun.toolProgress.total_s}s`
                          : `Completed (${flowRun.toolProgress.total_s}s)`}
                      </span>
                      <span>{flowRun.toolProgress.percent}%</span>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-slate-500 min-h-[2rem]">
                    Triggers immediately after user speech finishes without blocking WebSocket loop.
                  </p>
                )}
              </div>

              {/* Stage 3: Parallel Interim Spoken Response */}
              <div
                className={`rounded-xl p-3.5 border ${
                  flowRun.interimAudioOnsetMs !== null || flowRun.interimTranscript
                    ? 'bg-slate-950/90 border-sky-500/50'
                    : 'bg-slate-950/40 border-slate-800/80'
                }`}
              >
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="font-semibold text-sky-300 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5" />
                    Stage 3 • Parallel Interim Response
                  </span>
                  <span className="font-mono text-sky-300">
                    {flowRun.interimAudioOnsetMs !== null
                      ? deltaFmt(flowRun.interimAudioOnsetMs, flowRun.speechEndMs)
                      : 'Pending'}
                  </span>
                </div>
                <p className="text-xs text-slate-200 min-h-[2.25rem]">
                  {flowRun.interimTranscript
                    ? `"${flowRun.interimTranscript.trim()}"`
                    : flowRun.toolProgress.running && interimMode === 'ui_only_interim'
                    ? 'Checking live status in the background (UI-only interim mode)...'
                    : 'Spoken in parallel while the 5s function sleep is still running.'}
                </p>
              </div>

              {/* Stage 4: FunctionResponse Attached -> Final Model Speech */}
              <div
                className={`rounded-xl p-3.5 border ${
                  flowRun.toolResponse
                    ? 'bg-slate-950/90 border-emerald-500/50'
                    : 'bg-slate-950/40 border-slate-800/80'
                }`}
              >
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="font-semibold text-emerald-300 flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Stage 4 • Context Attach & Final Speech
                  </span>
                  <span className="font-mono text-emerald-300">
                    {flowRun.finalAudioOnsetMs !== null
                      ? deltaFmt(flowRun.finalAudioOnsetMs, flowRun.speechEndMs)
                      : flowRun.toolResponse
                      ? deltaFmt(flowRun.toolResponse.rel_ms, flowRun.speechEndMs)
                      : 'Pending'}
                  </span>
                </div>
                <p className="text-xs text-slate-200 min-h-[2.25rem]">
                  {flowRun.finalTranscript
                    ? `"${flowRun.finalTranscript.trim()}"`
                    : flowRun.toolResponse
                    ? `FunctionResponse (${flowRun.toolResponse.scheduling}) attached to context...`
                    : 'Attaches FunctionResponse after 5s sleep so Gemini speaks the result.'}
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Bottom Split: Live Transcript + Precision Wire Event Log */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Conversation Stream */}
          <div className="lg:col-span-6 bg-slate-900/90 border border-slate-800 rounded-2xl p-5 flex flex-col h-[400px]">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-2">
                <Volume2 className="w-4 h-4 text-emerald-400" />
                Live Spoken Conversation Transcript
              </h3>
              <button
                onClick={() => setConversation([])}
                className="text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                Clear
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-3 pr-1">
              {conversation.length === 0 ? (
                <div className="h-full flex items-center justify-center text-sm text-slate-500 text-center px-6">
                  Connect the session and speak into your microphone (or click a sample utterance) to observe
                  the interim speech and grounded function response.
                </div>
              ) : (
                conversation.map((turn) => (
                  <div
                    key={turn.id}
                    className={`flex flex-col ${
                      turn.role === 'user' ? 'items-end' : 'items-start'
                    }`}
                  >
                    <div className="flex items-center gap-2 mb-1 text-[11px] text-slate-400">
                      <span>{turn.role === 'user' ? 'You' : 'Gemini 3.8 Live'}</span>
                      {turn.phase === 'interim' && (
                        <span className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 font-medium">
                          Parallel Interim Response
                        </span>
                      )}
                      {turn.phase === 'post_tool_final' && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-medium">
                          Grounded Function Response
                        </span>
                      )}
                    </div>
                    <div
                      className={`max-w-[88%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
                        turn.role === 'user'
                          ? 'bg-indigo-600 text-white'
                          : turn.phase === 'interim'
                          ? 'bg-sky-950/70 border border-sky-700/50 text-sky-100'
                          : turn.phase === 'post_tool_final'
                          ? 'bg-emerald-950/70 border border-emerald-700/50 text-emerald-100'
                          : 'bg-slate-800 text-slate-100'
                      }`}
                    >
                      {turn.text}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Millisecond Wire Telemetry Log */}
          <div className="lg:col-span-6 bg-slate-900/90 border border-slate-800 rounded-2xl p-5 flex flex-col h-[400px]">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-2">
                <Terminal className="w-4 h-4 text-indigo-400" />
                Wire Event & Millisecond Latency Log
              </h3>
              <button
                onClick={() => setEventLog([])}
                className="text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                Clear
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-1.5 font-mono text-xs pr-1">
              {eventLog.length === 0 ? (
                <div className="h-full flex items-center justify-center text-slate-500 font-sans text-sm">
                  Real-time WebSocket frames (`tool_call`, interim onset, 5s sleep, `tool_response`) appear here.
                </div>
              ) : (
                eventLog.map((ev) => (
                  <div
                    key={ev.id}
                    className="flex items-start gap-2.5 bg-slate-950/80 border border-slate-800/80 rounded-lg px-2.5 py-1.5"
                  >
                    <span className="text-slate-500 shrink-0 w-16 text-right">
                      {ev.relMs != null ? `+${(ev.relMs / 1000).toFixed(2)}s` : '--:--'}
                    </span>
                    <span
                      className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-bold ${
                        ev.badge === 'TOOL_CALL'
                          ? 'bg-amber-500/20 text-amber-300'
                          : ev.badge.startsWith('INTERIM')
                          ? 'bg-sky-500/20 text-sky-300'
                          : ev.badge === 'TOOL_RESP' || ev.badge.startsWith('FINAL')
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : ev.badge === 'ERROR'
                          ? 'bg-rose-500/20 text-rose-300'
                          : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      {ev.badge}
                    </span>
                    <span className="text-slate-300 break-words">{ev.detail}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
