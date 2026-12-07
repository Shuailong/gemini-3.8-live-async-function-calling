"""Asynchronous function call definitions and simulated Trip.com flight/hotel handlers for Gemini 3.8 Live."""

from __future__ import annotations

import asyncio
import time
from typing import Any
from google.genai import types


MOCK_FLIGHT_ORDERS: dict[str, dict[str, Any]] = {
    "MU523": {
        "order_id": "TRP-FL8821",
        "flight_number": "MU523",
        "airline": "China Eastern Airlines (东方航空)",
        "route": "PVG T1 (上海浦东) -> NRT T2 (东京成田)",
        "scheduled_departure": "Today 14:35 (今日 14:35)",
        "terminal": "Terminal 1 (T1 航站楼)",
        "gate": "Gate 18 (18号登机口)",
        "flight_status": "On Time, Boarding Open (准点，正在登机)",
        "change_refund_policy": (
            "Flexible Economy (Y): 1 free date/flight change up to 2h before departure; "
            "refund fee 10% (~CNY 260). / 经济舱弹性票：起飞前2小时可免费改签1次，退票费10%（约260元）。"
        ),
        "summary_zh": (
            "订单 TRP-FL8821（东方航空 MU523，上海浦东 T1 飞往东京成田 T2）目前准点，"
            "预计 14:35 起飞，18 号登机口已开放。该机票起飞前 2 小时可免费改签一次，退票手续费 10%（约 260 元）。"
        ),
        "summary_en": (
            "Booking TRP-FL8821 for China Eastern MU523 (Shanghai PVG T1 to Tokyo Narita NRT T2) is on time "
            "at 14:35 from Gate 18. It includes one free change up to 2 hours before departure, or refund with a 10% fee (~CNY 260)."
        ),
    },
    "CA925": {
        "order_id": "TRP-FL3019",
        "flight_number": "CA925",
        "airline": "Air China (中国国际航空)",
        "route": "PEK T3 (北京首都) -> HND (东京羽田)",
        "scheduled_departure": "Originally 13:10 -> Estimated 13:55 (原定 13:10 -> 预计 13:55)",
        "terminal": "Terminal 3 (T3 航站楼)",
        "gate": "Gate E22 (E22登机口)",
        "flight_status": "Delayed 45 minutes due to air traffic control (因航路流控延误 45 分钟)",
        "change_refund_policy": (
            "Involuntary delay (>30 min): eligible for free same-day rebooking or full involuntary refund. / "
            "航司延误超 30 分钟：支持免费改签当日后续航班，或申请非自愿全额退票。"
        ),
        "summary_zh": (
            "订单 TRP-FL3019（国航 CA925，北京首都 T3 飞往东京羽田）因航路流控延误 45 分钟，"
            "预计起飞时间调整至 13:55，登机口 E22。因延误超过 30 分钟，您可免费改签当日后续航班或申请非自愿全额退票。"
        ),
        "summary_en": (
            "Booking TRP-FL3019 for Air China CA925 (Beijing PEK T3 to Tokyo Haneda HND) is delayed by 45 minutes "
            "due to ATC, now estimated at 13:55 from Gate E22. Because the delay exceeds 30 minutes, you qualify for free same-day rebooking or a full refund."
        ),
    },
    "SQ825": {
        "order_id": "TRP-FL6604",
        "flight_number": "SQ825",
        "airline": "Singapore Airlines (新加坡航空)",
        "route": "PVG T2 (上海浦东) -> SIN T3 (新加坡樟宜)",
        "scheduled_departure": "Tomorrow 00:10 (明日 00:10)",
        "terminal": "Terminal 2 (T2 航站楼)",
        "gate": "Gate D72 (D72登机口)",
        "flight_status": "On Time, Online Check-in Open (准点，已开放线上值机)",
        "change_refund_policy": (
            "Change fee CNY 400 + fare difference; includes 30 kg checked baggage allowance. / "
            "改签费 400 元加票价差额；含 30 公斤免费托运行李额。"
        ),
        "summary_zh": (
            "订单 TRP-FL6604（新航 SQ825，上海浦东 T2 飞往新加坡樟宜 T3）准点，预计明日 00:10 起飞，"
            "登机口 D72，已开放线上值机。含 30 公斤免费托运行李，改签需支付 400 元手续费及差价。"
        ),
        "summary_en": (
            "Booking TRP-FL6604 for Singapore Airlines SQ825 (Shanghai PVG T2 to Singapore Changi T3) is on time "
            "for 00:10 at Gate D72 with online check-in open. Includes 30 kg checked baggage; changes incur CNY 400 plus fare difference."
        ),
    },
}


