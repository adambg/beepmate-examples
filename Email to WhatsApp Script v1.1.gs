/**
 * BeepMate – Gmail to WhatsApp forwarder (Google Apps Script, bound to a Google Sheet)
 *
 * Checks your Gmail on a timer and forwards new emails, with their attachments,
 * to your WhatsApp through the BeepMate API (https://beepmate.io).
 *
 * Link to this Google Sheet: https://docs.google.com/spreadsheets/d/1lzozWDB9cbreWJGgzERTbBfMn_8TPW3-BTHUkh8AIBk/edit?usp=sharing
 *
 * How it works:
 *   1. The user fills in their phone number and API key on the settings sheet and
 *      picks Start from the "Email to WhatsApp" menu.
 *   2. A time-based trigger runs checkNewEmails() every CHECK_INTERVAL_MINUTES.
 *   3. Each run searches Gmail from slightly before the previous run (to cover
 *      trigger drift and Gmail indexing delay), applies the filters from the sheet,
 *      and sends every email not already sent, oldest first.
 *   4. Message IDs that were sent are kept in the script cache so the overlap
 *      between runs never produces duplicates.
 *
 * Search accuracy – Gmail API advanced service:
 *   The search uses the Gmail API advanced service (Gmail.Users.Messages.list),
 *   which applies the search criteria to each email on its own. GmailApp.search()
 *   only matches whole conversations: with "from:amy", a reply from Bob in a
 *   conversation Amy started would also be forwarded.
 *   The service is turned on in this project (Editor → Services → Gmail API,
 *   identifier "Gmail"). It is saved in appsscript.json and copied with
 *   File → Make a copy, so users don't need to do anything.
 *   If the service is missing, the script falls back to GmailApp.search() and
 *   writes a warning to the log.
 *
 * Quotas: Apps Script limits Gmail reads and UrlFetch calls per day. Do not set the
 * interval below 15 minutes.
 */


// ─── Configuration ──────────────────────────────────────────────────────────

/** Name of the sheet tab that holds the settings and debug panel. */
const SETTINGS_SHEET_NAME = 'Gmail to WhatsApp [BeepMate]';

/** Name of the sheet tab that debug logging writes to (created if missing). */
const LOG_SHEET_NAME = 'Log';

/** Cell addresses on the settings sheet. Change these if you move cells around. */
const CELLS = {
  // Settings
  PHONE_NUMBER: 'E4',          // WhatsApp number, digits only (e.g. 972541234567)
  API_KEY: 'E7',               // API key from the BeepMate bot's "API" command
  // Notification filters
  ONLY_UNREAD: 'E14',          // checkbox: forward unread emails only
  ONLY_PRIORITY_INBOX: 'E17',  // checkbox: forward Priority Inbox emails only
  EXTRA_SEARCH_CRITERIA: 'E20',// free-text Gmail search operators, e.g. from:amy@company.com
  SUBJECT_CONTAINS: 'E23',     // comma-separated text; subject must contain one of them
                               // (case-insensitive, matches inside words). Empty = no filter.
  // Debug panel
  LOGGING_ENABLED: 'O4',       // checkbox: write debug lines to the Log sheet
  STATUS: 'O5',                // "running" / "stopped"
  LAST_CHECK: 'O6',            // time of the last completed check
  MATCH_SUMMARY: 'O7',         // "<sent> of <scanned> matched"
};

/** How often the trigger runs. 15 is the safe minimum for Google quotas. */
const CHECK_INTERVAL_MINUTES = 15;

/** Each run starts this many seconds before the previous run began. */
const OVERLAP_SECONDS = 5 * 60;

/** How long a sent message ID is remembered. CacheService allows 6 hours at most. */
const SENT_CACHE_TTL_SECONDS = 6 * 60 * 60;

/**
 * Never search further back than this. It is kept below the cache TTL, so every
 * email in the search window is still in the "already sent" cache.
 */
const MAX_LOOKBACK_SECONDS = 5 * 60 * 60;

/**
 * Most emails sent in one run. Apps Script stops a run after 6 minutes, and each
 * send is a web request. Emails over the limit are sent on the next run.
 */
const MAX_SENDS_PER_RUN = 50;

/** Email body is cut to this many characters before it is sent to WhatsApp. */
const MAX_BODY_CHARS = 1000;

