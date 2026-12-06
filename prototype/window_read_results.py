"""Short-lived authorized window text, kept outside chat turns and model history."""

import asyncio


WINDOW_READ_TTL = 120
WINDOW_READ_LIMIT = 8


class WindowReadResults:
    def __init__(self):
        self._entries: dict[tuple[str, str, str], tuple[asyncio.TimerHandle, str]] = {}

    def put(self, owner: str, chat_id: str, turn_id: str, text: str) -> None:
        key = owner, chat_id, turn_id
        self._discard(key)
        if len(self._entries) >= WINDOW_READ_LIMIT:
            self._discard(next(iter(self._entries)))
        expires = asyncio.get_running_loop().call_later(WINDOW_READ_TTL, self._discard, key)
        self._entries[key] = expires, text

    def get(self, owner: str, chat_id: str, turn_id: str) -> str | None:
        key = owner, chat_id, turn_id
        if (entry := self._entries.get(key)) is None:
            return None
        expires, text = entry
        if expires.when() <= asyncio.get_running_loop().time():
            self._discard(key)
            return None
        return text

    def _discard(self, key: tuple[str, str, str]) -> None:
        if (entry := self._entries.pop(key, None)) is not None:
            entry[0].cancel()

    def clear(self) -> None:
        for expires, _ in self._entries.values():
            expires.cancel()
        self._entries.clear()