MOCK_HOTEL_BOOKINGS: dict[str, dict[str, Any]] = {
    "TRP-HT9042": {
        "booking_id": "TRP-HT9042",
        "hotel_name": "Keio Plaza Hotel Tokyo, Shinjuku (东京新宿京王广场大酒店)",
        "city": "Tokyo (东京)",
        "room_type": "Deluxe Twin Room with Breakfast for 2 (豪华双床房·含双早)",
        "check_in_out": "Dec 15 - Dec 18, 3 nights (12月15日 - 12月18日，共3晚)",
        "booking_status": "Confirmed & Room Guaranteed (已确认，酒店已留房)",
        "confirmation_code": "KP-774182",
        "cancellation_policy": (
            "Free cancellation until Dec 13, 18:00 local time; complimentary late checkout until 13:00 subject to availability. / "
            "当地时间 12 月 13 日 18:00 前免费取消；视房态可免费延迟退房至 13:00。"
        ),
        "summary_zh": (
            "酒店订单 TRP-HT9042（东京新宿京王广场大酒店，豪华双床房含双早，12月15日入住共3晚）已确认留房，"
            "酒店确认号 KP-774182。当地时间 12 月 13 日 18:00 前可免费取消。"
        ),
        "summary_en": (
            "Hotel booking TRP-HT9042 at Keio Plaza Hotel Tokyo (Deluxe Twin with breakfast, Dec 15-18, 3 nights) is confirmed "
            "under confirmation code KP-774182. Free cancellation is available until Dec 13 at 18:00 local time."
        ),
    },
    "TRP-HT1088": {
        "booking_id": "TRP-HT1088",
        "hotel_name": "Lotte Hotel Seoul, Myeongdong (首尔明洞乐天酒店)",
        "city": "Seoul (首尔)",
        "room_type": "Executive King Room with Club Lounge (行政大床房·含行政酒廊)",
        "check_in_out": "Dec 20 - Dec 22, 2 nights (12月20日 - 12月22日，共2晚)",
        "booking_status": "Confirmed & Prepaid (已确认，已完成支付)",
        "confirmation_code": "LH-331905",
        "cancellation_policy": (
            "Non-refundable promotional rate; if impacted by airline schedule change, support can request a fee waiver with flight delay proof. / "
            "特惠不可免费取消；如遇航班延误，可凭航变证明联系客服协商减免。"
        ),
        "summary_zh": (
            "酒店订单 TRP-HT1088（首尔明洞乐天酒店，行政大床房含酒廊，12月20日入住共2晚）已确认支付，"
            "确认号 LH-331905。该订单为特惠不可免费取消，如遇航班延误可凭航变证明联系客服协商减免。"
        ),
        "summary_en": (
            "Hotel booking TRP-HT1088 at Lotte Hotel Seoul (Executive King with Club Lounge, Dec 20-22, 2 nights) is confirmed and prepaid "
            "with code LH-331905. It is non-refundable, though we can request a waiver with official flight delay documentation."
        ),
    },
    "TRP-HT5521": {
        "booking_id": "TRP-HT5521",
        "hotel_name": "Siam Kempinski Hotel Bangkok (曼谷暹罗凯宾斯基酒店)",
        "city": "Bangkok (曼谷)",
        "room_type": "Cabana Pool Access Room (泳池直通豪华房)",
        "check_in_out": "Dec 24 - Dec 27, 3 nights (12月24日 - 12月27日，共3晚)",
        "booking_status": "Pending Secondary Hotel Confirmation (~15 min) (待酒店二次确认，预计15分钟内出确认号)",
        "confirmation_code": "Pending (生成中)",
        "cancellation_policy": (
            "Free cancellation before Dec 21; includes complimentary airport pickup booking eligibility. / "
            "12 月 21 日前免费取消，附赠免费机场接机预约权益。"
        ),
        "summary_zh": (
            "酒店订单 TRP-HT5521（曼谷暹罗凯宾斯基酒店，泳池直通房，12月24日入住共3晚）正等待酒店二次确认，"
            "预计 15 分钟内短信推送确认号。12 月 21 日前支持免费取消并含免费接机预约。"
        ),
        "summary_en": (
            "Hotel booking TRP-HT5521 at Siam Kempinski Hotel Bangkok (Cabana Pool Access, Dec 24-27, 3 nights) is pending final hotel confirmation "
            "within 15 minutes. Free cancellation is available until Dec 21, and complimentary airport pickup is included."
        ),
    },
}


