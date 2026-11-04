"""Asynchronous function call definitions and simulated backend handlers for Gemini 3.8 Flash Live."""

from __future__ import annotations

import asyncio
import time
from typing import Any
from google.genai import types


MOCK_ORDERS: dict[str, dict[str, Any]] = {
    "ORD-9042": {
        "order_id": "ORD-9042",
        "item": "Pixel Buds Pro 2 (Porcelain)",
        "shipping_stage": "Out for Delivery via FedEx Priority",
        "eta": "Today by 4:30 PM",
        "current_hub": "Bengaluru Whitefield Distribution Center",
        "carrier_pin": "7741",
    },
    "ORD-1088": {
        "order_id": "ORD-1088",
        "item": "Pixel Watch 4 (45mm Matte Black)",
        "shipping_stage": "In Transit, Cleared Regional Sort Facility",
        "eta": "Tomorrow by 1:00 PM",
        "current_hub": "Mumbai Santacruz Air Hub",
        "carrier_pin": "3319",
    },
    "ORD-5521": {
        "order_id": "ORD-5521",
        "item": "Pixel 10 Pro XL (Obsidian, 512GB)",
        "shipping_stage": "Preparing for Dispatch, Quality Check Complete",
        "eta": "Friday by 6:00 PM",
        "current_hub": "Chennai Fulfillment Warehouse",
        "carrier_pin": "9082",
    },
}


def build_tool_declarations() -> list[types.FunctionDeclaration]:
    """Return NON_BLOCKING function declarations for Gemini 3.8 Flash Live."""
    lookup_order_status = types.FunctionDeclaration(
        name="lookup_order_status",
        description=(
            "Looks up live warehouse and carrier shipping status for a customer order "
            "by order ID (e.g. ORD-9042, ORD-1088) or product name (e.g. Pixel Buds, Pixel Watch, Pixel 10). "
            "Runs asynchronously in the background."
        ),
        behavior=types.Behavior.NON_BLOCKING,
        parameters=types.Schema(
            type=types.Type.OBJECT,
            properties={
                "order_query": types.Schema(
                    type=types.Type.STRING,
                    description="The order ID (such as ORD-9042) or item name mentioned by the user.",
                ),
            },
            required=["order_query"],
        ),
    )

    check_flight_gate = types.FunctionDeclaration(
        name="check_flight_gate",
        description=(
            "Looks up live airport departure gate, terminal, and boarding status for a flight number "
            "or destination city. Runs asynchronously in the background."
        ),
        behavior=types.Behavior.NON_BLOCKING,
        parameters=types.Schema(
            type=types.Type.OBJECT,
            properties={
                "flight_query": types.Schema(
                    type=types.Type.STRING,
                    description="Flight number (e.g. AI-173, UA-82) or destination city (e.g. San Francisco, Tokyo).",
                ),
            },
            required=["flight_query"],
        ),
    )

    return [lookup_order_status, check_flight_gate]


def resolve_order_payload(order_query: str) -> dict[str, Any]:
    """Deterministically resolve an order status payload with structured fields."""
    q = (order_query or "").strip()
    q_upper = q.upper()

    for oid, record in MOCK_ORDERS.items():
        if oid in q_upper or oid.split("-")[1] in q_upper:
            return {
                "status": "success",
                "retryable": False,
                **record,
                "summary": (
                    f"Order {record['order_id']} ({record['item']}) is currently "
                    f"{record['shipping_stage']} at {record['current_hub']}, arriving {record['eta']}."
                ),
            }

    q_lower = q.lower()
    if "bud" in q_lower or "ear" in q_lower:
        record = MOCK_ORDERS["ORD-9042"]
    elif "watch" in q_lower:
        record = MOCK_ORDERS["ORD-1088"]
    elif "pixel" in q_lower or "phone" in q_lower:
        record = MOCK_ORDERS["ORD-5521"]
    else:
        record = {
            "order_id": q_upper if q_upper.startswith("ORD-") else "ORD-9042",
            "item": q if q else "Pixel Buds Pro 2 (Porcelain)",
            "shipping_stage": "Out for Delivery via Priority Courier",
            "eta": "Today by 5:15 PM",
            "current_hub": "Local City Delivery Hub",
            "carrier_pin": "4820",
        }

    return {
        "status": "success",
        "retryable": False,
        **record,
        "summary": (
            f"Order {record['order_id']} ({record['item']}) is currently "
            f"{record['shipping_stage']} at {record['current_hub']}, arriving {record['eta']}."
        ),
    }


def resolve_flight_payload(flight_query: str) -> dict[str, Any]:
    """Deterministically resolve a live flight status payload."""
    q = (flight_query or "AI-173").strip()
    q_lower = q.lower()
    if "tokyo" in q_lower or "nh" in q_lower or "jl" in q_lower:
        flight = {
            "flight_number": "JL-754",
            "route": "BLR -> NRT (Tokyo Narita)",
            "terminal": "Terminal 2",
            "gate": "Gate D14",
            "boarding_status": "On Time, Boarding begins in 35 minutes",
        }
    else:
        flight = {
            "flight_number": q.upper() if any(ch.isdigit() for ch in q) else "AI-173",
            "route": f"DEL -> {q.title() if not any(ch.isdigit() for ch in q) else 'SFO (San Francisco)'}",
            "terminal": "Terminal 3",
            "gate": "Gate B22",
            "boarding_status": "On Time, Priority Boarding Open at Gate B22",
        }
    return {
        "status": "success",
        "retryable": False,
        **flight,
        "summary": (
            f"Flight {flight['flight_number']} ({flight['route']}) departs from "
            f"{flight['terminal']}, {flight['gate']}. Status: {flight['boarding_status']}."
        ),
    }


async def execute_simulated_tool(
    name: str,
    args: dict[str, Any],
    sleep_seconds: float = 5.0,
    on_tick: Any | None = None,
) -> dict[str, Any]:
    """Execute a simulated async tool with configurable sleep_seconds and optional progress callbacks."""
    started = time.monotonic()
    total = max(0.0, float(sleep_seconds))
    step = 0.5
    elapsed = 0.0

    while elapsed < total:
        wait = min(step, total - elapsed)
        await asyncio.sleep(wait)
        elapsed = time.monotonic() - started
        if on_tick is not None:
            await on_tick(min(elapsed, total), total)

    actual_ms = round((time.monotonic() - started) * 1000, 1)
    if name == "lookup_order_status":
        payload = resolve_order_payload(str(args.get("order_query", "")))
    elif name == "check_flight_gate":
        payload = resolve_flight_payload(str(args.get("flight_query", "")))
    else:
        payload = {
            "status": "invalid_argument",
            "retryable": False,
            "message": f"Unknown tool '{name}'. Do not retry.",
        }

    payload["execution_duration_ms"] = actual_ms
    return payload
