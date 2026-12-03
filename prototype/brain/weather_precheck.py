"""Weather-specific pre-routing for the Brain conversation orchestrator."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
import re

from brain.registry import WEATHER
from brain.trace_builder import _make_direct_trace
from brain.weather_flow import (
    BROWSER_POSITION_REQUIRED, WEATHER_PLACE_REQUIRED, WEATHER_TOPIC, weather_input,
)
from weather_forecast import forecast_focus
from weather_location import (
    BROWSER_REFERENCE, FACT_END, FORECAST_RANGE_REPLY, NO_LOOKUP, OTHER_REQUEST,
    OUTSIDE_FORECAST_DAY, PART_OF_DAY, PREFIX, coordinates, districts,
    forecast_details, forecast_reference, mentioned_district, period_from,
    place_text, referenced_kind, weather_coordinate_answer, weather_place_answer,
)
from weather_places import known_city


@dataclass(frozen=True)
class WeatherPrecheckResult:
    reply: str | None
    required: dict | None
    earlier: dict
    previous_weather: dict | None
    weather_versions: dict | None
    location: dict | None
    follow_forecast: bool


async def precheck_weather(
    moss, turn, *,
    text, weather_text, colloquial_text, plain, required, compound_request,
    ignore_memory, earlier, pending, pending_browser, day_follow, short_follow,
    previous_weather, choices, weather_versions, location, follow_forecast,
    nearby_location, configured_location, browser_location,
    retain_weather_memory, request_place, finish_weather, _record_done,
    clarification_lifetime,
) -> WeatherPrecheckResult:
    """Resolve direct weather replies and return state for the general router."""

    def done(reply=None):
        return WeatherPrecheckResult(
            reply, required, earlier, previous_weather, weather_versions, location, follow_forecast,
        )

    if not required and not NO_LOOKUP.search(text):
        unprefixed = PREFIX.sub("", weather_text.strip())
        lookup_text = re.sub(r"^((?:今天|明天|后天|现在|当前|这会儿)?\s*)(?:本地|当地)", r"\1这里", unprefixed)
        if lookup_text == unprefixed:
            lookup_text = weather_text
        explicit_place, follow_forecast = forecast_reference(lookup_text)
        structured_name, part_of_day, direct_forecast = forecast_details(lookup_text)
        matched_pending = False
        pending_name = ""
        if pending and not direct_forecast:
            if day_follow:
                if day_follow[1] == "大后天":
                    return done(FORECAST_RANGE_REPLY)
                retain_weather_memory({}, weather_clarification={**pending, "period": period_from(text, pending["period"])})
                return done(WEATHER_PLACE_REQUIRED)
            if pending_browser:
                if not nearby_location:
                    retain_weather_memory({}, weather_clarification=pending)
                    return done(BROWSER_POSITION_REQUIRED)
                location = nearby_location
            else:
                try:
                    location = weather_coordinate_answer(plain)
                except ValueError as error:
                    retain_weather_memory({}, weather_clarification=pending)
                    return done(str(error))
                if not location:
                    pending_name = weather_place_answer(plain)
            matched_pending = bool(location or pending_name)
        follow_forecast = follow_forecast or bool(explicit_place and direct_forecast and not structured_name)
        kind = referenced_kind(text) if explicit_place and follow_forecast else None
        if follow_forecast and explicit_place and (not previous_weather or kind and previous_weather.get("location_kind") != kind):
            earlier = moss._last_weather_turn(turn["chat_id"], turn["id"], kind)
            previous_weather, choices, weather_versions = weather_input(moss, earlier, ignore_memory)
            if ignore_memory and previous_weather and previous_weather.get("location_kind") == "configured":
                previous_weather, choices, weather_versions = None, {}, None
        if choices and not explicit_place and earlier.get("replied_at") and (
            datetime.fromisoformat(turn["created_at"]) - datetime.fromisoformat(earlier["replied_at"]) > clarification_lifetime
        ):
            choices = {}
        if choices and not matched_pending:
            q_match = text.strip(" 。，、？?！!").removesuffix("的")
            selected = [item for item in choices["choices"] if q_match and q_match in item["name"]]
            if len(selected) == 1:
                location = {**selected[0], "kind": selected[0].get("kind", "district")}
        choice_matched = bool(location and not matched_pending)
        part_followup = bool(
            previous_weather and part_of_day
            and re.fullmatch(r"(?:那|那么)?(?:今天|明天|后天)?(?:" + PART_OF_DAY.pattern + r")(?:怎么样|如何|呢)?[？?。！!]*", text.strip())
        )
        if part_followup:
            follow_forecast = True
        if WEATHER_TOPIC.search(text) and not (explicit_place and follow_forecast):
            try:
                explicit_coordinates = coordinates(text)
            except ValueError as error:
                moss._update(moss._get(turn["id"]), weather_request_kind="coordinates")
                return done(str(error))
            if explicit_coordinates:
                location = explicit_coordinates
                choice_matched = False
        name = pending_name or (structured_name if direct_forecast else place_text(lookup_text))
        if explicit_place and follow_forecast:
            name = ""
        elif FACT_END.search(text):
            name = mentioned_district(text) or name
        if BROWSER_REFERENCE.search(name):
            name = ""
        asks_browser = bool(not explicit_place and BROWSER_REFERENCE.search(lookup_text) and (direct_forecast or WEATHER_TOPIC.search(text)))
        if asks_browser and not (name or location):
            if not nearby_location:
                return done(request_place(BROWSER_POSITION_REQUIRED, part_of_day, forecast_focus(text)))
            location = nearby_location
        anchored = bool(explicit_place or day_follow or part_followup or text.lstrip().startswith(("那", "再看")))
        if configured_location and direct_forecast and not anchored and not (name or location) and not ignore_memory:
            location = configured_location
        unresolved_forecast = (
            follow_forecast and not (name or location or nearby_location and not explicit_place)
            and (not previous_weather or explicit_place and not previous_weather.get("city"))
        )
        if unresolved_forecast or (day_follow and choices):
            if choices and choices.get("choices"):
                choices = {**choices, "period": period_from(text, choices["period"])}
                names = "、".join(item["name"] for item in choices["choices"][:5])
                retain_weather_memory(
                    weather_versions, weather_choices=choices,
                    weather_request_kind=earlier.get("weather_request_kind"), _weather_memory_versions=weather_versions,
                )
                return done(f"上次查到了多个同名地点，包括{names}。你指的是哪一个？")
            return done(request_place(WEATHER_PLACE_REQUIRED, part_of_day, forecast_focus(text)))
        if day_follow and weather_versions is None and not asks_browser:
            return done(request_place(WEATHER_PLACE_REQUIRED, part_of_day, forecast_focus(text)))
        place_follow = short_follow and previous_weather and not day_follow and short_follow[1]
        if place_follow and (known_city(place_follow) or districts(place_follow, previous_weather) or place_follow.endswith(("区", "县", "市", "旗"))):
            name = place_follow
        cleared_preference = (
            not (name or location) and not anchored and direct_forecast and previous_weather
            and previous_weather.get("location_kind") == "configured"
        )
        if cleared_preference:
            location = browser_location
            if not location:
                return done(request_place(WEATHER_PLACE_REQUIRED, part_of_day, forecast_focus(text)))
        elif not (name or location) and previous_weather and previous_weather.get("city") and (
            follow_forecast or direct_forecast or day_follow and previous_weather.get("simple", True)
        ):
            name = previous_weather["city"]
            if previous_weather.get("location_kind") == "browser":
                location = browser_location if explicit_place else nearby_location
                if not location:
                    return done(request_place(
                        BROWSER_POSITION_REQUIRED, part_of_day or previous_weather.get("part_of_day"),
                        forecast_focus(text) or previous_weather.get("focus", []),
                    ))
            elif "latitude" in previous_weather:
                location = {
                    "name": name, "latitude": previous_weather["latitude"], "longitude": previous_weather["longitude"],
                    "kind": previous_weather.get("location_kind", "city"), "parent": previous_weather.get("parent"),
                }
        if not compound_request and OUTSIDE_FORECAST_DAY.search(weather_text) and WEATHER_TOPIC.search(weather_text) and not OTHER_REQUEST.search(colloquial_text):
            return done(FORECAST_RANGE_REPLY)
        if not (name or location or explicit_place or day_follow or choices or previous_weather) and nearby_location and direct_forecast:
            location = nearby_location
        if direct_forecast and not (name or location):
            return done(request_place(WEATHER_PLACE_REQUIRED, part_of_day, forecast_focus(text)))
        if not compound_request and (name or location) and (direct_forecast or not OTHER_REQUEST.search(text)):
            if OUTSIDE_FORECAST_DAY.search(weather_text):
                return done(FORECAST_RANGE_REPLY)
            lookup_previous = previous_weather if previous_weather and not location and len(districts(name)) > 1 else None
            preference_used = configured_location is not None and location is configured_location
            from_previous = previous_weather and not asks_browser and not preference_used and not cleared_preference and (
                day_follow or place_follow or follow_forecast or lookup_previous or direct_forecast and not structured_name
            )
            versions = (weather_versions or {}) if choice_matched or from_previous else {}
            inherited = (
                pending["period"] if matched_pending else choices.get("period") if choice_matched else
                previous_weather["period"] if from_previous else
                "today" if part_of_day or re.search(r"下[雨雪]|带伞|雨量|降雨|降水|穿衣|穿什么|怎么穿", text) else "current"
            )
            if matched_pending:
                part_of_day = pending["part_of_day"]
            elif choice_matched and not part_of_day:
                part_of_day = choices.get("part_of_day")
            if day_follow and not part_of_day:
                part_of_day = previous_weather.get("part_of_day") if previous_weather and not asks_browser else None
            period = inherited if matched_pending else period_from(weather_text, inherited)
            if part_of_day and period == "current":
                period = "today"
            focus = pending["focus"] if matched_pending else forecast_focus(weather_text) if direct_forecast else choices.get("focus", []) if choice_matched else []
            if not focus and from_previous and (day_follow or part_followup):
                focus = previous_weather.get("focus") or []
            part = part_of_day if direct_forecast or matched_pending or choice_matched or part_followup or day_follow else None
            reply_out = await finish_weather(name, period, versions, location=location, previous=lookup_previous, part_of_day=part, focus=focus)
            _record_done(trace=_make_direct_trace(["get_weather"]))
            return done(reply_out)
        if follow_forecast and location and OTHER_REQUEST.search(text):
            required = WEATHER
        if day_follow and not previous_weather and earlier.get("media"):
            return done(f"{day_follow[1]}要查什么？说一下地点或具体安排。")

    return done()
