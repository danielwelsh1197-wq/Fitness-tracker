/**
 * Mother Russia returns alert (Google Apps Script)
 *
 * Checks Hampstead Theatre's page every 5 minutes and sends an ntfy push when a
 * sold-out performance becomes bookable.
 *
 * To start it: put your ntfy topic on the line below, save, choose "setup" in the
 * toolbar and click Run. To stop it: run "stopWatching".
 */
const NTFY_TOPIC = 'PUT-YOUR-TOPIC-HERE';

const SHOW = 'Mother Russia';
const PAGE_URL = 'https://www.hampsteadtheatre.com/production/mother-russia/';
const LAST_PERFORMANCE = '2027-02-06 19:45'; // London time; it switches itself off after this
const EVERY_MINUTES = 5; // Google allows 1, 5, 10, 15 or 30
const FAILURES_BEFORE_WARNING = 3;
const BOX_OFFICE = "Can't book online? Box office 020 7722 9301 (Mon-Sat 10:30-18:30).";

/** Run this once. Reads the page, sends a first notification, starts the 5-minute checks. */
function setup() {
  if (!NTFY_TOPIC || NTFY_TOPIC === 'PUT-YOUR-TOPIC-HERE') {
    throw new Error('Put your ntfy topic name in NTFY_TOPIC at the top of the script, save, then run setup again.');
  }
  stopWatching();
  const now = new Date();
  const upcoming = readPage(now).filter(function (p) { return p.start > londonTime(now); });
  const open = upcoming.filter(function (p) { return p.bookable; });

  const note = open.length ? ticketAlert(open) : { click: PAGE_URL };
  note.title = SHOW + ' watcher is on';
  note.message = 'Checking ' + upcoming.length + ' performances every ' + EVERY_MINUTES + ' minutes.\n' +
    (open.length ? 'On sale right now:\n' + note.message : 'All sold out right now.');
  note.tags = ['white_check_mark'];
  note.priority = 5; // as loud as a real alert, so you know what to listen for
  const sentBy = send(note);

  rememberOpen(open);
  ScriptApp.newTrigger('checkTickets').timeBased().everyMinutes(EVERY_MINUTES).create();
  console.log('Watching ' + upcoming.length + ' performances, ' + open.length +
    ' on sale now. First notification sent by ' + sentBy + '.');
}

/** Run this to stop the checks. */
function stopWatching() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === 'checkTickets') ScriptApp.deleteTrigger(trigger);
  });
}

/** Google runs this every 5 minutes. */
function checkTickets() {
  const now = new Date();
  const runOver = londonTime(now) >= LAST_PERFORMANCE;
  const store = PropertiesService.getScriptProperties();
  const failures = Number(store.getProperty('failures') || 0);

  let upcoming;
  try {
    upcoming = readPage(now).filter(function (p) { return p.start > londonTime(now); });
  } catch (err) {
    if (runOver) return stopWatching();
    console.warn('Check failed (' + (failures + 1) + ' in a row): ' + err.message);
    if (failures + 1 === FAILURES_BEFORE_WARNING) {
      send({
        title: SHOW + " watcher can't read the theatre page",
        message: FAILURES_BEFORE_WARNING + ' checks in a row failed, so you may miss returns. ' +
          'Last error: ' + err.message,
        tags: ['warning'], priority: 3, click: PAGE_URL,
      });
    }
    store.setProperty('failures', String(failures + 1));
    return;
  }
  // Keeps going if the run is extended again and later dates are on the page.
  if (runOver && !upcoming.length) return stopWatching();

  const open = upcoming.filter(function (p) { return p.bookable; });
  const before = JSON.parse(store.getProperty('open') || '[]');
  const fresh = open.filter(function (p) { return before.indexOf(p.id) === -1; });
  console.log(upcoming.length + ' upcoming, ' + open.length + ' on sale, ' + fresh.length + ' new' +
    open.map(function (p) { return '\n  ' + p.label + ': ' + p.status; }).join(''));

  // If this throws, nothing is remembered, so the next check tries the alert again.
  if (fresh.length) send(ticketAlert(fresh));
  rememberOpen(open);

  if (failures >= FAILURES_BEFORE_WARNING) {
    send({ title: SHOW + ' watcher is working again', message: 'Back to normal.',
      tags: ['white_check_mark'], priority: 2, click: PAGE_URL });
  }
}

function rememberOpen(open) {
  PropertiesService.getScriptProperties().setProperties({
    open: JSON.stringify(open.map(function (p) { return p.id; })),
    failures: '0',
  });
}