def build_tool_declarations() -> list[types.FunctionDeclaration]:
    """Return NON_BLOCKING Trip.com flight & hotel tool declarations for Gemini 3.8 Live."""
    lookup_flight_order = types.FunctionDeclaration(
        name="lookup_flight_order",
        description=(
            "Looks up live flight booking status, departure terminal/gate, delay status, and change/refund policy "
            "for a travel order by flight number (e.g. MU523, CA925, SQ825), order ID (e.g. TRP-FL8821, TRP-FL3019), "
            "or route/city (e.g. Shanghai to Tokyo, Beijing to Tokyo, Singapore). Runs asynchronously in the background."
        ),
        behavior=types.Behavior.NON_BLOCKING,
        parameters=types.Schema(
            type=types.Type.OBJECT,
            properties={
                "flight_query": types.Schema(
                    type=types.Type.STRING,
                    description="Flight number (MU523, CA925, SQ825), flight order ID (TRP-FL8821), or route/city.",
                ),
            },
            required=["flight_query"],
        ),
    )

    lookup_hotel_booking = types.FunctionDeclaration(
        name="lookup_hotel_booking",
        description=(
            "Looks up hotel reservation confirmation status, confirmation code, room details, check-in/out dates, "
            "and cancellation/modification policy by booking ID (e.g. TRP-HT9042, TRP-HT1088, TRP-HT5521), hotel name "
            "(e.g. Keio Plaza Tokyo, Lotte Hotel Seoul, Siam Kempinski Bangkok), or city. Runs asynchronously in the background."
        ),
        behavior=types.Behavior.NON_BLOCKING,
        parameters=types.Schema(
            type=types.Type.OBJECT,
            properties={
                "hotel_query": types.Schema(
                    type=types.Type.STRING,
                    description="Hotel booking ID (TRP-HT9042, TRP-HT1088, TRP-HT5521), hotel name, or destination city.",
                ),
            },
            required=["hotel_query"],
        ),
    )

    return [lookup_flight_order, lookup_hotel_booking]


def resolve_flight_order_payload(flight_query: str) -> dict[str, Any]:
    """Deterministically resolve a Trip.com flight booking & live status payload."""
    q = (flight_query or "").strip()
    q_upper = q.upper().replace(" ", "").replace("-", "")
    q_lower = q.lower()

    if (
        "CA925" in q_upper
        or "FL3019" in q_upper
        or "3019" in q_upper
        or "beijing" in q_lower
        or "pek" in q_lower
        or "hnd" in q_lower
        or "北京" in q
        or "延误" in q
        or "delay" in q_lower
        or "羽田" in q
    ):
        record = MOCK_FLIGHT_ORDERS["CA925"]
    elif (
        "SQ825" in q_upper
        or "FL6604" in q_upper
        or "6604" in q_upper
        or "singapore" in q_lower
        or "sin" in q_lower
        or "新加坡" in q
        or "樟宜" in q
    ):
        record = MOCK_FLIGHT_ORDERS["SQ825"]
    elif (
        "MU523" in q_upper
        or "FL8821" in q_upper
        or "8821" in q_upper
        or "tokyo" in q_lower
        or "shanghai" in q_lower
        or "pvg" in q_lower
        or "nrt" in q_lower
        or "东京" in q
        or "上海" in q
        or "浦东" in q
        or "成田" in q
    ):
        record = MOCK_FLIGHT_ORDERS["MU523"]
    else:
        record = {
            **MOCK_FLIGHT_ORDERS["MU523"],
            "flight_number": q.upper() if any(ch.isdigit() for ch in q) and len(q) <= 12 else "MU523",
        }

    return {
        "status": "success",
        "retryable": False,
        **record,
        "summary": record["summary_zh"],
    }


def resolve_hotel_booking_payload(hotel_query: str) -> dict[str, Any]:
    """Deterministically resolve a Trip.com hotel reservation payload."""
    q = (hotel_query or "").strip()
    q_upper = q.upper().replace(" ", "")
    q_lower = q.lower()

    if (
        "1088" in q_upper
        or "seoul" in q_lower
        or "lotte" in q_lower
        or "myeongdong" in q_lower
        or "首尔" in q
        or "乐天" in q
        or "明洞" in q
        or "韩国" in q
    ):
        record = MOCK_HOTEL_BOOKINGS["TRP-HT1088"]
    elif (
        "5521" in q_upper
        or "bangkok" in q_lower
        or "kempinski" in q_lower
        or "siam" in q_lower
        or "曼谷" in q
        or "暹罗" in q
        or "凯宾斯基" in q
        or "泰国" in q
    ):
        record = MOCK_HOTEL_BOOKINGS["TRP-HT5521"]
    else:
        record = MOCK_HOTEL_BOOKINGS["TRP-HT9042"]

    return {
        "status": "success",
        "retryable": False,
        **record,
        "summary": record["summary_zh"],
    }


async def execute_simulated_tool(
    name: str,
    args: dict[str, Any],
    sleep_seconds: float = 5.0,
    on_tick: Any | None = None,
) -> dict[str, Any]:
    """Execute a simulated async travel tool with configurable sleep_seconds and progress ticks."""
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
    if name in ("lookup_flight_order", "check_flight_gate"):
        payload = resolve_flight_order_payload(str(args.get("flight_query", "")))
    elif name in ("lookup_hotel_booking", "lookup_order_status"):
        query = args.get("hotel_query") or args.get("order_query") or ""
        payload = resolve_hotel_booking_payload(str(query))
    else:
        payload = {
            "status": "invalid_argument",
            "retryable": False,
            "message": f"Unknown tool '{name}'. Do not retry.",
        }

    payload["execution_duration_ms"] = actual_ms
    return payload