/** BeepMate endpoint for both text messages and attachments. */
const BEEPMATE_SEND_URL = 'https://beepmate.io/send';

/** Script property that stores when the last successful run started (Unix seconds). */
const LAST_RUN_PROPERTY = 'lastRunSec';

/** Cache key prefix for message IDs that were already sent. */
const SENT_CACHE_PREFIX = 'sent_';

/** Date format used in the sheet and in the log. */
const DATE_FORMAT = 'MM-dd-yyyy HH:mm:ss';


// ─── Lazily loaded spreadsheet handles ──────────────────────────────────────

/**
 * Shared handles that load on first use and are then cached for the rest of the run.
 * This avoids repeated SpreadsheetApp calls, which are slow.
 */
const ctx = {};

/**
 * Defines a property on `target` that runs `factory` on first access, then
 * replaces itself with the result.
 */
function defineLazy_(target, name, factory) {
  Object.defineProperty(target, name, {
    enumerable: true,
    configurable: true,
    get() {
      delete this[name];
      return (this[name] = factory());
    },
  });
}

defineLazy_(ctx, 'spreadsheet', () => SpreadsheetApp.getActiveSpreadsheet());
defineLazy_(ctx, 'settingsSheet', () => ctx.spreadsheet.getSheetByName(SETTINGS_SHEET_NAME));
defineLazy_(ctx, 'timeZone', () => ctx.spreadsheet.getSpreadsheetTimeZone());


// ─── Menu ───────────────────────────────────────────────────────────────────

/** Simple trigger: adds the "Email to WhatsApp" menu when the sheet opens. */
function onOpen() {
  SpreadsheetApp.getActiveSpreadsheet().addMenu('➪ Email to WhatsApp', [
    { name: '▶ Start email monitoring', functionName: 'startMonitoring' },
    { name: '✖ Stop monitoring', functionName: 'stopMonitoring' },
    null, // separator
    { name: 'Send test message', functionName: 'sendTestMessage' },
    { name: 'Check emails Now', functionName: 'checkNewEmails' },
  ]);
}


// ─── Start / stop ───────────────────────────────────────────────────────────

/**
 * Menu action: clears any previous state, runs one check right away, and installs
 * the recurring time-based trigger.
 */
function startMonitoring() {
  logDebug('Script started');
  stopMonitoring(true);

  checkNewEmails();

  ScriptApp.newTrigger('checkNewEmails')
    .timeBased()
    .everyMinutes(CHECK_INTERVAL_MINUTES)
    .create();

  ctx.spreadsheet.toast(
    'The Script is running in Google Cloud. You can exit this sheet!', 'Started', -1);
}

/**
 * Menu action: deletes all of this project's triggers and stored state.
 *
 * @param {boolean} [quiet] If exactly true, skip the "stopped" toast. Menu calls may
 *     pass an event object, so the strict check keeps the toast for menu use.
 */
function stopMonitoring(quiet) {
  // Clears the saved last-run time, so the next start looks back one interval.
  PropertiesService.getScriptProperties().deleteAllProperties();

  ScriptApp.getProjectTriggers().forEach((trigger) => ScriptApp.deleteTrigger(trigger));

  if (quiet !== true) {
    ctx.spreadsheet.toast(
      'The program has stopped. You can choose Start under Email to WhatsApp '
        + 'menu anytime later to resume Script', 'Stopped', -1);
  }
  ctx.settingsSheet.getRange(CELLS.STATUS).setValue('stopped');
}


// ─── Main check ─────────────────────────────────────────────────────────────

/**
 * Trigger handler: finds new emails that match the sheet's filters and forwards
 * each one (text first, then attachments) to WhatsApp, oldest first.
 *
 * Search window: from (previous run start − OVERLAP_SECONDS) to now, capped at
 * MAX_LOOKBACK_SECONDS. Emails already sent are skipped using the script cache.
 *
 * The window moves forward only when every matching email was handled. If a send
 * fails, or MAX_SENDS_PER_RUN is reached, the next run searches from the same
 * starting point again. Unsent emails are retried there, and emails already sent
 * are skipped by the cache.
 */
