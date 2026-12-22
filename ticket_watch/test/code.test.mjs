// Runs Code.gs in Node with stand-ins for Google's services.
// node --test ticket_watch/test/code.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const here = new URL('.', import.meta.url);
const SOURCE = readFileSync(new URL('../Code.gs', here), 'utf8');
const PAGE = readFileSync(new URL('fixtures/production.html', here), 'utf8');
const NOW = '2026-12-20T17:00:00Z';

function load({ topic = 'test-topic', now = NOW, page = PAGE, ntfyDown = false } = {}) {
  const g = { now, page, ntfyDown, pushes: [], emails: [], pageUrls: [], props: {}, triggers: [] };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [g.now])); }
  }
  const context = vm.createContext({
    Date: FakeDate,
    console: { log() {}, warn() {} },
    UrlFetchApp: {
      fetch(url, options) {
        if (url.startsWith('https://ntfy.sh')) {
          if (g.ntfyDown) throw new Error('returned code 429');
          g.pushes.push(JSON.parse(options.payload));
          return {};
        }
        g.pageUrls.push(url);
        if (g.page instanceof Error) throw g.page;
        return { getContentText: () => g.page };
      },
    },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => g.props[k] ?? null,
      setProperty: (k, v) => { g.props[k] = v; },
      setProperties: (values) => Object.assign(g.props, values),
    }) },
    ScriptApp: {
      getProjectTriggers: () => [...g.triggers],
      deleteTrigger: (t) => { g.triggers = g.triggers.filter((x) => x !== t); },
      newTrigger: (name) => ({ timeBased: () => ({ everyMinutes: (minutes) => ({
        create: () => g.triggers.push({ minutes, getHandlerFunction: () => name }) }) }) }),
    },
    Utilities: {
      sleep() {},
      formatDate: (date, timeZone) => new Intl.DateTimeFormat('sv-SE', {
        timeZone, dateStyle: 'short', timeStyle: 'short' }).format(date),
    },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'me@example.com' }) },
    MailApp: { sendEmail: (to, subject, body) => {
      if (g.mailDown) throw new Error('mail failed');
      g.emails.push({ to, subject, body });
    } },
  });
  vm.runInContext(SOURCE.replace("NTFY_TOPIC = 'PUT-YOUR-TOPIC-HERE'", `NTFY_TOPIC = '${topic}'`), context);
  return Object.assign(g, { app: context });
}

const sellOut = (html, id) => html.replace(
  new RegExp(`<a href="[^"]*/${id}"[^>]*data-booking-status="general-booking">[^<]*</a>`),
  '<button type="button" class="btn sold-out" data-booking-status="general-booking" disabled>Sold Out</button>');

test('reads every performance and its status', () => {
  const g = load();
  const perfs = Object.fromEntries(g.app.parsePerformances(PAGE, new Date(NOW)).map((p) => [p.id, p]));
  assert.deepEqual(Object.keys(perfs).sort(), ['16090', '16100', '16120', '16121', '16140', '16160']);
  assert.equal(perfs['16100'].bookable, false);
  assert.equal(perfs['16100'].status, 'Sold Out');
  assert.equal(perfs['16100'].start, '2026-12-21 19:45');
  assert.equal(perfs['16120'].bookable, true);
  assert.equal(perfs['16120'].status, 'Book tickets');
  assert.equal(perfs['16121'].bookable, true);
  assert.equal(perfs['16121'].status, 'Selling Fast');
  assert.equal(perfs['16121'].url, 'https://my.hampsteadtheatre.com/16090/16121');
  assert.equal(perfs['16160'].bookable, false, 'members-only booking is not public');
  assert.equal(perfs['16140'].label, 'Wed 27 Jan 19:45 (captioned)');
});