function ticketAlert(perfs) {
  const lines = perfs.slice(0, 10).map(function (p) { return p.label + ': ' + p.status; });
  if (perfs.length > 10) lines.push('...and ' + (perfs.length - 10) + ' more');
  return {
    title: SHOW + ': tickets for ' + (perfs.length === 1 ? perfs[0].label : perfs.length + ' performances'),
    message: lines.concat('Returns go fast: tap to book.', BOX_OFFICE).join('\n'),
    tags: ['tada', 'performing_arts'],
    priority: 5,
    click: perfs[0].url,
    actions: perfs.slice(0, 3).map(function (p) { // ntfy allows three buttons
      return { action: 'view', label: 'Book ' + p.label.replace(/ \(.*/, ''), url: p.url };
    }),
  };
}

/**
 * Sends by ntfy, or by email to yourself if ntfy refuses three times. ntfy.sh limits each
 * sending address, and Apps Script's addresses are shared with other Google users.
 */
function send(note) {
  let problem;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      UrlFetchApp.fetch('https://ntfy.sh/', {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify(Object.assign({ topic: NTFY_TOPIC }, note)),
      });
      return 'ntfy';
    } catch (err) {
      problem = err.message;
      console.warn('ntfy attempt ' + attempt + ' failed: ' + problem);
      if (attempt < 3) Utilities.sleep(2000 * attempt);
    }
  }
  const links = (note.actions || []).map(function (a) { return a.label + ': ' + a.url; });
  MailApp.sendEmail(Session.getEffectiveUser().getEmail(), note.title,
    [note.message].concat(links, 'Page: ' + PAGE_URL, '', 'Emailed because ntfy failed: ' + problem).join('\n'));
  return 'email';
}

function readPage(now) {
  // The theatre serves a cached page that can be hours old. An address its cache hasn't
  // seen before gets the current one.
  const html = UrlFetchApp.fetch(PAGE_URL + '?fresh=' + now.getTime()).getContentText();
  const perfs = parsePerformances(html, now);
  if (!perfs.length) throw new Error('no performances found on the page (has its layout changed?)');
  return perfs;
}

/**
 * Every performance on the page. Each has a "general-booking" control: a disabled
 * "Sold Out" button, or a link ("Book tickets" / "Selling Fast") when seats are on sale.
 */
function parsePerformances(html, now) {
  const perfs = [];
  html.split('data-instances-day="').slice(1).forEach(function (dayHtml) {
    const day = dayHtml.slice(0, 10);
    dayHtml.split('data-booking-row').slice(1).forEach(function (rowHtml) {
      const rowTag = rowHtml.slice(0, rowHtml.indexOf('>'));
      const time = attribute(rowTag, 'data-time');
      const booking = /<cog-booking([^>]*)>([\s\S]*?)<\/cog-booking>/.exec(rowHtml);
      if (!time || !booking) return;

      const controls = bookingControls(booking[2]);
      const general = controls.filter(function (c) { return c.statuses.indexOf('general-booking') !== -1; });
      if (!general.length) return;
      const live = general.filter(function (c) { return c.live; })[0];
      const linked = live || controls.filter(function (c) { return c.href; })[0];
      const url = linked ? linked.href : PAGE_URL;
      const id = /my\.hampsteadtheatre\.com\/\d+\/(\d+)/.exec(url);

      // Until public booking opens, the link only works for members.
      const opens = Number(attribute(booking[1], 'general-onsale-time') || 0);
      perfs.push({
        id: id ? id[1] : day + ' ' + time,
        start: day + ' ' + time, // London time; sorts and compares as text
        label: performanceLabel(day, time, attribute(rowTag, 'data-access')),
        bookable: Boolean(live) && opens * 1000 <= now.getTime(),
        status: (live || general[0]).text,
        url: url,
      });
    });
  });
  return perfs;
}

function bookingControls(html) {
  const controls = [];
  const pattern = /<(a|button)\b([^>]*)>([\s\S]*?)<\/\1>/g;
  let match;
  while ((match = pattern.exec(html))) {
    const href = attribute(match[2], 'href').replace(/&amp;/g, '&');
    const soldOut = / sold-out /.test(' ' + attribute(match[2], 'class') + ' ');
    const disabled = /\sdisabled\b/.test(match[2].replace(/"[^"]*"/g, '""'));
    controls.push({
      href: href,
      statuses: attribute(match[2], 'data-booking-status').split(/\s+/),
      text: match[3].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(),
      live: match[1] === 'a' && Boolean(href) && !soldOut && !disabled,
    });
  }
  return controls;
}

function attribute(tag, name) {
  const match = new RegExp('(?:^|\\s)' + name + '="([^"]*)"').exec(tag);
  return match ? match[1] : '';
}

function performanceLabel(day, time, access) {
  const date = new Date(day + 'T12:00:00Z');
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][date.getUTCDay()];
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getUTCMonth()];
  const notes = access.trim() ? ' (' + access.trim().split(/\s+/).join(', ') + ')' : '';
  return weekday + ' ' + date.getUTCDate() + ' ' + month + ' ' + time + notes;
}

function londonTime(date) {
  return Utilities.formatDate(date, 'Europe/London', 'yyyy-MM-dd HH:mm');
}
