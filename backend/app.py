"""FastAPI + WebSocket server for Gemini 3.8 Flash Live (`gemini-3.8-live`) Async Function Calling Lab.

Flow tested:
1. User speaks via microphone (16 kHz PCM streamed over WebSocket) -> user speech ends (Server VAD or `audio_stream_end`).
2. `gemini-3.8-live` immediately emits a `NON_BLOCKING` `tool_call` (`lookup_order_status` or `check_flight_gate`).
3. Backend spawns the async tool execution task with a configurable sleep (default `5.0s`) without blocking the Live receive loop.
4. In parallel while the 5s function call runs, the interim response is spoken to the user by Gemini alongside a live UI progress bar.
5. When the 5s sleep completes, `FunctionResponse` (`scheduling=WHEN_IDLE`) is attached to the model context via `session.send_tool_response(...)`.
6. `gemini-3.8-live` immediately speaks the grounded function call response.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
from pathlib import Path
import time
from typing import Any
import uuid

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from google import genai
from google.genai import types
import google.auth
from google.auth.transport.requests import Request as GoogleAuthRequest

from backend.tools import build_tool_declarations, execute_simulated_tool

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("gemini_live_38_async_fc")

APP_ROOT = Path(__file__).resolve().parent.parent
DIST_DIR = APP_ROOT / "dist"
LOCATION = os.environ.get("GOOGLE_CLOUD_LOCATION", "us-central1").strip()
MODEL_ID = "gemini-3.8-live"


def build_system_instruction(interim_mode: str, lang: str = "zh") -> str:
    """Build bilingual system instruction for Trip.com flight & hotel voice customer service on `gemini-3.8-live`."""
    lang_rule = (
        "Language policy: Respond in the SAME language the caller uses (Natural Mandarin Chinese when spoken to in Chinese, "
        "natural English when spoken to in English). Keep responses warm, concise, and professional like a senior travel customer support specialist."
    )
    retry_policy = (
        "Tool policy: Never fabricate flight gates, delay minutes, hotel confirmation codes, or cancellation policies before receiving the FunctionResponse. "
        "Never issue more than one function call for the same query while a call is already in progress. "
        "If a tool returns retryable=false, report the result directly without retrying."
    )

    if interim_mode == "parallel_interim":
        example_interim = (
            "'好的，我马上帮您查询这笔机票/酒店订单的最新状态，请稍等几秒钟。'"
            if lang == "zh"
            else "'Sure, let me look up your flight or hotel booking right now—give me just a few seconds.'"
        )
        return (
            "You are a fast, warm bilingual travel customer service voice agent (携程机酒语音客服助手) running on Gemini 3.8 Live. "
            f"{lang_rule}\n"
            "Follow this exact 3-step protocol:\n"
            "1. IMMEDIATE FUNCTION CALL ON USER SPEECH END: Whenever the caller asks about a flight, gate, flight delay, rebooking/refund policy, "
            "or hotel booking, room confirmation, or hotel cancellation policy, IMMEDIATELY emit `lookup_flight_order` or `lookup_hotel_booking` "
            "WITHOUT speaking any words before the tool call so backend execution starts with zero delay.\n"
            "2. PARALLEL INTERIM RESPONSE: Right after you emit the tool call, you will receive a `[SYSTEM_INTERIM_NOTICE]` indicating the tool is "
            "running in the background. When you see `[SYSTEM_INTERIM_NOTICE]`, DO NOT call any tool again! Simply speak a warm, brief 1-sentence "
            f"interim reassurance matching the caller's language (for example: {example_interim}) while the lookup finishes.\n"
            "3. FINAL GROUNDED RESPONSE: As soon as the `FunctionResponse` arrives in context, speak the exact booking/flight status, gate or "
            f"confirmation code, and change/cancellation policy clearly in 1 to 2 natural sentences. {retry_policy}"
        )

    if interim_mode == "native_single_turn":
        return (
            f"You are a fast, warm bilingual travel customer service voice agent running on Gemini 3.8 Live. {lang_rule} "
            "Whenever the caller asks about a flight or hotel booking, speak one short interim reassurance AND call "
            "`lookup_flight_order` or `lookup_hotel_booking` in the same turn. Once the FunctionResponse arrives in context, "
            f"speak the grounded status and policy clearly. {retry_policy}"
        )

    return (
        f"You are a fast, warm bilingual travel customer service voice agent running on Gemini 3.8 Live. {lang_rule} "
        "Whenever the caller asks about a flight or hotel booking, IMMEDIATELY call `lookup_flight_order` or `lookup_hotel_booking` "
        f"without speaking first. Once the FunctionResponse arrives in context, speak the grounded status and policy clearly. {retry_policy}"
    )


def create_genai_client() -> genai.Client:
    """Authenticate via Application Default Credentials (short-lived OAuth2 / ADC)."""
    scopes = ["https://www.googleapis.com/auth/cloud-platform"]
    env_cred_path = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "").strip()
    if env_cred_path and Path(env_cred_path).exists():
        raw_json = json.loads(Path(env_cred_path).read_text())
        if raw_json.get("type") == "service_account":
            raise RuntimeError(
                "Static service_account key files are disabled. Authenticate with 'gcloud auth application-default login'."
            )

    creds, adc_project = google.auth.default(scopes=scopes)
    creds.refresh(GoogleAuthRequest())

    project_id = (
        os.environ.get("GOOGLE_CLOUD_PROJECT", "").strip()
        or adc_project
        or getattr(creds, "quota_project_id", "")
    )
    if not project_id:
        raise RuntimeError(
            "GOOGLE_CLOUD_PROJECT is not set. Export GOOGLE_CLOUD_PROJECT and run 'gcloud auth application-default login'."
        )

    return genai.Client(
        vertexai=True,
        project=project_id,
        location=LOCATION,
        credentials=creds,
    )


def build_live_connect_config(
    *,
    interim_mode: str,
    voice_name: str = "Aoede",
    silence_duration_ms: int = 500,
    lang: str = "zh",
) -> types.LiveConnectConfig:
    """Build LiveConnectConfig for `gemini-3.8-live` on Vertex AI / Agent Platform."""
    sys_inst = build_system_instruction(interim_mode=interim_mode, lang=lang)
    return types.LiveConnectConfig(
        response_modalities=[types.Modality.AUDIO],
        system_instruction=types.Content(parts=[types.Part(text=sys_inst)]),
        tools=[types.Tool(function_declarations=build_tool_declarations())],
        speech_config=types.SpeechConfig(
            voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=voice_name)
            )
        ),
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
        realtime_input_config=types.RealtimeInputConfig(
            automatic_activity_detection=types.AutomaticActivityDetection(
                disabled=False,
                start_of_speech_sensitivity=types.StartSensitivity.START_SENSITIVITY_HIGH,
                end_of_speech_sensitivity=types.EndSensitivity.END_SENSITIVITY_HIGH,
                prefix_padding_ms=250,
                silence_duration_ms=silence_duration_ms,
            )
        ),
    )


app = FastAPI(
    title="Gemini 3.8 Flash Live Async Function Calling & Interim Response Lab",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health")
async def health() -> JSONResponse:
    try:
        create_genai_client()
        return JSONResponse({
            "status": "ok",
            "location": LOCATION,
            "auth_mode": "adc",
            "model": MODEL_ID,
        })
    except Exception as exc:
        logger.exception("Health check auth error")
        return JSONResponse(
            status_code=500,
            content={"status": "auth_error", "error": str(exc)},
        )


@app.websocket("/ws/live")
async def live_websocket_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    qp = ws.query_params
    interim_mode = qp.get("interim_mode", "parallel_interim").strip()
    sleep_seconds = max(0.5, min(20.0, float(qp.get("sleep_seconds", "5.0"))))
    scheduling_str = qp.get("scheduling", "WHEN_IDLE").strip().upper()
    voice_name = qp.get("voice", "Aoede").strip() or "Aoede"
    silence_ms = max(200, min(2000, int(qp.get("silence_ms", "500"))))
    lang = "en" if qp.get("lang", "zh").strip().lower() == "en" else "zh"

    send_lock = asyncio.Lock()

    async def emit(event_type: str, **payload: Any) -> None:
        frame = {
            "type": event_type,
            "ts_ms": round(time.time() * 1000, 1),
            **payload,
        }
        async with send_lock:
            try:
                await ws.send_text(json.dumps(frame))
            except Exception:
                pass

    try:
        client = create_genai_client()
    except Exception as exc:
        await emit("error", message=f"ADC authentication failed: {exc}")
        await ws.close(code=1011)
        return

    config = build_live_connect_config(
        interim_mode=interim_mode,
        voice_name=voice_name,
        silence_duration_ms=silence_ms,
        lang=lang,
    )

    session_t0 = time.monotonic()
    last_user_speech_end_mono: float | None = None
    in_flight_calls: dict[str, str] = {}
    active_phase: str = "idle"  # idle | interim_speaking | waiting_tool | final_speaking
    pending_final_after_interim = False
    first_audio_emitted_for_turn = False
    background_tasks: set[asyncio.Task[Any]] = set()

    def rel_ms(mono_ts: float | None = None) -> float:
        now = time.monotonic() if mono_ts is None else mono_ts
        return round((now - session_t0) * 1000, 1)

    def since_speech_end_ms() -> float | None:
        if last_user_speech_end_mono is None:
            return None
        return round((time.monotonic() - last_user_speech_end_mono) * 1000, 1)

    try:
        async with client.aio.live.connect(model=MODEL_ID, config=config) as session:
            gemini_session_id = getattr(session, "session_id", None) or str(uuid.uuid4())
            await emit(
                "session_ready",
                gemini_session_id=gemini_session_id,
                location=LOCATION,
                auth_mode="adc",
                model_id=MODEL_ID,
                interim_mode=interim_mode,
                sleep_seconds=sleep_seconds,
                scheduling=scheduling_str,
                voice_name=voice_name,
                silence_ms=silence_ms,
            )

            async def run_async_function_call(fc: types.FunctionCall) -> None:
                nonlocal active_phase, first_audio_emitted_for_turn, pending_final_after_interim
                call_id = fc.id or f"call_{uuid.uuid4().hex[:8]}"
                func_name = fc.name or "lookup_flight_order"
                args = dict(fc.args or {})

                if func_name in in_flight_calls:
                    await emit(
                        "tool_call_duplicate_ignored",
                        call_id=call_id,
                        name=func_name,
                        args=args,
                        rel_ms=rel_ms(),
                    )
                    return

                in_flight_calls[func_name] = call_id
                trigger_latency_ms = since_speech_end_ms()
                tool_started_mono = time.monotonic()

                await emit(
                    "tool_call_triggered",
                    call_id=call_id,
                    name=func_name,
                    args=args,
                    sleep_seconds=sleep_seconds,
                    rel_ms=rel_ms(tool_started_mono),
                    latency_since_speech_end_ms=trigger_latency_ms,
                )

                if interim_mode == "parallel_interim":
                    active_phase = "interim_speaking"
                    first_audio_emitted_for_turn = False
                    await emit(
                        "interim_notice_dispatched",
                        call_id=call_id,
                        name=func_name,
                        rel_ms=rel_ms(),
                        note="Triggered parallel interim speech while async function sleeps in background.",
                    )
                    lang_hint = (
                        "Respond in natural Mandarin Chinese if the caller spoke Chinese, otherwise match the caller's language."
                        if lang == "zh"
                        else "Respond in the same language the caller just used (English or Chinese)."
                    )
                    await session.send_realtime_input(
                        text=(
                            f"[SYSTEM_INTERIM_NOTICE] Background NON_BLOCKING tool `{func_name}` "
                            f"(call_id={call_id}, args={json.dumps(args, ensure_ascii=False)}) is now executing and will take "
                            f"{sleep_seconds:.0f} seconds. Speak a warm, brief 1-sentence interim reassurance to the caller "
                            f"right now so they know you are checking their booking. {lang_hint} Do NOT invoke any tool."
                        )
                    )
                else:
                    active_phase = "waiting_tool"

                async def on_progress(elapsed: float, total: float) -> None:
                    await emit(
                        "tool_call_progress",
                        call_id=call_id,
                        name=func_name,
                        elapsed_s=round(elapsed, 2),
                        total_s=round(total, 2),
                        percent=min(100, round((elapsed / total) * 100)) if total > 0 else 100,
                        rel_ms=rel_ms(),
                    )

                try:
                    result_payload = await execute_simulated_tool(
                        name=func_name,
                        args=args,
                        sleep_seconds=sleep_seconds,
                        on_tick=on_progress,
                    )

                    sched_enum = getattr(
                        types.FunctionResponseScheduling,
                        scheduling_str,
                        types.FunctionResponseScheduling.WHEN_IDLE,
                    )
                    if (
                        active_phase == "interim_speaking"
                        and sched_enum == types.FunctionResponseScheduling.WHEN_IDLE
                    ):
                        pending_final_after_interim = True
                    else:
                        pending_final_after_interim = False
                        active_phase = "final_speaking"
                        first_audio_emitted_for_turn = False
                    await session.send_tool_response(
                        function_responses=[
                            types.FunctionResponse(
                                id=call_id,
                                name=func_name,
                                scheduling=sched_enum,
                                response=result_payload,
                            )
                        ]
                    )
                    await emit(
                        "tool_response_attached",
                        call_id=call_id,
                        name=func_name,
                        scheduling=scheduling_str,
                        response=result_payload,
                        rel_ms=rel_ms(),
                        tool_wall_ms=round((time.monotonic() - tool_started_mono) * 1000, 1),
                    )
                except Exception as exc:
                    logger.exception("Error executing async tool %s", func_name)
                    await emit("error", message=f"Tool execution failed: {exc}")
                finally:
                    in_flight_calls.pop(func_name, None)

            async def receive_from_gemini() -> None:
                nonlocal active_phase, first_audio_emitted_for_turn, last_user_speech_end_mono, pending_final_after_interim
                while True:
                    async for msg in session.receive():
                        if msg.tool_call and msg.tool_call.function_calls:
                            for fc in msg.tool_call.function_calls:
                                task = asyncio.create_task(run_async_function_call(fc))
                                background_tasks.add(task)
                                task.add_done_callback(background_tasks.discard)

                        if msg.tool_call_cancellation:
                            await emit(
                                "tool_call_cancelled",
                                ids=list(msg.tool_call_cancellation.ids or []),
                                rel_ms=rel_ms(),
                            )

                        sc = msg.server_content
                        if not sc:
                            continue

                        if sc.input_transcription and sc.input_transcription.text:
                            last_user_speech_end_mono = time.monotonic()
                            await emit(
                                "input_transcription",
                                text=sc.input_transcription.text,
                                finished=bool(getattr(sc.input_transcription, "finished", False)),
                                rel_ms=rel_ms(),
                            )

                        if sc.output_transcription and sc.output_transcription.text:
                            phase_label = (
                                "interim"
                                if (in_flight_calls or active_phase == "interim_speaking")
                                and active_phase != "final_speaking"
                                else ("post_tool_final" if active_phase == "final_speaking" else "assistant")
                            )
                            await emit(
                                "output_transcription",
                                text=sc.output_transcription.text,
                                phase=phase_label,
                                in_flight_tools=list(in_flight_calls.keys()),
                                rel_ms=rel_ms(),
                            )

                        if sc.model_turn and sc.model_turn.parts:
                            for part in sc.model_turn.parts:
                                if part.inline_data and part.inline_data.data:
                                    pcm_bytes = part.inline_data.data
                                    # Ignore 2-byte zero alignment frames prior to speech onset
                                    if len(pcm_bytes) <= 2 and pcm_bytes == b"\x00\x00":
                                        continue
                                    phase_label = (
                                        "interim"
                                        if (in_flight_calls or active_phase == "interim_speaking")
                                        and active_phase != "final_speaking"
                                        else ("post_tool_final" if active_phase == "final_speaking" else "assistant")
                                    )
                                    if not first_audio_emitted_for_turn:
                                        first_audio_emitted_for_turn = True
                                        await emit(
                                            "audio_onset",
                                            phase=phase_label,
                                            in_flight_tools=list(in_flight_calls.keys()),
                                            chunk_bytes=len(pcm_bytes),
                                            rel_ms=rel_ms(),
                                        )
                                    await emit(
                                        "audio_chunk",
                                        phase=phase_label,
                                        pcm_b64=base64.b64encode(pcm_bytes).decode("ascii"),
                                        sample_rate=24000,
                                    )

                        if sc.interrupted:
                            first_audio_emitted_for_turn = False
                            await emit("interrupted", rel_ms=rel_ms())

                        if sc.turn_complete:
                            completed_phase = active_phase
                            first_audio_emitted_for_turn = False
                            if active_phase == "interim_speaking" and pending_final_after_interim:
                                pending_final_after_interim = False
                                active_phase = "final_speaking"
                            elif active_phase == "interim_speaking" and in_flight_calls:
                                active_phase = "waiting_tool"
                            elif active_phase == "final_speaking" and not in_flight_calls:
                                active_phase = "idle"
                            await emit(
                                "turn_complete",
                                completed_phase=completed_phase,
                                next_phase=active_phase,
                                in_flight_tools=list(in_flight_calls.keys()),
                                rel_ms=rel_ms(),
                            )

            async def receive_from_browser() -> None:
                nonlocal last_user_speech_end_mono, sleep_seconds, scheduling_str, lang
                while True:
                    raw = await ws.receive_text()
                    data = json.loads(raw)
                    msg_type = data.get("type")

                    if msg_type == "audio_chunk":
                        pcm_b64 = data.get("pcm_b64", "")
                        if pcm_b64:
                            pcm_bytes = base64.b64decode(pcm_b64)
                            await session.send_realtime_input(
                                audio=types.Blob(data=pcm_bytes, mime_type="audio/pcm;rate=16000")
                            )

                    elif msg_type == "speech_end":
                        last_user_speech_end_mono = time.monotonic()
                        await emit(
                            "user_speech_committed",
                            source=data.get("source", "mic_stream_end"),
                            rel_ms=rel_ms(last_user_speech_end_mono),
                        )
                        await session.send_realtime_input(audio_stream_end=True)

                    elif msg_type == "text_prompt":
                        text = (data.get("text") or "").strip()
                        if text:
                            last_user_speech_end_mono = time.monotonic()
                            await emit(
                                "user_prompt_sent",
                                text=text,
                                rel_ms=rel_ms(last_user_speech_end_mono),
                            )
                            await session.send_realtime_input(text=text)

                    elif msg_type == "update_runtime_params":
                        if "sleep_seconds" in data:
                            sleep_seconds = max(0.5, min(20.0, float(data["sleep_seconds"])))
                        if "scheduling" in data:
                            scheduling_str = str(data["scheduling"]).upper()
                        if "lang" in data:
                            lang = "en" if str(data["lang"]).strip().lower() == "en" else "zh"
                        await emit(
                            "runtime_params_updated",
                            sleep_seconds=sleep_seconds,
                            scheduling=scheduling_str,
                            lang=lang,
                            rel_ms=rel_ms(),
                        )

            gemini_task = asyncio.create_task(receive_from_gemini())
            browser_task = asyncio.create_task(receive_from_browser())
            done, pending = await asyncio.wait(
                {gemini_task, browser_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            for t in pending:
                t.cancel()
            for t in background_tasks:
                t.cancel()
            for d in done:
                exc = d.exception()
                if exc and not isinstance(exc, WebSocketDisconnect):
                    logger.warning("Session loop ended with exception: %s", exc)
                    await emit("error", message=str(exc))

    except WebSocketDisconnect:
        logger.info("Browser WebSocket disconnected")
    except Exception as exc:
        logger.exception("Live session error")
        await emit("error", message=str(exc))


if DIST_DIR.exists():
    app.mount("/assets", StaticFiles(directory=str(DIST_DIR / "assets")), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str) -> FileResponse:
        candidate = DIST_DIR / full_path
        if full_path and candidate.is_file():
            return FileResponse(str(candidate))
        return FileResponse(str(DIST_DIR / "index.html"))
