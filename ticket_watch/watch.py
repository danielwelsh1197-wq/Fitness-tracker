"""Push an ntfy alert when a sold-out Hampstead Theatre performance gets tickets back.

Hampstead releases returned tickets straight onto the production's web page. Each
performance there has a "general booking" control: a disabled "Sold Out" button
while it's full, and a link to the booking site ("Book tickets" / "Selling Fast")
once seats are on sale. This script reads that page, compares it with the previous
run, and notifies only when a performance flips from not bookable to bookable, so
a return that stays on sale doesn't buzz your phone every five minutes.

Run:  python -m ticket_watch.watch          (check once)
      python -m ticket_watch.watch --test   (send a test notification)

Environment:
  NTFY_TOPIC       required: the ntfy topic you subscribe to on your phone
  NTFY_SERVER      default https://ntfy.sh
  NTFY_TOKEN       optional access token, for a protected topic
  NTFY_PRIORITY    1-5 or min/low/default/high/urgent; default urgent
  PRODUCTION_URL   default the Mother Russia page
  SHOW_NAME        default "Mother Russia"
  WATCH_UNTIL      YYYY-MM-DD last performance; after it the script does nothing
  STATE_FILE       default ticket_watch_state.json
  DRY_RUN=1        print the notification instead of sending it
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from dataclasses import dataclass
from datetime import date, datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import requests
from bs4 import BeautifulSoup

LONDON = ZoneInfo("Europe/London")
DEFAULT_URL = "https://www.hampsteadtheatre.com/production/mother-russia/"
DEFAULT_SHOW = "Mother Russia"
DEFAULT_UNTIL = "2027-02-06"
USER_AGENT = "hampstead-returns-watch/1.0 (personal ticket alert; one request per 5 min)"

# Consecutive failed checks before a "watcher is broken" alert (~15 min at 5-min cron).
FAILURE_ALERT_THRESHOLD = 3
MAX_ACTION_BUTTONS = 3  # ntfy's limit
MAX_LISTED = 10  # performances spelled out in one alert
BOOKING_LINK = re.compile(r"my\.hampsteadtheatre\.com/(\d+)/(\d+)")


@dataclass(frozen=True)
class Performance:
    key: str  # Tessitura performance id when there's a booking link
    starts_at: datetime
    available: bool
    booking_url: str | None
    status_text: str  # e.g. "Sold Out", "Book tickets", "Selling Fast"
    notes: tuple[str, ...] = ()  # e.g. ("captioned",)

    @property
    def label(self) -> str:
        text = f"{self.starts_at:%a} {self.starts_at.day} {self.starts_at:%b %Y %H:%M}"
        return f"{text} ({', '.join(self.notes)})" if self.notes else text


def _statuses(tag) -> list[str]:
    return (tag.get("data-booking-status") or "").split()


def _is_live_link(tag) -> bool:
    classes = tag.get("class") or []
    return (
        tag.name == "a"
        and bool(tag.get("href"))
        and "sold-out" not in classes
        and not tag.has_attr("disabled")
    )


def parse_performances(html: str, now: datetime) -> list[Performance]:
    """Every performance listed on a Hampstead production page, with its status.

    A performance counts as available only if its general-booking control is a live
    booking link and public booking has opened (members' priority booking doesn't count).
    """
    soup = BeautifulSoup(html, "html.parser")
    perfs: dict[str, Performance] = {}
    for row in soup.select("li[data-booking-row]"):
        day_item = row.find_parent("li", attrs={"data-instances-day": True})
        booking = row.find("cog-booking")
        if day_item is None or booking is None or not row.get("data-time"):
            continue
        starts_at = datetime.strptime(
            f"{day_item['data-instances-day']} {row['data-time']}", "%Y-%m-%d %H:%M"
        ).replace(tzinfo=LONDON)

        controls = booking.find_all(["a", "button"])
        general = [c for c in controls if "general-booking" in _statuses(c)]
        links = [c["href"] for c in controls if c.get("href") and BOOKING_LINK.search(c["href"])]
        booking_url = links[0] if links else None

        onsale = booking.get("general-onsale-time", "")
        public_open = not onsale.isdigit() or int(onsale) <= now.timestamp()
        live = [c for c in general if _is_live_link(c)]
        available = public_open and bool(live)

        if live:
            booking_url = live[0]["href"]
            status_text = live[0].get_text(strip=True)
        elif general:
            status_text = general[0].get_text(strip=True)
        else:
            status_text = "Unknown"

        match = BOOKING_LINK.search(booking_url or "")
        key = match.group(2) if match else starts_at.strftime("%Y-%m-%d %H:%M")
        notes = tuple(n for n in (row.get("data-access") or "").split() if n)
        perfs[key] = Performance(key, starts_at, available, booking_url, status_text, notes)
    return sorted(perfs.values(), key=lambda p: p.starts_at)


def load_state(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def save_state(path: Path, state: dict) -> None:
    path.write_text(json.dumps(state, indent=2, sort_keys=True))


def newly_available(perfs: list[Performance], previous: dict, now: datetime) -> list[Performance]:
    """Upcoming performances that are bookable now but weren't at the last check."""
    was_available = previous.get("available", {})
    return [
        p for p in perfs
        if p.available and p.starts_at > now and not was_available.get(p.key, False)
    ]