function checkNewEmails() {
  // Stop overlapping runs (e.g. "Check emails Now" while the trigger is running).
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    logDebug('checkNewEmails skipped: previous run still in progress');
    return true;
  }

  try {
    logDebug('checkNewEmails started');
    const sheet = ctx.settingsSheet;
    sheet.getRange(CELLS.STATUS).setValue('running');

    // Work out the search window.
    const props = PropertiesService.getScriptProperties();
    const nowSec = Math.floor(Date.now() / 1000);
    const lastRunSec =
      Number(props.getProperty(LAST_RUN_PROPERTY)) || (nowSec - CHECK_INTERVAL_MINUTES * 60);
    const windowStartSec = Math.max(lastRunSec - OVERLAP_SECONDS, nowSec - MAX_LOOKBACK_SECONDS);

    // Read the filters from the sheet.
    const onlyUnread = sheet.getRange(CELLS.ONLY_UNREAD).isChecked() === true;
    const onlyPriorityInbox = sheet.getRange(CELLS.ONLY_PRIORITY_INBOX).isChecked() === true;
    const extraCriteria = String(sheet.getRange(CELLS.EXTRA_SEARCH_CRITERIA).getValue() || '').trim();
    const subjectNeedles = parseSubjectNeedles_(sheet.getRange(CELLS.SUBJECT_CONTAINS).getValue());

    const query = buildSearchQuery_(windowStartSec, onlyUnread, extraCriteria);
    logDebug('Checking messages since: ' + formatDate_(new Date(windowStartSec * 1000))
      + ' Timezone: ' + ctx.timeZone);
    logDebug('Search string: ' + query);

    const candidates = findMatchingMessages_(query);
    logDebug('Candidate messages: ' + candidates.length);

    const sentCache = CacheService.getScriptCache();
    let sentCount = 0;
    let allHandled = true; // false if any email must be retried on the next run

    for (const message of candidates) {
      // Checked here as well, because the fallback search returns whole
      // conversations. The checks are harmless with the Gmail API search.
      if (message.getDate().getTime() / 1000 <= windowStartSec) continue;
      if (onlyUnread && !message.isUnread()) continue;
      if (onlyPriorityInbox && !message.isInPriorityInbox()) continue;
      if (!subjectMatches_(message.getSubject(), subjectNeedles)) continue;

      const sentKey = SENT_CACHE_PREFIX + message.getId();
      if (sentCache.get(sentKey)) continue; // already sent by an earlier, overlapping run

      if (sentCount >= MAX_SENDS_PER_RUN) {
        logDebug('Send limit per run reached - the rest go out next run');
        allHandled = false;
        break;
      }

      if (!forwardMessage_(message)) {
        logDebug('Send failed for ' + message.getId() + ' - will retry next run');
        allHandled = false;
        continue; // not cached, so it is retried
      }

      sentCache.put(sentKey, '1', SENT_CACHE_TTL_SECONDS);
      sentCount++;
      logDebug(message.getDate() + ' ' + message.getId() + ' ' + message.getSubject());
    }

    if (allHandled) {
      props.setProperty(LAST_RUN_PROPERTY, String(nowSec));
    }

    sheet.getRange(CELLS.LAST_CHECK).setValue(formatDate_(new Date()));
    sheet.getRange(CELLS.MATCH_SUMMARY).setValue(sentCount + ' of ' + candidates.length + ' matched');
    return true;
  } finally {
    lock.releaseLock();
  }
}

/**
 * Builds the Gmail search query.
 *
 * @param {number} afterUnixSec Only threads with activity after this time (Unix seconds).
 * @param {boolean} onlyUnread Add is:unread.
 * @param {string} extraCriteria User's own Gmail operators. These are put in
 *     parentheses so an OR in them doesn't affect the rest of the query.
 * @return {string}
 */
function buildSearchQuery_(afterUnixSec, onlyUnread, extraCriteria) {
  let query = 'to:me after:' + afterUnixSec;
  if (onlyUnread) query += ' is:unread';
  if (extraCriteria) query += ' (' + extraCriteria + ')';
  return query;
}

/**
 * Returns the emails that match `query`, sorted oldest first.
 *
 * Uses the Gmail API advanced service when it is on, so every search operator
 * applies to each email on its own. If the service is missing, falls back to
 * GmailApp.search(). That search matches conversations, so the extra criteria
 * apply to the conversation as a whole.
 *
 * @param {string} query Gmail search query.
 * @return {GmailApp.GmailMessage[]}
 */
