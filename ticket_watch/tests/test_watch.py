import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

import requests

from ticket_watch import watch
from ticket_watch.watch import LONDON

FIXTURE = (Path(__file__).parent / "fixtures" / "production.html").read_text(encoding="utf-8")
NOW = datetime(2026, 12, 20, 17, 0, tzinfo=LONDON)
URL = "https://www.hampsteadtheatre.com/production/mother-russia/"


def by_key(perfs):
    return {p.key: p for p in perfs}


class ParseTest(unittest.TestCase):
    def setUp(self):
        self.perfs = by_key(watch.parse_performances(FIXTURE, NOW))

    def test_finds_every_performance_keyed_by_tessitura_id(self):
        self.assertEqual(set(self.perfs), {"16100", "16140", "16120", "16121", "16160", "16090"})

    def test_sold_out_is_not_available_but_keeps_booking_link(self):
        p = self.perfs["16100"]
        self.assertFalse(p.available)
        self.assertEqual(p.status_text, "Sold Out")
        self.assertEqual(p.booking_url, "https://my.hampsteadtheatre.com/16090/16100")
        self.assertEqual(p.starts_at, datetime(2026, 12, 21, 19, 45, tzinfo=LONDON))

    def test_book_tickets_and_selling_fast_are_available(self):
        self.assertTrue(self.perfs["16120"].available)
        self.assertEqual(self.perfs["16120"].status_text, "Book tickets")
        self.assertTrue(self.perfs["16121"].available)
        self.assertEqual(self.perfs["16121"].status_text, "Selling Fast")

    def test_members_only_priority_booking_is_not_available(self):
        self.assertFalse(self.perfs["16160"].available)

    def test_access_notes_appear_in_label(self):
        self.assertEqual(self.perfs["16140"].notes, ("captioned",))
        self.assertEqual(self.perfs["16140"].label, "Wed 27 Jan 2027 19:45 (captioned)")
        self.assertEqual(self.perfs["16120"].label, "Sat 9 Jan 2027 14:45")

    def test_sorted_by_start_time(self):
        perfs = watch.parse_performances(FIXTURE, NOW)
        self.assertEqual(perfs, sorted(perfs, key=lambda p: p.starts_at))

    def test_page_without_performances_parses_to_nothing(self):
        self.assertEqual(watch.parse_performances("<html><body>Sold out</body></html>", NOW), [])


class NewlyAvailableTest(unittest.TestCase):
    def setUp(self):
        self.perfs = watch.parse_performances(FIXTURE, NOW)

    def test_first_run_reports_everything_bookable_and_skips_the_past(self):
        fresh = watch.newly_available(self.perfs, {}, NOW)
        self.assertEqual([p.key for p in fresh], ["16120", "16121"])  # not past 16090

    def test_still_available_does_not_alert_again(self):
        state = {"available": {"16120": True, "16121": True}}
        self.assertEqual(watch.newly_available(self.perfs, state, NOW), [])

    def test_sold_out_then_returned_alerts(self):
        state = {"available": {"16120": False, "16121": True}}
        self.assertEqual([p.key for p in watch.newly_available(self.perfs, state, NOW)], ["16120"])


class AlertTest(unittest.TestCase):
    def test_alert_links_to_booking_and_caps_buttons(self):
        perfs = [p for p in watch.parse_performances(FIXTURE, NOW) if p.booking_url]
        alert = watch.build_alert("Mother Russia", perfs, URL)
        self.assertEqual(alert["title"], f"Mother Russia: tickets available for {len(perfs)} performances")
        self.assertEqual(alert["click"], perfs[0].booking_url)
        self.assertEqual(len(alert["actions"]), watch.MAX_ACTION_BUTTONS)
        self.assertEqual(alert["actions"][0]["label"], "Book 12 Dec 19:45")
        self.assertIn("Sat 9 Jan 2027 14:45: Book tickets", alert["message"])

    def test_single_performance_title(self):
        perf = by_key(watch.parse_performances(FIXTURE, NOW))["16121"]
        self.assertEqual(watch.build_alert("Mother Russia", [perf], URL)["title"],
                         "Mother Russia: tickets available for 1 performance")

    def test_priority_names(self):
        self.assertEqual(watch._priority("urgent"), 5)
        self.assertEqual(watch._priority("high"), 4)
        self.assertEqual(watch._priority("2"), 2)


class FetchTest(unittest.TestCase):
    def test_skips_the_theatres_page_cache_with_a_fresh_query_string(self):
        self.assertEqual(watch.fresh_url(URL, NOW), f"{URL}?fresh={int(NOW.timestamp())}")
        self.assertEqual(watch.fresh_url(URL + "?a=1", NOW), f"{URL}?a=1&fresh={int(NOW.timestamp())}")

    def test_fetch_requests_the_fresh_url(self):
        with mock.patch.object(watch.requests, "get") as get:
            get.return_value.text = "<html></html>"
            self.assertEqual(watch.fetch(URL, NOW), "<html></html>")
        self.assertEqual(get.call_args.args[0], watch.fresh_url(URL, NOW))


class CheckTest(unittest.TestCase):
    def run_check(self, state, html=FIXTURE, error=None):
        fetch = mock.patch.object(watch, "fetch", side_effect=error, return_value=html)
        with fetch, mock.patch.object(watch, "publish") as publish, mock.patch("builtins.print"):
            new_state = watch.check(URL, "Mother Russia", state, NOW, "urgent")
        return new_state, publish

    def test_alerts_once_for_new_returns_and_records_state(self):
        state, publish = self.run_check({"available": {"16120": False, "16121": False}})
        publish.assert_called_once()
        fields, priority = publish.call_args.args
        self.assertEqual(priority, "urgent")
        self.assertIn("2 performances", fields["title"])
        self.assertEqual(state["available"]["16120"], True)
        self.assertNotIn("16090", state["available"])  # past performances dropped
        self.assertEqual(state["failures"], 0)

        _, publish = self.run_check(state)
        publish.assert_not_called()

    def test_failures_alert_once_at_threshold_then_recover(self):
        state = {"available": {"16120": True, "16121": True}}
        for n in range(1, watch.FAILURE_ALERT_THRESHOLD + 2):
            state, publish = self.run_check(state, error=requests.ConnectionError("down"))
            self.assertEqual(state["failures"], n)
            self.assertEqual(publish.called, n == watch.FAILURE_ALERT_THRESHOLD)
        self.assertEqual(state["available"], {"16120": True, "16121": True})  # kept

        state, publish = self.run_check(state)
        publish.assert_called_once()
        self.assertIn("working again", publish.call_args.args[0]["title"])
        self.assertEqual(state["failures"], 0)

    def test_layout_change_counts_as_failure(self):
        state, publish = self.run_check({}, html="<html></html>")
        self.assertEqual(state["failures"], 1)
        publish.assert_not_called()


if __name__ == "__main__":
    unittest.main()
