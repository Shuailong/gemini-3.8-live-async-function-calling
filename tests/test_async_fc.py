"""Functional and unit tests for the Gemini 3.8 Flash Live Async Function Calling backend."""

from __future__ import annotations

import asyncio
import base64
import json
import time
from fastapi.testclient import TestClient

from backend.app import MODEL_ID, app, build_live_connect_config
from backend.tools import build_tool_declarations, execute_simulated_tool
from google.genai import types


def test_tool_declarations_are_non_blocking() -> None:
    decls = build_tool_declarations()
    assert len(decls) >= 2
    for decl in decls:
        assert decl.behavior == types.Behavior.NON_BLOCKING


def test_live_connect_config_strictly_38_live() -> None:
    assert MODEL_ID == "gemini-3.8-live"
    cfg = build_live_connect_config(interim_mode="parallel_interim", voice_name="Aoede", silence_duration_ms=500)
    assert cfg.response_modalities == [types.Modality.AUDIO]
    assert cfg.thinking_config is None
    assert cfg.input_audio_transcription is not None
    assert cfg.output_audio_transcription is not None


def test_simulated_tool_sleep_and_payload() -> None:
    ticks: list[tuple[float, float]] = []

    async def on_tick(el: float, tot: float) -> None:
        ticks.append((el, tot))

    t0 = time.monotonic()
    res = asyncio.run(
        execute_simulated_tool(
            name="lookup_order_status",
            args={"order_query": "ORD-9042"},
            sleep_seconds=0.6,
            on_tick=on_tick,
        )
    )
    dt = time.monotonic() - t0
    assert dt >= 0.55
    assert res["status"] == "success"
    assert res["order_id"] == "ORD-9042"
    assert res["retryable"] is False
    assert len(ticks) >= 1


def test_live_websocket_parallel_interim_and_5s_function_call() -> None:
    """End-to-end live WebSocket test verifying immediate tool_call, parallel interim speech, 5s sleep, and final spoken response."""
    client = TestClient(app)
    health = client.get("/api/health")
    assert health.status_code == 200
    body = health.json()
    assert body["status"] == "ok"
    assert body["model"] == "gemini-3.8-live"
    assert body["auth_mode"] == "adc"
    assert "project_id" not in body

    events: list[dict] = []
    with client.websocket_connect("/ws/live?interim_mode=parallel_interim&sleep_seconds=5.0&scheduling=WHEN_IDLE") as ws:
        ready = json.loads(ws.receive_text())
        assert ready["type"] == "session_ready"
        assert ready["model_id"] == "gemini-3.8-live"
        assert "project_id" not in ready

        ws.send_text(
            json.dumps({
                "type": "text_prompt",
                "text": "Can you check the status of my Pixel Buds order ORD-9042?",
            })
        )

        deadline = time.monotonic() + 25.0
        saw_tool_call = False
        saw_interim_audio_during_sleep = False
        saw_tool_response = False
        saw_final_audio = False
        saw_final_turn_complete = False

        while time.monotonic() < deadline and not saw_final_turn_complete:
            ev = json.loads(ws.receive_text())
            events.append(ev)
            etype = ev["type"]

            if etype == "tool_call_triggered":
                saw_tool_call = True
                assert ev["name"] == "lookup_order_status"
                assert ev["sleep_seconds"] == 5.0
            elif etype == "audio_onset" and ev.get("phase") == "interim":
                if saw_tool_call and not saw_tool_response:
                    saw_interim_audio_during_sleep = True
            elif etype == "tool_response_attached":
                saw_tool_response = True
                assert ev["tool_wall_ms"] >= 4900
                assert ev["scheduling"] == "WHEN_IDLE"
            elif etype == "audio_onset" and ev.get("phase") == "post_tool_final":
                if saw_tool_response:
                    saw_final_audio = True
            elif etype == "turn_complete" and saw_tool_response and saw_final_audio:
                saw_final_turn_complete = True

        assert saw_tool_call, "Expected immediate lookup_order_status tool_call"
        assert saw_interim_audio_during_sleep, "Expected interim speech audio while 5s tool sleep was still in flight"
        assert saw_tool_response, "Expected FunctionResponse attached after 5s sleep"
        assert saw_final_audio, "Expected final spoken response grounded in FunctionResponse"
        assert saw_final_turn_complete, "Expected final turn completion"


def test_spoken_16khz_pcm_stream_and_speech_end_handling() -> None:
    """Verify 16 kHz PCM audio_chunk streaming and Hybrid VAD speech_end commit frame over /ws/live."""
    client = TestClient(app)
    silent_frame_b64 = base64.b64encode(b"\x01\x00" * 512).decode("ascii")
    with client.websocket_connect("/ws/live?interim_mode=parallel_interim&sleep_seconds=1.0") as ws:
        ready = json.loads(ws.receive_text())
        assert ready["type"] == "session_ready"

        for _ in range(5):
            ws.send_text(json.dumps({"type": "audio_chunk", "pcm_b64": silent_frame_b64}))

        ws.send_text(json.dumps({"type": "speech_end", "source": "unit_test_mic"}))
        committed = json.loads(ws.receive_text())
        assert committed["type"] == "user_speech_committed"
        assert committed["source"] == "unit_test_mic"