function findMatchingMessages_(query) {
  const messages = (typeof Gmail !== 'undefined')
    ? searchMessagesWithGmailApi_(query)
    : searchMessagesByThread_(query);
  return messages.sort((a, b) => a.getDate().getTime() - b.getDate().getTime());
}

/**
 * Searches single emails with the Gmail API (Gmail.Users.Messages.list) and loads
 * each result as a GmailMessage, so the rest of the script works unchanged.
 * API message IDs are the same IDs that GmailMessage.getId() returns.
 *
 * @param {string} query
 * @return {GmailApp.GmailMessage[]}
 */
function searchMessagesWithGmailApi_(query) {
  const messages = [];
  let pageToken;
  do {
    const page = Gmail.Users.Messages.list('me', { q: query, maxResults: 500, pageToken });
    (page.messages || []).forEach((ref) => {
      const message = GmailApp.getMessageById(ref.id);
      if (message) messages.push(message);
    });
    pageToken = page.nextPageToken;
  } while (pageToken);
  return messages;
}

/**
 * Fallback search with GmailApp only. Returns every email in each matching
 * conversation, so the caller has to filter each email itself.
 *
 * @param {string} query
 * @return {GmailApp.GmailMessage[]}
 */
function searchMessagesByThread_(query) {
  logDebug('WARNING: Gmail API service is not enabled - extra criteria apply per '
    + 'conversation, not per email. Enable it under Editor → Services → Gmail API.');
  const threads = GmailApp.search(query);
  return [].concat(...GmailApp.getMessagesForThreads(threads));
}

/**
 * Splits the "Subject contains" cell into lowercase search texts.
 *
 * @param {*} cellValue e.g. "invoice, חשבונית, INV-"
 * @return {string[]} empty array means no subject filter
 */
