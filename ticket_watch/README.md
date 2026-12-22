# Hampstead Theatre returns alert

Sends a push notification to your phone (via [ntfy](https://ntfy.sh)) when a sold-out
performance of **Mother Russia** at Hampstead Theatre gets tickets back. Unrelated to the
fitness app.

It's a Google Apps Script, so it runs in your Google account every 5 minutes with nothing of
yours switched on. (It used to run on GitHub Actions, but GitHub ran the 5-minute schedule only
3 times in 20 hours.)

## Setup (easiest on a computer)

1. Go to [script.google.com](https://script.google.com) and click **New project**.
2. Delete what's in the editor and paste in all of [`Code.gs`](Code.gs).
3. On the `NTFY_TOPIC` line, replace `PUT-YOUR-TOPIC-HERE` with the topic you subscribe to in
   the ntfy app. Keep the quotes. Press **Ctrl+S** (or **Cmd+S**) to save.
4. In the toolbar, choose **setup** and click **Run**.
5. Google asks for permission the first time. It warns that the app isn't verified, because you
   just made it: click **Advanced**, then **Go to … (unsafe)**, then **Allow**. It needs to
   fetch web pages, run on a timer, and email you if ntfy fails.
6. Your phone gets a "Mother Russia watcher is on" push listing anything on sale right now.

Put the topic only in your Apps Script copy, never in this public repo: anyone who knows it can
read and post to it.

## What it does

- Alerts once when a performance goes from sold out to bookable, with a button to its booking
  page, and again if it sells and comes back.
- Tries ntfy three times, then emails you instead. ntfy limits each sending address, and Google
  shares its addresses between many users.
- Warns you after 3 failed checks in a row, and tells you when it recovers.
- Switches itself off after the last performance (6 Feb 2027), unless later dates are added.

## Changing or stopping it

- **Stop:** choose **stopWatching** in the toolbar and click **Run**.
- **See what it's doing:** open **Executions** in the left-hand menu.
- **Change it:** edit the settings at the top of the script, save, and run **setup** again.

## Limits

- Returns can sell between checks, or before you tap.
- The theatre's page is cached and can be hours out of date, so the script asks for a fresh copy
  each time (`?fresh=…`).
- It reads only the public show page. The booking site has bot protection, so the script just
  links to it, and can't tell whether a listed seat can really be bought online.

## Tests

```bash
node --test ticket_watch/test/code.test.mjs
```