def build_alert(show: str, perfs: list[Performance], page_url: str) -> dict:
    """ntfy JSON-publish fields for a 'tickets available' alert."""
    n = len(perfs)
    lines = [f"{p.label}: {p.status_text}" for p in perfs[:MAX_LISTED]]
    if n > MAX_LISTED:
        lines.append(f"...and {n - MAX_LISTED} more")
    lines.append("Returns go fast: tap to book.")
    lines.append("Can't book online? Box office 020 7722 9301 (Mon-Sat 10:30-18:30).")
    actions = [
        {"action": "view", "label": f"Book {p.starts_at.day} {p.starts_at:%b %H:%M}", "url": p.booking_url}
        for p in perfs if p.booking_url
    ][:MAX_ACTION_BUTTONS]
    return {
        "title": f"{show}: tickets available for {n} performance{'s' if n != 1 else ''}",
        "message": "\n".join(lines),
        "tags": ["tada", "performing_arts"],
        "click": perfs[0].booking_url or page_url,
        "actions": actions,
    }


def publish(fields: dict, priority: str | int) -> None:
    topic = os.environ.get("NTFY_TOPIC", "").strip()
    payload = {"topic": topic, "priority": _priority(priority), **fields}
    if os.environ.get("DRY_RUN"):
        print("DRY_RUN, would publish:\n" + json.dumps(payload, indent=2))
        return
    if not topic:
        sys.exit("NTFY_TOPIC is not set")
    server = os.environ.get("NTFY_SERVER", "").strip() or "https://ntfy.sh"
    headers = {}
    if token := os.environ.get("NTFY_TOKEN", "").strip():
        headers["Authorization"] = f"Bearer {token}"
    resp = requests.post(server.rstrip("/"), json=payload, headers=headers, timeout=20)
    resp.raise_for_status()


_PRIORITY_NAMES = {"min": 1, "low": 2, "default": 3, "high": 4, "urgent": 5, "max": 5}


def _priority(value: str | int) -> int:
    if isinstance(value, int):
        return value
    value = value.strip().lower()
    return int(value) if value.isdigit() else _PRIORITY_NAMES.get(value, 5)


def fresh_url(url: str, now: datetime) -> str:
    """The page URL with a query string the theatre's page cache hasn't seen.

    The site serves a cached copy by default, and it can be hours old: on 22 Dec 2026 it
    still listed two returns that had already sold, while a fresh copy listed two other
    dates. A request-header no-cache doesn't get past it; an unseen query string does.
    """
    return f"{url}{'&' if '?' in url else '?'}fresh={int(now.timestamp())}"


def fetch(url: str, now: datetime) -> str:
    resp = requests.get(fresh_url(url, now), headers={"User-Agent": USER_AGENT}, timeout=30)
    resp.raise_for_status()
    return resp.text


def check(url: str, show: str, state: dict, now: datetime, priority: str) -> dict:
    """One check. Returns the new state; sends alerts as a side effect."""
    try:
        perfs = parse_performances(fetch(url, now), now)
        if not perfs:
            raise ValueError("no performances found on the page: has its layout changed?")
    except (requests.RequestException, ValueError) as exc:
        failures = state.get("failures", 0) + 1
        print(f"Check failed ({failures} in a row): {exc}", file=sys.stderr)
        if failures == FAILURE_ALERT_THRESHOLD:
            publish({
                "title": f"{show} watcher can't read the theatre page",
                "message": f"{failures} checks in a row failed. Last error: {exc}\n"
                           "Check the ticket-watch workflow logs on GitHub.",
                "tags": ["warning"],
                "click": url,
            }, "default")
        return {**state, "failures": failures}

    if state.get("failures", 0) >= FAILURE_ALERT_THRESHOLD:
        try:  # nice to know, but must never block a ticket alert below
            publish({"title": f"{show} watcher is working again", "message": "Back to normal.",
                     "tags": ["white_check_mark"], "click": url}, "low")
        except requests.RequestException as exc:
            print(f"Couldn't send the 'working again' notice: {exc}", file=sys.stderr)

    upcoming = [p for p in perfs if p.starts_at > now]
    fresh = newly_available(perfs, state, now)
    bookable = [p for p in upcoming if p.available]
    print(f"{len(upcoming)} upcoming performances, {len(bookable)} bookable, {len(fresh)} newly bookable")
    for p in bookable:
        print(f"  bookable: {p.label}: {p.status_text} {p.booking_url or ''}")
    if fresh:
        publish(build_alert(show, fresh, url), priority)

    return {
        "available": {p.key: p.available for p in upcoming},
        "checked_at": now.isoformat(timespec="seconds"),
        "failures": 0,
    }


def main(argv: list[str] | None = None) -> int:
    args = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    args.add_argument("--test", action="store_true", help="send a test notification and exit")
    opts = args.parse_args(argv)

    url = os.environ.get("PRODUCTION_URL", "").strip() or DEFAULT_URL
    show = os.environ.get("SHOW_NAME", "").strip() or DEFAULT_SHOW
    priority = os.environ.get("NTFY_PRIORITY", "").strip() or "urgent"
    state_path = Path(os.environ.get("STATE_FILE", "").strip() or "ticket_watch_state.json")
    now = datetime.now(timezone.utc).astimezone(LONDON)
    if not os.environ.get("NTFY_TOPIC", "").strip() and not os.environ.get("DRY_RUN"):
        sys.exit("NTFY_TOPIC is not set: add it as a repository secret (see ticket_watch/README.md)")

    if opts.test:
        publish({"title": f"{show} watcher: test alert",
                 "message": "Notifications are working. You'll get one like this, but louder, "
                            "when tickets come back.",
                 "tags": ["performing_arts"], "click": url}, priority)
        print("Test notification sent")
        return 0

    until = os.environ.get("WATCH_UNTIL", "").strip() or DEFAULT_UNTIL
    if now.date() > date.fromisoformat(until):
        print(f"{show} closed on {until}; nothing to watch. Disable the ticket-watch workflow.")
        return 0

    state = check(url, show, load_state(state_path), now, priority)
    save_state(state_path, state)
    return 0


if __name__ == "__main__":
    sys.exit(main())