function parseSubjectNeedles_(cellValue) {
  return String(cellValue || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Case-insensitive substring match: true if the subject contains any of the
 * texts, or if there are none. This also matches inside words, which Gmail search
 * cannot do (e.g. "חשבונית" matches "והחשבונית", "inv" matches "INV-2041").
 *
 * @param {string} subject
 * @param {string[]} needles lowercase texts from parseSubjectNeedles_
 * @return {boolean}
 */
function subjectMatches_(subject, needles) {
  if (!needles.length) return true;
  const haystack = (subject || '').toLowerCase();
  return needles.some((needle) => haystack.includes(needle));
}

/**
 * Sends one email to WhatsApp: a text message with sender, subject and body,
 * followed by each real attachment.
 *
 * @param {GmailApp.GmailMessage} message
 * @return {boolean} true if the text message was accepted. A failed attachment does
 *     not count as a failure, so the text is not re-sent over and over.
 */
function forwardMessage_(message) {
  const body = (message.getPlainBody() || '').toString();
  // Array.from splits by code point, so an emoji is never cut in half.
  const shortBody = Array.from(body).slice(0, MAX_BODY_CHARS).join('');

  const text = 'FROM: *' + message.getFrom() + '*\n'
    + 'SUBJECT: *' + message.getSubject() + '*\n\n'
    + shortBody;

  const status = sendWhatsAppText(text);
  if (status !== 200 && status !== 201) return false;

  // Skip inline images such as signature logos.
  message.getAttachments({ includeInlineImages: false })
    .forEach((attachment) => sendWhatsAppAttachment(attachment));
  return true;
}


// ─── BeepMate API ───────────────────────────────────────────────────────────

/**
 * Reads the phone number and API key from the settings sheet.
 *
 * @return {?{phone: string, apiKey: string}} null if either one is empty.
 */
function getCredentials_() {
  const sheet = ctx.settingsSheet;
  const phone = String(sheet.getRange(CELLS.PHONE_NUMBER).getValue() || '').trim();
  const apiKey = String(sheet.getRange(CELLS.API_KEY).getValue() || '').trim();
  return phone && apiKey ? { phone, apiKey } : null;
}

/**
 * Sends a text message to WhatsApp.
 *
 * Uses POST: Apps Script limits UrlFetch URLs to about 2KB, and a URL-encoded
 * non-Latin body (e.g. Hebrew) easily goes over that.
 *
 * @param {string} text Message text. WhatsApp formatting (*bold*) is supported.
 * @return {number} HTTP status code, or -1 if credentials are missing or the request threw.
 */
function sendWhatsAppText(text) {
  const credentials = getCredentials_();
  if (!credentials) {
    logDebug('sendWhatsAppText aborted: Phone or API key is empty');
    return -1;
  }

  try {
    const response = UrlFetchApp.fetch(BEEPMATE_SEND_URL, {
      method: 'post',
      payload: { id: credentials.phone, key: credentials.apiKey, msg: text },
      muteHttpExceptions: true,
      validateHttpsCertificates: true,
      followRedirects: true,
    });

    const status = response.getResponseCode();
    if (status !== 200 && status !== 201) {
      logDebug(`API error: ${status} - ${response.getContentText()}`);
    }
    return status;
  } catch (e) {
    logDebug('HTTP error: ' + e.toString());
    return -1;
  }
}

/**
 * Sends a file to WhatsApp as a multipart/form-data POST.
 *
 * The payload fields (id, key, headers, file, filename) are the ones the BeepMate
 * endpoint has always received from this script. Do not change them without
 * checking the server side. (`headers` arrives as a plain string and is kept only
 * for compatibility.)
 *
 * @param {GmailApp.GmailAttachment} attachment
 * @return {number} HTTP status code, or -1 if credentials are missing or the request threw.
 */
function sendWhatsAppAttachment(attachment) {
  const credentials = getCredentials_();
  if (!credentials) {
    logDebug('sendWhatsAppAttachment aborted: Phone or API key is empty');
    return -1;
  }

  try {
    const fileName = attachment.getName();
    logDebug(`Sending attachment "${fileName}" (${attachment.getSize()} bytes)`);

    const payload = {
      id: credentials.phone,
      key: credentials.apiKey,
      headers: {
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'Content-Type': `${attachment.getContentType()}; name="${fileName}"`,
      },
      file: attachment.copyBlob(), // a Blob in the payload makes UrlFetch send multipart
      filename: fileName,
    };

    const response = UrlFetchApp.fetch(BEEPMATE_SEND_URL, { muteHttpExceptions: true, payload });
    const status = response.getResponseCode();
    logDebug(`sendWhatsAppAttachment response: ${status}`);
    return status;
  } catch (e) {
    logDebug(`sendWhatsAppAttachment error: ${e.toString()}`);
    return -1;
  }
}

/** Menu action: sends a fixed text to check that the phone number and API key work. */
function sendTestMessage() {
  sendWhatsAppText('Test Message from BeepMate Google Sheets');
}


// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Adds a timestamped line to the Log sheet when logging is turned on in the sheet.
 * Does nothing otherwise.
 *
 * @param {string} text
 */
function logDebug(text) {
  if (ctx.settingsSheet.getRange(CELLS.LOGGING_ENABLED).isChecked() !== true) return;

  const logSheet = ctx.spreadsheet.getSheetByName(LOG_SHEET_NAME)
    || ctx.spreadsheet.insertSheet(LOG_SHEET_NAME);
  logSheet.appendRow([formatDate_(new Date()), text]);
}

/** Formats a date in the spreadsheet's time zone. */
function formatDate_(date) {
  return Utilities.formatDate(date, ctx.timeZone, DATE_FORMAT);
}


// ─── Backward compatibility ─────────────────────────────────────────────────
// Users who installed an earlier version have time-based triggers that call
// "checkMessages", and may have buttons or drawings set to the old names.
// These aliases keep those working. Running Start again moves a user to the
// new names, after which these can be removed in a future release.

/** @deprecated Use checkNewEmails. */
function checkMessages() { return checkNewEmails(); }
/** @deprecated Use startMonitoring. */
function init() { return startMonitoring(); }
/** @deprecated Use stopMonitoring. */
function removeJobs(quiet) { return stopMonitoring(quiet); }
/** @deprecated Use sendTestMessage. */
function testMsg() { return sendTestMessage(); }
/** @deprecated Use sendWhatsAppText. */
function sendMsg(msg) { return sendWhatsAppText(msg); }
/** @deprecated Use sendWhatsAppAttachment. */
function sendPost(attachment) { return sendWhatsAppAttachment(attachment); }
/** @deprecated Use logDebug. */
function doLog(msg) { return logDebug(msg); }