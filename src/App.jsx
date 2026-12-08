import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Cpu,
  Globe,
  Mic,
  MicOff,
  Moon,
  Plane,
  Play,
  Power,
  Radio,
  Send,
  Sparkles,
  Sun,
  Terminal,
  Volume2,
  Zap,
} from 'lucide-react';
import { UI_COPY } from './i18n';

const VOICE_OPTIONS = ['Aoede', 'Kore', 'Puck', 'Charon', 'Fenrir'];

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
  const [lang, setLang] = useState('zh');
  const t = UI_COPY[lang];
  const [theme, setTheme] = useState(() => {
    try {
      const param = new URLSearchParams(window.location.search).get('theme');
      if (param === 'light' || param === 'dark') return param;
      const saved = window.localStorage.getItem('trip_demo_theme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      // ignore storage access issues
    }
    return 'light';
  });

  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [micActive, setMicActive] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [sessionMeta, setSessionMeta] = useState(null);
  const [errorBanner, setErrorBanner] = useState('');

  // Configuration state
  const [modelId, setModelId] = useState('gemini-3.8-live');
  const [thinkingLevel, setThinkingLevel] = useState('MINIMAL');
  const [gemini4Enabled, setGemini4Enabled] = useState(true);
  const [interimMode, setInterimMode] = useState('parallel_interim');
  const [sleepSeconds, setSleepSeconds] = useState(5.0);
  const [scheduling, setScheduling] = useState('WHEN_IDLE');
  const [voiceName, setVoiceName] = useState('Aoede');
  const [customPrompt, setCustomPrompt] = useState('');

  const isGemini4 = modelId === 'gemini-4-live';
  const isThinkingMode = isGemini4 && thinkingLevel !== 'MINIMAL';

  // Live flow state for current function-call cycle
  const [flowRun, setFlowRun] = useState({
    speechEndMs: null,
    speechSource: null,
    userTranscript: '',
    preToolAudioOnsetMs: null,
    preToolTranscript: '',
    toolCall: null,
    toolProgress: { elapsed_s: 0, total_s: 5, percent: 0, running: false },
    interimNoticeMs: null,
    interimAudioOnsetMs: null,
    interimTranscript: '',
    toolResponse: null,
    finalAudioOnsetMs: null,
    finalTranscript: '',
    speakingPhase: null,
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

  useEffect(() => {
    document.title = t.pageTitle;
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  }, [lang, t.pageTitle]);

  useEffect(() => {
    const isDark = theme === 'dark';
    document.documentElement.classList.toggle('dark', isDark);
    document.documentElement.style.colorScheme = theme;
    try {
      window.localStorage.setItem('trip_demo_theme', theme);
    } catch {
      // ignore storage access issues
    }
  }, [theme]);

  useEffect(() => {
    fetch('/api/health')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const g4 = data?.available_models?.find((m) => m.id === 'gemini-4-live');
        if (g4 && typeof g4.enabled === 'boolean') {
          setGemini4Enabled(g4.enabled);
        }
      })
      .catch(() => {});
  }, []);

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
      mediaStreamRef.current.getTracks().forEach((tr) => tr.stop());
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
      setErrorBanner(t.errConnectFirstMic);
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
      pushLog('MIC_START', `Streaming 16 kHz mono PCM to ${modelId}`, null);
    } catch (err) {
      setErrorBanner(`${t.errMicAccess}${err.message || String(err)}`);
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
      model: modelId,
      interim_mode: interimMode,
      sleep_seconds: String(sleepSeconds),
      scheduling,
      voice: voiceName,
      silence_ms: '500',
      lang,
    });
    if (modelId === 'gemini-4-live') {
      params.set('thinking_level', thinkingLevel);
    }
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
            `model=${msg.model_id}${msg.thinking_level ? ` (thinking=${msg.thinking_level})` : ''} | mode=${msg.interim_mode} | sleep=${msg.sleep_seconds}s | sched=${msg.scheduling} | voice=${msg.voice_name}`,
            0
          );
          break;

        case 'user_speech_committed':
          sealLastTurns();
          setFlowRun({
            speechEndMs: msg.rel_ms,
            speechSource: msg.source,
            userTranscript: '',
            preToolAudioOnsetMs: null,
            preToolTranscript: '',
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
            preToolAudioOnsetMs: null,
            preToolTranscript: '',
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
            // In native thinking / single-turn mode, promote any pre-tool conversational filler to Stage 3.
            interimAudioOnsetMs: prev.interimAudioOnsetMs ?? prev.preToolAudioOnsetMs,
            interimTranscript: prev.interimTranscript || prev.preToolTranscript,
            toolResponse: null,
            finalAudioOnsetMs: null,
            finalTranscript: '',
          }));
          pushLog(
            'TOOL_CALL',
            `${msg.name}(${JSON.stringify(msg.args)}) [+${msg.latency_since_speech_end_ms ?? 0}ms] -> sleep ${msg.sleep_seconds}s`,
            msg.rel_ms
          );
          break;

        case 'interim_notice_dispatched':
          setFlowRun((prev) => ({
            ...prev,
            interimNoticeMs: msg.rel_ms,
          }));
          pushLog('INTERIM_REQ', 'Parallel interim speech triggered while async booking lookup runs', msg.rel_ms);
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
            preToolAudioOnsetMs:
              msg.phase === 'assistant' && !prev.toolCall && prev.preToolAudioOnsetMs === null
                ? msg.rel_ms
                : prev.preToolAudioOnsetMs,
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
            preToolTranscript:
              msg.phase === 'assistant' && !prev.toolCall
                ? prev.preToolTranscript + msg.text
                : prev.preToolTranscript,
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
            `FunctionResponse (${msg.scheduling}, ${msg.tool_wall_ms}ms): ${
              lang === 'en' ? msg.response?.summary_en || msg.response?.summary || '' : msg.response?.summary_zh || msg.response?.summary || ''
            }`,
            msg.rel_ms
          );
          break;

        case 'interrupted':
          flushPlayback();
          sealLastTurns();
          pushLog('INTERRUPTED', 'Caller barge-in interrupted model audio', msg.rel_ms);
          break;

        case 'turn_complete':
          sealLastTurns();
          pushLog(
            'TURN_DONE',
            `completed=${msg.completed_phase} -> next=${msg.next_phase}${msg.interaction_status ? ` | status=${msg.interaction_status}` : ''}`,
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
      setErrorBanner(t.errWs);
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

  const updateRuntimeParams = (nextSleep, nextSched, nextLang = lang) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'update_runtime_params',
          sleep_seconds: nextSleep,
          scheduling: nextSched,
          lang: nextLang,
        })
      );
    }
  };

  const switchLanguage = (nextLang) => {
    setLang(nextLang);
    updateRuntimeParams(sleepSeconds, scheduling, nextLang);
  };

  const sendPrompt = (text) => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      setErrorBanner(t.errConnectFirstPrompt);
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
    <div className="min-h-screen bg-gradient-to-b from-slate-50 via-sky-50/40 to-slate-100 text-slate-900 dark:from-slate-950 dark:via-slate-950 dark:to-slate-950 dark:text-slate-100 p-4 md:p-6 transition-colors">
      <div className="max-w-7xl mx-auto space-y-5">
        {/* Header */}
        <header className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-white/95 dark:bg-slate-900/90 border border-slate-200/90 dark:border-slate-800 rounded-2xl p-5 shadow-sm shadow-slate-200/70 dark:shadow-lg dark:shadow-black/40">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border ${
                  isGemini4
                    ? 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-500/15 dark:text-violet-300 dark:border-violet-500/35'
                    : 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30'
                }`}
              >
                <Radio className="w-3.5 h-3.5" />
                {isGemini4 ? t.badgeModel4 : t.badgeModel38}
              </span>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-sky-50 text-sky-700 border border-sky-200 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/30">
                <Plane className="w-3.5 h-3.5" />
                {t.badgeScenario}
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                {sessionMeta
                  ? `${sessionMeta.model_id === 'gemini-4-live' ? t.subtitlePrefixGeminiApi : t.subtitlePrefixVertex}${sessionMeta.location} • ${sessionMeta.auth_mode.toUpperCase()}`
                  : isGemini4
                  ? `${t.subtitlePrefixGeminiApi}v1beta`
                  : `${t.subtitlePrefixVertex}us-central1`}
              </span>
            </div>
            <h1 className="text-xl md:text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              {t.title}
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed max-w-4xl">
              {t.subtitle}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {/* Light / Dark Theme Toggle */}
            <div
              className="inline-flex items-center bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl p-1 text-xs font-semibold"
              role="group"
              aria-label={t.themeAria}
            >
              <button
                type="button"
                onClick={() => setTheme('light')}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg transition cursor-pointer ${
                  theme === 'light'
                    ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200/80'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Sun className="w-3.5 h-3.5 text-amber-500" />
                {t.themeLight}
              </button>
              <button
                type="button"
                onClick={() => setTheme('dark')}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg transition cursor-pointer ${
                  theme === 'dark'
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Moon className="w-3.5 h-3.5" />
                {t.themeDark}
              </button>
            </div>

            {/* Bilingual Toggle */}
            <div
              className="inline-flex items-center bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-xl p-1 text-xs font-semibold"
              role="group"
              aria-label="Language switcher"
            >
              <Globe className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 mx-1.5" />
              <button
                type="button"
                onClick={() => switchLanguage('zh')}
                className={`px-2.5 py-1.5 rounded-lg transition cursor-pointer ${
                  lang === 'zh'
                    ? 'bg-blue-600 dark:bg-indigo-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                中文
              </button>
              <button
                type="button"
                onClick={() => switchLanguage('en')}
                className={`px-2.5 py-1.5 rounded-lg transition cursor-pointer ${
                  lang === 'en'
                    ? 'bg-blue-600 dark:bg-indigo-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                EN
              </button>
            </div>

            {!connected ? (
              <button
                onClick={connectSession}
                disabled={connecting}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl font-semibold text-sm bg-blue-600 hover:bg-blue-700 dark:bg-indigo-600 dark:hover:bg-indigo-500 disabled:opacity-50 text-white shadow-sm shadow-blue-600/20 dark:shadow-md dark:shadow-indigo-950/50 transition cursor-pointer"
              >
                <Power className="w-4 h-4" />
                {connecting ? t.connecting : t.connect}
              </button>
            ) : (
              <button
                onClick={disconnectSession}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl font-semibold text-sm bg-rose-600 hover:bg-rose-700 dark:hover:bg-rose-500 text-white shadow-sm transition cursor-pointer"
              >
                <Power className="w-4 h-4" />
                {t.disconnect}
              </button>
            )}
          </div>
        </header>

        {errorBanner && (
          <div className="bg-rose-50 dark:bg-rose-950/70 border border-rose-200 dark:border-rose-700/60 text-rose-800 dark:text-rose-200 px-4 py-3 rounded-xl text-sm">
            {errorBanner}
          </div>
        )}

        {/* Controls + Microphone Bar */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Voice Control Card */}
          <div className="lg:col-span-5 bg-white/95 dark:bg-slate-900/90 border border-slate-200/90 dark:border-slate-800 rounded-2xl p-5 shadow-sm shadow-slate-200/60 dark:shadow-none flex flex-col justify-between space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold tracking-wider text-slate-800 dark:text-slate-300 flex items-center gap-2">
                <Mic className="w-4 h-4 text-blue-600 dark:text-indigo-400" />
                {t.sec1Title}
              </h2>
              {flowRun.speakingPhase && (
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium shrink-0 ${
                    flowRun.speakingPhase === 'interim'
                      ? 'bg-amber-50 text-amber-700 border border-amber-300 dark:bg-amber-500/20 dark:text-amber-300 dark:border-amber-500/40'
                      : 'bg-emerald-50 text-emerald-700 border border-emerald-300 dark:bg-emerald-500/20 dark:text-emerald-300 dark:border-emerald-500/40'
                  }`}
                >
                  <Volume2 className="w-3.5 h-3.5 animate-pulse" />
                  {flowRun.speakingPhase === 'interim' ? t.speakingInterim : t.speakingFinal}
                </span>
              )}
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
              {!micActive ? (
                <button
                  onClick={startMicrophone}
                  disabled={!connected}
                  className="flex-1 inline-flex items-center justify-center gap-2.5 px-5 py-3.5 rounded-xl font-semibold text-base bg-emerald-600 hover:bg-emerald-700 dark:hover:bg-emerald-500 disabled:bg-slate-100 disabled:text-slate-400 disabled:border disabled:border-slate-200 dark:disabled:bg-slate-800 dark:disabled:text-slate-500 dark:disabled:border-transparent text-white shadow-xs transition cursor-pointer"
                >
                  <Mic className="w-5 h-5" />
                  {t.startMic}
                </button>
              ) : (
                <>
                  <button
                    onClick={() => stopMicrophone(true)}
                    className="flex-1 inline-flex items-center justify-center gap-2.5 px-5 py-3.5 rounded-xl font-semibold text-base bg-amber-500 hover:bg-amber-400 text-slate-950 shadow-xs transition cursor-pointer"
                  >
                    <Zap className="w-5 h-5" />
                    {t.doneSpeaking}
                  </button>
                  <button
                    onClick={() => stopMicrophone(false)}
                    className="inline-flex items-center justify-center gap-2 px-4 py-3.5 rounded-xl font-medium text-sm bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-transparent transition cursor-pointer"
                    title={t.muteTooltip}
                  >
                    <MicOff className="w-4 h-4" />
                  </button>
                </>
              )}
            </div>

            {/* Mic Level Meter */}
            <div className="space-y-1.5">
              <div className="flex justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                <span>{micActive ? t.micListening : t.micHint}</span>
                <span className="font-mono shrink-0">{Math.round(micLevel * 100)}%</span>
              </div>
              <div className="h-2 w-full bg-slate-200/80 dark:bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-emerald-500 dark:bg-emerald-400 transition-all duration-75"
                  style={{ width: `${Math.round(micLevel * 100)}%` }}
                />
              </div>
            </div>

            {/* Quick Test Utterances */}
            <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
              <div className="text-xs font-medium text-slate-600 dark:text-slate-400">{t.quickTestTitle}</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {t.samplePrompts.map((sp) => (
                  <button
                    key={sp.id}
                    disabled={!connected}
                    onClick={() => sendPrompt(sp.text)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-slate-50 hover:bg-blue-50/80 hover:border-blue-300 hover:text-blue-900 disabled:opacity-70 disabled:hover:bg-slate-50 disabled:hover:border-slate-200 disabled:hover:text-slate-700 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:hover:border-slate-600 dark:hover:text-slate-100 dark:disabled:opacity-50 dark:text-slate-200 dark:border-slate-700 text-left transition cursor-pointer"
                  >
                    <Play className="w-3 h-3 text-blue-600 dark:text-indigo-400 shrink-0" />
                    <span className="truncate">{sp.label}</span>
                  </button>
                ))}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-400 bg-sky-50/70 dark:bg-slate-950/70 border border-sky-200/80 dark:border-slate-800/80 rounded-lg px-2.5 py-1.5 leading-relaxed">
                <span className="text-sky-700 dark:text-sky-300 font-semibold">{t.mockRefLabel}</span>
                {t.mockRefText}
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (customPrompt.trim()) {
                    sendPrompt(customPrompt.trim());
                    setCustomPrompt('');
                  }
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  value={customPrompt}
                  onChange={(e) => setCustomPrompt(e.target.value)}
                  disabled={!connected}
                  placeholder={t.customPlaceholder}
                  className="flex-1 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 disabled:bg-slate-50 dark:disabled:bg-slate-950 focus:outline-none focus:border-blue-500 dark:focus:border-indigo-500 focus:ring-2 focus:ring-blue-500/15 dark:focus:ring-0"
                />
                <button
                  type="submit"
                  disabled={!connected || !customPrompt.trim()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium bg-blue-600 hover:bg-blue-700 dark:bg-indigo-600 dark:hover:bg-indigo-500 disabled:opacity-45 text-white cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  {t.send}
                </button>
              </form>
            </div>
          </div>

          {/* Configuration & 4-Stage Parallel Timeline */}
          <div className="lg:col-span-7 bg-white/95 dark:bg-slate-900/90 border border-slate-200/90 dark:border-slate-800 rounded-2xl p-5 shadow-sm shadow-slate-200/60 dark:shadow-none space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-semibold tracking-wider text-slate-800 dark:text-slate-300 flex items-center gap-2">
                <Activity className="w-4 h-4 text-amber-500 dark:text-amber-400" />
                {t.sec2Title}
              </h2>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <label className="flex items-center gap-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2.5 py-1.5">
                  <span className="text-slate-500 dark:text-slate-400">{t.modelLabel}</span>
                  <select
                    value={modelId}
                    disabled={connected}
                    onChange={(e) => setModelId(e.target.value)}
                    className={`bg-transparent font-semibold focus:outline-none ${
                      isGemini4
                        ? 'text-violet-700 dark:text-violet-300'
                        : 'text-emerald-700 dark:text-emerald-300'
                    }`}
                    title={t.modelTooltip}
                  >
                    <option value="gemini-3.8-live" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
                      {t.modelOpt38}
                    </option>
                    <option
                      value="gemini-4-live"
                      disabled={!gemini4Enabled}
                      className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100"
                    >
                      {gemini4Enabled ? t.modelOpt4 : t.modelOpt4Disabled}
                    </option>
                  </select>
                </label>

                {isGemini4 && (
                  <label className="flex items-center gap-1.5 bg-violet-50/70 dark:bg-slate-950 border border-violet-200 dark:border-violet-800/60 rounded-lg px-2.5 py-1.5">
                    <span className="text-slate-500 dark:text-slate-400">{t.thinkingLabel}</span>
                    <select
                      value={thinkingLevel}
                      disabled={connected}
                      onChange={(e) => setThinkingLevel(e.target.value)}
                      className="bg-transparent text-violet-700 dark:text-violet-300 font-mono font-semibold focus:outline-none"
                      title={t.modelTooltip}
                    >
                      <option value="MINIMAL" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
                        {t.thinkingMinimal}
                      </option>
                      <option value="LOW" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
                        {t.thinkingLow}
                      </option>
                      <option value="MEDIUM" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
                        {t.thinkingMedium}
                      </option>
                      <option value="HIGH" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
                        {t.thinkingHigh}
                      </option>
                    </select>
                  </label>
                )}

                {isThinkingMode ? (
                  <span className="inline-flex items-center gap-1.5 bg-violet-50 dark:bg-violet-950/60 border border-violet-200 dark:border-violet-700/50 text-violet-800 dark:text-violet-200 rounded-lg px-2.5 py-1.5 font-medium">
                    <Sparkles className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400" />
                    {t.nativeThinkingPill}
                  </span>
                ) : (
                  <label className="flex items-center gap-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2.5 py-1.5">
                    <span className="text-slate-500 dark:text-slate-400">{t.modeLabel}</span>
                    <select
                      value={interimMode}
                      disabled={connected}
                      onChange={(e) => setInterimMode(e.target.value)}
                      className="bg-transparent text-slate-800 dark:text-slate-100 font-medium focus:outline-none"
                      title={t.modeTooltip}
                    >
                      <option value="parallel_interim" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
                        {t.modeParallel}
                      </option>
                      <option value="native_single_turn" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
                        {t.modeNative}
                      </option>
                      <option value="ui_only_interim" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
                        {t.modeUiOnly}
                      </option>
                    </select>
                  </label>
                )}

                <label className="flex items-center gap-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2.5 py-1.5">
                  <span className="text-slate-500 dark:text-slate-400">{t.voiceLabel}</span>
                  <select
                    value={voiceName}
                    disabled={connected}
                    onChange={(e) => setVoiceName(e.target.value)}
                    className="bg-transparent text-sky-700 dark:text-sky-300 font-mono font-semibold focus:outline-none"
                  >
                    {VOICE_OPTIONS.map((v) => (
                      <option key={v} value={v} className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
                        {v}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex items-center gap-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2.5 py-1.5">
                  <span className="text-slate-500 dark:text-slate-400">{t.sleepLabel}</span>
                  <select
                    value={sleepSeconds}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setSleepSeconds(val);
                      updateRuntimeParams(val, scheduling);
                    }}
                    className="bg-transparent text-amber-700 dark:text-amber-300 font-mono font-semibold focus:outline-none"
                  >
                    <option value={3} className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">3.0s</option>
                    <option value={5} className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">5.0s</option>
                    <option value={8} className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">8.0s</option>
                    <option value={10} className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">10.0s</option>
                  </select>
                </label>

                {!isThinkingMode && (
                  <label className="flex items-center gap-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2.5 py-1.5">
                    <span className="text-slate-500 dark:text-slate-400">{t.schedLabel}</span>
                    <select
                      value={scheduling}
                      onChange={(e) => {
                        const val = e.target.value;
                        setScheduling(val);
                        updateRuntimeParams(sleepSeconds, val);
                      }}
                      className="bg-transparent text-emerald-700 dark:text-emerald-300 font-mono font-semibold focus:outline-none"
                    >
                      <option value="WHEN_IDLE" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">WHEN_IDLE</option>
                      <option value="INTERRUPT" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">INTERRUPT</option>
                      <option value="SILENT" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">SILENT</option>
                    </select>
                  </label>
                )}
              </div>
            </div>

            {/* 4-Stage Pipeline Cards */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {/* Stage 1 */}
              <div
                className={`rounded-xl p-3.5 border transition-colors ${
                  flowRun.speechEndMs !== null
                    ? 'bg-blue-50/70 border-blue-300 dark:bg-slate-950/90 dark:border-indigo-500/40'
                    : 'bg-slate-50/90 border-slate-200/90 dark:bg-slate-950/40 dark:border-slate-800/80'
                }`}
              >
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="font-semibold text-blue-700 dark:text-indigo-300 flex items-center gap-1.5">
                    <Mic className="w-3.5 h-3.5" />
                    {t.stage1Title}
                  </span>
                  <span className="font-mono text-slate-500 dark:text-slate-400">
                    {flowRun.speechEndMs !== null ? 't = 0.00s' : t.stage1Waiting}
                  </span>
                </div>
                <p
                  className={`text-xs line-clamp-2 min-h-[2.25rem] ${
                    flowRun.userTranscript
                      ? 'text-slate-800 dark:text-slate-200'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {flowRun.userTranscript ? `"${flowRun.userTranscript}"` : t.stage1Placeholder}
                </p>
              </div>

              {/* Stage 2 */}
              <div
                className={`rounded-xl p-3.5 border transition-colors ${
                  flowRun.toolCall
                    ? 'bg-amber-50/70 border-amber-300 dark:bg-slate-950/90 dark:border-amber-500/50'
                    : 'bg-slate-50/90 border-slate-200/90 dark:bg-slate-950/40 dark:border-slate-800/80'
                }`}
              >
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="font-semibold text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
                    <Cpu className="w-3.5 h-3.5" />
                    {t.stage2Title(sleepSeconds)}
                  </span>
                  <span className="font-mono text-amber-700 dark:text-amber-300">
                    {flowRun.toolCall
                      ? deltaFmt(flowRun.toolCall.rel_ms, flowRun.speechEndMs)
                      : t.stage2Idle}
                  </span>
                </div>
                {flowRun.toolCall ? (
                  <div className="space-y-1.5">
                    <div className="text-xs font-mono text-slate-800 dark:text-slate-200 truncate">
                      {flowRun.toolCall.name}({JSON.stringify(flowRun.toolCall.args)})
                    </div>
                    <div className="w-full h-2 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all duration-300 ${
                          flowRun.toolProgress.running
                            ? 'bg-amber-500 dark:bg-amber-400'
                            : 'bg-emerald-500 dark:bg-emerald-400'
                        }`}
                        style={{ width: `${flowRun.toolProgress.percent}%` }}
                      />
                    </div>
                    <div className="flex justify-between text-[11px] font-mono text-slate-500 dark:text-slate-400">
                      <span>
                        {flowRun.toolProgress.running
                          ? t.stage2Running(flowRun.toolProgress.elapsed_s, flowRun.toolProgress.total_s)
                          : t.stage2Done(flowRun.toolProgress.total_s)}
                      </span>
                      <span>{flowRun.toolProgress.percent}%</span>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-slate-500 min-h-[2.25rem]">{t.stage2Placeholder}</p>
                )}
              </div>

              {/* Stage 3 */}
              <div
                className={`rounded-xl p-3.5 border transition-colors ${
                  flowRun.interimAudioOnsetMs !== null || flowRun.interimTranscript
                    ? 'bg-sky-50/75 border-sky-300 dark:bg-slate-950/90 dark:border-sky-500/50'
                    : 'bg-slate-50/90 border-slate-200/90 dark:bg-slate-950/40 dark:border-slate-800/80'
                }`}
              >
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="font-semibold text-sky-700 dark:text-sky-300 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5" />
                    {t.stage3Title}
                  </span>
                  <span className="font-mono text-sky-700 dark:text-sky-300">
                    {flowRun.interimAudioOnsetMs !== null
                      ? deltaFmt(flowRun.interimAudioOnsetMs, flowRun.speechEndMs)
                      : t.stage3Pending}
                  </span>
                </div>
                <p
                  className={`text-xs min-h-[2.25rem] ${
                    flowRun.interimTranscript
                      ? 'text-slate-800 dark:text-slate-200'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {flowRun.interimTranscript
                    ? `"${flowRun.interimTranscript.trim()}"`
                    : flowRun.toolProgress.running && interimMode === 'ui_only_interim'
                    ? t.stage3UiOnly
                    : t.stage3Placeholder}
                </p>
              </div>

              {/* Stage 4 */}
              <div
                className={`rounded-xl p-3.5 border transition-colors ${
                  flowRun.toolResponse
                    ? 'bg-emerald-50/75 border-emerald-300 dark:bg-slate-950/90 dark:border-emerald-500/50'
                    : 'bg-slate-50/90 border-slate-200/90 dark:bg-slate-950/40 dark:border-slate-800/80'
                }`}
              >
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="font-semibold text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {t.stage4Title}
                  </span>
                  <span className="font-mono text-emerald-700 dark:text-emerald-300">
                    {flowRun.finalAudioOnsetMs !== null
                      ? deltaFmt(flowRun.finalAudioOnsetMs, flowRun.speechEndMs)
                      : flowRun.toolResponse
                      ? deltaFmt(flowRun.toolResponse.rel_ms, flowRun.speechEndMs)
                      : t.stage4Pending}
                  </span>
                </div>
                <p
                  className={`text-xs min-h-[2.25rem] ${
                    flowRun.finalTranscript || flowRun.toolResponse
                      ? 'text-slate-800 dark:text-slate-200'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {flowRun.finalTranscript
                    ? `"${flowRun.finalTranscript.trim()}"`
                    : flowRun.toolResponse
                    ? t.stage4Attached(flowRun.toolResponse.scheduling)
                    : t.stage4Placeholder}
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Bottom Split: Live Transcript + Precision Wire Event Log */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Conversation Stream */}
          <div className="lg:col-span-6 bg-white/95 dark:bg-slate-900/90 border border-slate-200/90 dark:border-slate-800 rounded-2xl p-5 shadow-sm shadow-slate-200/60 dark:shadow-none flex flex-col h-[400px]">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold tracking-wider text-slate-800 dark:text-slate-300 flex items-center gap-2">
                <Volume2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                {t.transcriptTitle}
              </h3>
              <button
                onClick={() => setConversation([])}
                className="text-xs text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer"
              >
                {t.clear}
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-3 pr-1">
              {conversation.length === 0 ? (
                <div className="h-full flex items-center justify-center text-sm text-slate-500 text-center px-6">
                  {t.transcriptEmpty}
                </div>
              ) : (
                conversation.map((turn) => (
                  <div
                    key={turn.id}
                    className={`flex flex-col ${
                      turn.role === 'user' ? 'items-end' : 'items-start'
                    }`}
                  >
                    <div className="flex items-center gap-2 mb-1 text-[11px] text-slate-500 dark:text-slate-400">
                      <span>
                        {turn.role === 'user'
                          ? t.roleUser
                          : (sessionMeta?.model_id || modelId) === 'gemini-4-live'
                          ? t.roleModel4
                          : t.roleModel38}
                      </span>
                      {turn.phase === 'interim' && (
                        <span className="px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 border border-sky-200 dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-500/30 font-medium">
                          {t.tagInterim}
                        </span>
                      )}
                      {turn.phase === 'post_tool_final' && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200 dark:bg-emerald-500/20 dark:text-emerald-300 dark:border-emerald-500/30 font-medium">
                          {t.tagFinal}
                        </span>
                      )}
                    </div>
                    <div
                      className={`max-w-[88%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
                        turn.role === 'user'
                          ? 'bg-blue-600 dark:bg-indigo-600 text-white shadow-xs'
                          : turn.phase === 'interim'
                          ? 'bg-sky-50 border border-sky-200 text-sky-950 dark:bg-sky-950/70 dark:border-sky-700/50 dark:text-sky-100'
                          : turn.phase === 'post_tool_final'
                          ? 'bg-emerald-50 border border-emerald-200 text-emerald-950 dark:bg-emerald-950/70 dark:border-emerald-700/50 dark:text-emerald-100'
                          : 'bg-slate-100 border border-slate-200/80 text-slate-900 dark:bg-slate-800 dark:border-transparent dark:text-slate-100'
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
          <div className="lg:col-span-6 bg-white/95 dark:bg-slate-900/90 border border-slate-200/90 dark:border-slate-800 rounded-2xl p-5 shadow-sm shadow-slate-200/60 dark:shadow-none flex flex-col h-[400px]">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold tracking-wider text-slate-800 dark:text-slate-300 flex items-center gap-2">
                <Terminal className="w-4 h-4 text-blue-600 dark:text-indigo-400" />
                {t.logTitle}
              </h3>
              <button
                onClick={() => setEventLog([])}
                className="text-xs text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer"
              >
                {t.clear}
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-1.5 font-mono text-xs pr-1">
              {eventLog.length === 0 ? (
                <div className="h-full flex items-center justify-center text-slate-500 font-sans text-sm text-center px-6">
                  {t.logEmpty}
                </div>
              ) : (
                eventLog.map((ev) => (
                  <div
                    key={ev.id}
                    className="flex items-start gap-2.5 bg-slate-50 dark:bg-slate-950/80 border border-slate-200/80 dark:border-slate-800/80 rounded-lg px-2.5 py-1.5"
                  >
                    <span className="text-slate-500 shrink-0 w-16 text-right">
                      {ev.relMs != null ? `+${(ev.relMs / 1000).toFixed(2)}s` : '--:--'}
                    </span>
                    <span
                      className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-bold ${
                        ev.badge === 'TOOL_CALL'
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                          : ev.badge.startsWith('INTERIM')
                          ? 'bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300'
                          : ev.badge === 'TOOL_RESP' || ev.badge.startsWith('FINAL')
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                          : ev.badge === 'ERROR'
                          ? 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                          : 'bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                      }`}
                    >
                      {ev.badge}
                    </span>
                    <span className="text-slate-700 dark:text-slate-300 break-words">{ev.detail}</span>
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
