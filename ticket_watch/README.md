# Hampstead Theatre returns alert

Sends a push notification to your phone (via [ntfy](https://ntfy.sh)) when a sold-out
performance of **Mother Russia** at Hampstead Theatre gets tickets back.

Unrelated to the fitness app: it just borrows this repo's GitHub Actions.

## How it works

Hampstead puts returned tickets straight back on the
[production page](https://www.hampsteadtheatre.com/production/mother-russia/). Each
performance there shows a disabled **Sold Out** button, or a **Book tickets** /
**Selling Fast** link once seats are back. Every 5 minutes `.github/workflows/ticket-watch.yml`
runs `watch.py`, which:

1. fetches that one page and reads each performance's status,
2. compares it with the previous run (kept in the Actions cache),
3. pushes an urgent ntfy alert for any performance that went from sold out to bookable.
   Tapping it opens that performance's booking page, and there are "Book" buttons for up
   to three dates.

One alert per return. If the page can't be read 3 times in a row, you get a "watcher can't
read the theatre page" alert, and a "working again" one when it recovers. After the last
performance (6 Feb 2027) it does nothing.

## Setup (one time)

1. **Phone:** install the ntfy app (Play Store or F-Droid) and subscribe to a topic with a
   hard-to-guess name, e.g. `mother-russia-` plus some random characters. Anyone who knows
   the name can read and post to it, so treat it like a password.
2. **GitHub:** repo **Settings → Secrets and variables → Actions → New repository secret**:
   name `NTFY_TOPIC`, value the topic name. (Add `NTFY_TOKEN` as well only if you use a
   protected topic on your own ntfy server.)
3. **Merge to `main`.** GitHub runs scheduled workflows only from the default branch.
4. **Test it:** **Actions → ticket-watch → Run workflow**, tick *Only send a test
   notification*, and run it. Your phone should buzz within a few seconds.

Alerts are sent at ntfy's highest priority. To get them even on silent, allow the ntfy
app's urgent notifications to override Do Not Disturb in Android's settings.

## Limits

- GitHub often runs "every 5 minutes" schedules late, so expect 5–15 minutes between
  checks. Returns can sell within minutes, so book as soon as it buzzes.
- The theatre's page is cached, and the cached copy can be hours old: on 22 Dec it still
  listed two returns that had already sold. So the watcher adds a never-seen `?fresh=…`
  query string to get the page as the server renders it now. A link can still show nothing
  if someone booked those seats in the minutes before you tapped.
- The watcher reads only the public production page. The booking site
  (`my.hampsteadtheatre.com`) has bot protection, so the watcher never touches it; the
  links just open it on your phone.

## Running it locally / other shows

```bash
pip install -r ticket_watch/requirements.txt
DRY_RUN=1 python -m ticket_watch.watch            # check once, print instead of notify
NTFY_TOPIC=your-topic python -m ticket_watch.watch --test
python -m unittest ticket_watch.tests.test_watch
```

To watch another Hampstead production, set `PRODUCTION_URL`, `SHOW_NAME` and `WATCH_UNTIL`
in the workflow's "Check for tickets" step `env`. Other settings are listed at the top of
`watch.py`. To stop early: **Actions → ticket-watch → ⋯ → Disable workflow**.