test('alerts once per return, and again if it sells and comes back', () => {
  const g = load();
  g.app.checkTickets();
  assert.equal(g.pushes.length, 1);
  assert.equal(g.pushes[0].topic, 'test-topic');
  assert.equal(g.pushes[0].priority, 5);
  assert.equal(g.pushes[0].title, 'Mother Russia: tickets for 2 performances'); // not the past one
  assert.equal(g.pushes[0].click, 'https://my.hampsteadtheatre.com/16090/16120');
  assert.deepEqual(g.pushes[0].actions.map((a) => a.label), ['Book Sat 9 Jan 14:45', 'Book Sat 9 Jan 19:45']);

  g.app.checkTickets();
  assert.equal(g.pushes.length, 1);

  g.page = sellOut(PAGE, 16121);
  g.app.checkTickets();
  assert.equal(g.pushes.length, 1);

  g.page = PAGE;
  g.app.checkTickets();
  assert.equal(g.pushes.length, 2);
  assert.equal(g.pushes[1].title, 'Mother Russia: tickets for Sat 9 Jan 19:45');
});

test('asks for a page address the cache has not seen', () => {
  const g = load();
  g.app.checkTickets();
  g.now = '2026-12-20T17:05:00Z';
  g.app.checkTickets();
  assert.equal(new Set(g.pageUrls).size, 2);
  assert.match(g.pageUrls[0], /mother-russia\/\?fresh=\d+$/);
});

test('emails the alert when ntfy refuses it', () => {
  const g = load({ ntfyDown: true });
  g.app.checkTickets();
  assert.equal(g.emails.length, 1);
  assert.equal(g.emails[0].to, 'me@example.com');
  assert.match(g.emails[0].body, /https:\/\/my\.hampsteadtheatre\.com\/16090\/16120/);
  g.app.checkTickets();
  assert.equal(g.emails.length, 1);
});

test('retries the alert next time if ntfy and email both fail', () => {
  const g = load({ ntfyDown: true });
  g.mailDown = true;
  assert.throws(() => g.app.checkTickets(), /mail failed/);
  g.ntfyDown = false;
  g.app.checkTickets();
  assert.equal(g.pushes.length, 1);
});

test('warns once when the page is unreadable, then says it recovered', () => {
  const g = load();
  g.app.checkTickets();
  for (const page of [new Error('down'), '<html></html>', new Error('down'), new Error('down')]) {
    g.page = page;
    g.app.checkTickets();
  }
  assert.equal(g.pushes.length, 2);
  assert.match(g.pushes[1].title, /can't read/);
  g.page = PAGE;
  g.app.checkTickets();
  assert.equal(g.pushes.length, 3, 'no repeat ticket alert, just the recovery notice');
  assert.match(g.pushes[2].title, /working again/);
});

test('setup needs a topic, sends a first push and leaves one 5-minute trigger', () => {
  assert.throws(() => load({ topic: 'PUT-YOUR-TOPIC-HERE' }).app.setup(), /ntfy topic/);
  const g = load();
  g.app.setup();
  g.app.setup();
  assert.deepEqual(g.triggers.map((t) => [t.getHandlerFunction(), t.minutes]), [['checkTickets', 5]]);
  assert.match(g.pushes[0].message, /Checking 5 performances every 5 minutes\.\nOn sale right now:\nSat 9 Jan 14:45/);
  g.app.checkTickets();
  assert.equal(g.pushes.length, 2, 'dates already in the setup push are not repeated');
});

test('setup installs nothing if the page cannot be read', () => {
  const g = load({ page: '<html></html>' });
  assert.throws(() => g.app.setup(), /no performances/);
  assert.equal(g.triggers.length, 0);
});

test('switches itself off after the last performance', () => {
  for (const page of [PAGE, '<html></html>']) {
    const g = load();
    g.app.setup();
    g.now = '2027-02-06T19:45:00Z';
    g.page = page;
    g.app.checkTickets();
    assert.equal(g.triggers.length, 0);
    assert.equal(g.pushes.length, 1);
  }
});

test('keeps going if the run is extended', () => {
  const g = load();
  g.app.setup();
  g.now = '2027-02-06T19:45:00Z';
  g.page = PAGE.replace('data-instances-day="2027-01-09"', 'data-instances-day="2027-02-13"');
  g.app.checkTickets();
  assert.equal(g.triggers.length, 1);
});
