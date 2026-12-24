// ==UserScript==
// @name         Outlook Email Forwarder
// @namespace    https://github.com/amallar428/Userscripts
// @version      1.9.1
// @description  Forward Outlook messages in batches from a selected folder after one approval
// @author       amallar428
// @match        https://outlook.cloud.microsoft/*
// @match        https://outlook.office.com/*
// @match        https://outlook.office365.com/*
// @match        https://outlook.live.com/*
// @updateURL    https://raw.githubusercontent.com/amallar428/Userscripts/main/Email/email-forwarder.user.js
// @downloadURL  https://raw.githubusercontent.com/amallar428/Userscripts/main/Email/email-forwarder.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
    'use strict';

    const KEY = 'dormspam-copy-forwarder-v1';
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
    const fold = s => norm(s).toLowerCase();
    const DEFAULT_FOLDER = 'Dormspam';
    const DEFAULT_SUBJECT = '[{folder}] Forwarded emails {date} – batch {batch} of {total} – {run_id}';
    // Gives rejections time to arrive before the completion email is written.
    const BOUNCE_WAIT = 3 * 60 * 1000;
    const GMAIL = /^[a-z0-9][a-z0-9._+-]*@gmail\.com$/i;
    const FILTERS = {
        unread: { name: 'Unread only', menu: 'Unread', labels: ['unread', 'unread only'] },
        all: { name: 'All messages', menu: 'All', labels: ['all', 'all messages'] },
        flagged: { name: 'Flagged', labels: ['flagged'] },
        toMe: { name: 'To me', labels: ['to me'] },
        attachments: {
            name: 'Has attachments', menu: 'Has files',
            labels: ['has files', 'has attachments', 'with attachments']
        },
        mentions: { name: 'Mentions me', labels: ['mentions me', '@mentions me', '@mentions'] },
        calendar: { name: 'Has calendar invites', labels: ['has calendar invites', 'has calendar invitations'] }
    };
    const VIEW_FILTER_OPTIONS = '[role="menuitemradio"][name="viewFilter"]';

    const state = {
        folder: DEFAULT_FOLDER,
        filter: 'unread',
        email: '',
        batchSize: 10,
        delay: 5,
        maxBatches: 0,
        // Encoding adds about 37%, so 18 MB of messages becomes roughly a 25 MB email.
        maxMb: 18,
        subject: DEFAULT_SUBJECT,
        dryRun: true,
        mode: 'attachments',
        armed: null,
        forwarded: {},
        // Subject lines of sent batches, by the time recorded in the forwarding history.
        batchNames: {},
        // Batches sent before subject lines were saved, oldest first: { time, count }.
        oldBatches: null,
        // Rejection emails already dealt with, so a reused subject line can't match them again.
        handledBounces: {},
        // Messages found to be too large to email on their own: key -> { bytes, summary }.
        tooLarge: {},
        // The approved forwarding session, kept until its completion email is sent.
        session: null,
        pending: null
    };

    let running = false;
    let paused = false;
    let plan = null;
    // The approved plan's mode: skipped messages are forwarded individually whatever the setting.
    let sendMode = 'attachments';
    // Messages this script has ticked. Outlook keeps them ticked after a batch is sent.
    const picked = new Map();

    function save() {
        GM_setValue(KEY, state);
    }

    function legacyScope(scope) {
        const separator = typeof scope === 'string' ? scope.lastIndexOf('|') : -1;
        if (separator < 0 || !GMAIL.test(scope.slice(separator + 1))) return null;

        return {
            folderUrl: scope.slice(0, separator),
            folder: DEFAULT_FOLDER,
            filter: 'unread',
            email: scope.slice(separator + 1)
        };
    }

    function migrateLegacyState() {
        let changed = false;
        for (const [scope, entries] of Object.entries(state.forwarded)) {
            const legacy = legacyScope(scope);
            if (!legacy) continue;

            const history = state.forwarded[legacy.folderUrl] ||= {};
            for (const [key, sentAt] of Object.entries(entries)) {
                history[key] = Math.max(history[key] || 0, sentAt);
            }
            delete state.forwarded[scope];
            changed = true;
        }

        if (Object.hasOwn(state, 'scope')) {
            state.armed ||= legacyScope(state.scope);
            delete state.scope;
            changed = true;
        }

        const pending = state.pending && legacyScope(state.pending.scope);
        if (pending) {
            Object.assign(state.pending, pending);
            delete state.pending.scope;
            changed = true;
        }

        if (changed) save();
    }

    function hash(s) {
        let h = 2166136261;
        for (const c of s) {
            h = Math.imul(h ^ c.charCodeAt(0), 16777619);
        }
        return (h >>> 0).toString(16);
    }

    function visible(el) {
        return el && el.isConnected &&
            el.getClientRects().length > 0 &&
            getComputedStyle(el).visibility !== 'hidden';
    }

    function query(selector, root = document) {
        return [...root.querySelectorAll(selector)]
            .filter(el => visible(el) && !panel.contains(el));
    }

    function label(el) {
        // Outlook's icon font adds private-use characters to the text of menu items and buttons.
        return norm((
            el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            el.textContent || ''
        ).replace(/[\uE000-\uF8FF]/g, ''));
    }

    function buttons(pattern, root = document) {
        return query(
            'button,[role="button"],[role="menuitem"]',
            root
        ).filter(el =>
            pattern.test(label(el)) &&
            !el.disabled &&
            el.getAttribute('aria-disabled') !== 'true'
        );
    }

    function folderUrl() {
        // Opening a message or draft appends to the folder's path.
        return location.origin + location.pathname.replace(/\/(?:id|compose)(?:\/.*)?$/, '').replace(/\/$/, '');
    }

    function matchesFolderLabel(text, name) {
        const label = fold(text);
        return label === name || label
            .replace(/\s*[★☆]\s*$/, '')
            .replace(/(?:\s*\([\d,.]+(?: unread)?\)|\s+[-–]\s+[\d,.]+(?: unread)?)$/, '') === name;
    }

    function matchesFolder(el, name) {
        return [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText || el.textContent]
            .some(text => matchesFolderLabel(text, name));
    }

    function messageListShowsFolder(name) {
        const rows = '[role="option"],[role="row"],[role="listitem"],[data-message-id],[data-item-id]';
        const header = 'h1,h2,[role="heading"],[data-folder-name],[title],div,span';
        const notHeader = rows + ',nav,[role="navigation"],[role="tree"],[role="treeitem"],[role="dialog"]';
        for (const list of query('#MailList,[role="listbox"][aria-label^="Message list" i]')) {
            const listLabel = norm(list.getAttribute('aria-label')).match(/^message list\s*[:,–-]\s*(.+)$/i);
            if (listLabel && matchesFolderLabel(listLabel[1], name)) return true;

            const firstRow = [...list.querySelectorAll('[role="columnheader"],' + rows)].find(visible);
            // Some layouts render the title above the list, as plain text with a favorite star.
            const preceding = list.previousElementSibling;
            const roots = [list];
            if (preceding && !preceding.matches(rows) && !preceding.querySelector(rows)) {
                roots.push(preceding);
            }
            for (const root of roots) {
                for (const el of [root, ...root.querySelectorAll(header)]) {
                    if (root === list) {
                        if (!firstRow) break;
                        if (el === firstRow || !(el.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
                        if (el.contains(firstRow)) continue;
                    }
                    if (el.closest(notHeader) ||
                        !(fold(el.getAttribute('data-folder-name')) === name || matchesFolder(el, name)) ||
                        !visible(el)) continue;
                    if (root === list) return true;

                    // A previous sibling beside the list could be the folder pane, not its title.
                    const titleRect = el.getBoundingClientRect();
                    const listRect = list.getBoundingClientRect();
                    if (titleRect.bottom <= listRect.top + 2 &&
                        titleRect.left < listRect.right && titleRect.right > listRect.left) return true;
                }
            }
        }
        return false;
    }

    function verifySourceFolder(folder) {
        const name = fold(folder);
        const selected = [...new Set(query('[role="treeitem"][aria-selected="true"],' +
            '[data-folder-name][aria-selected="true"],[aria-current="page"],[aria-current="true"]')
            .map(el => el.closest('[role="treeitem"],[data-folder-name]')).filter(Boolean))];
        const selectedNames = selected.map(el => norm(el.getAttribute('data-folder-name'))).filter(Boolean);
        if (selectedNames.length) {
            if (selectedNames.every(label => fold(label) === name)) return;
            throw new Error(`Outlook’s selected folder is “${[...new Set(selectedNames)].join('”, “')}”, not “${folder}”.`);
        }

        if (selected.length && selected.every(el => matchesFolder(el, name))) return;
        if (messageListShowsFolder(name)) return;
        if (!selected.length && query('h1,h2,[role="heading"]')
            .some(el => !el.closest('nav,[role="navigation"],[role="dialog"],[role="option"],' +
                '[role="row"],[role="listitem"],#ReadingPane,[aria-label="Reading pane" i]') &&
                matchesFolder(el, name))) return;

        throw new Error(`Could not verify “${folder}”. Expand Outlook’s folder pane and select the folder, then click Arm Folder.`);
    }

    function filterLabels(el) {
        return [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent].map(fold);
    }

    function filterKey(text) {
        return Object.keys(FILTERS).find(key => FILTERS[key].labels.includes(text));
    }

    function checkedOutlookFilter(options) {
        const checked = options.filter(el => el.getAttribute('aria-checked') === 'true');
        if (checked.length !== 1) return null;
        const keys = new Set(filterLabels(checked[0]).map(filterKey).filter(Boolean));
        return keys.size === 1 ? [...keys][0] : null;
    }

    function activeFilter() {
        const menuOptions = query(VIEW_FILTER_OPTIONS);
        if (menuOptions.length) return checkedOutlookFilter(menuOptions);

        const explicit = new Set();
        const plain = new Set();
        const checkedMenuItems = '[role="menuitemradio"][aria-checked="true"]';
        const trigger = document.getElementById('mailListFilterMenu');
        const controls = visible(trigger) ? [trigger] :
            query('button,[role="button"],[role="combobox"],' + checkedMenuItems);
        for (const el of controls) {
            if (el.closest('nav,[role="navigation"],[role="tree"],[role="dialog"],' +
                '[role="option"],[role="row"],[role="listitem"],[data-message-id],[data-item-id]')) continue;
            if (el.closest('[role="menu"]') && !el.matches(checkedMenuItems)) continue;

            for (const text of filterLabels(el)) {
                const prefixed = text.match(/^filter(?: by)?\s*[:,–-]\s*(.+)$/) ||
                    text.match(/^filter(?: by)?\s*\((.+)\)$/);
                const name = prefixed ? norm(prefixed[1]) : text;
                const match = filterKey(name);
                if (!match) continue;
                if (prefixed || el.matches(checkedMenuItems)) explicit.add(match);
                // A bare “All” or “Unread” elsewhere on the page may be an unrelated button.
                else if (el === trigger) plain.add(match);
            }
        }

        const matches = explicit.size ? explicit : plain;
        return matches.size === 1 ? [...matches][0] : null;
    }

    // Returns whether Outlook's filter was confirmed. Clicking the filter button while a
    // filter is active clears it, so an unreadable filter is reported rather than probed.
    function verifyView(settings) {
        verifySourceFolder(settings.folder);

        const active = activeFilter();
        if (active && active !== settings.filter) {
            const filter = FILTERS[settings.filter];
            throw new Error(`Select “${filter.menu || filter.name}” in Outlook’s Filter menu. ` +
                `Outlook currently shows “${FILTERS[active].name}”.`);
        }
        return !!active;
    }

    function unreadableFilterNote() {
        const trigger = document.getElementById('mailListFilterMenu');
        const text = visible(trigger) ? label(trigger) : '';
        return 'Outlook doesn’t show which filter is active' +
            (text ? ` (its button reads “${text}”)` : '') +
            `, so make sure “${FILTERS[state.filter].name}” is applied.`;
    }

    function verifyArmed() {
        const armed = state.armed;
        if (!armed || armed.folderUrl !== folderUrl() ||
            fold(armed.folder) !== fold(state.folder) ||
            armed.email !== state.email || armed.filter !== state.filter) {
            throw new Error('Folder, destination, or filter changed. Click Arm Folder.');
        }
    }

    const MESSAGE_ROWS = '[role="option"],[role="row"],[role="listitem"],' +
        '[data-item-id],[data-message-id],[data-convid],[data-focusable-row="true"]';
    const SELECTION_CONTROL = 'input[type="checkbox"],[role="checkbox"],[data-selection-toggle]';
    const SELECT_LABEL = /^(?:de)?select(?: (?:a |an |this )?(?:message|item|conversation|email))?$/i;
    const CHECKBOX_HINT = 'In Outlook, enable Checkboxes under Settings → Mail → Message list → Layout, then retry.';

    function rowControls(el) {
        const controls = query(SELECTION_CONTROL + ',button[aria-label],button[title],[role="button"][aria-label]', el)
            .filter(c => !c.closest('[data-selection-all-toggle]') && (
                c.matches(SELECTION_CONTROL) || SELECT_LABEL.test(label(c))
            ));

        // A wrapper and its native checkbox are one control, not two.
        const outer = controls.filter(c => !controls.some(other => other !== c && other.contains(c)));
        const clickable = outer.length === 1 ? controls.filter(c =>
            !c.disabled && !c.closest('[aria-disabled="true"]')) : [];
        const native = controls.filter(c => c.matches('input[type="checkbox"]'));
        return {
            controls,
            checkbox: native.length ?
                (native.length === 1 && clickable.includes(native[0]) ? native[0] : null) :
                clickable[0] || null
        };
    }

    function getRows() {
        const lists = query('[role="listbox"][aria-label^="Message list" i]');
        if (!lists.length) lists.push(...query('#MailList'));
        const candidates = lists.length ?
            [...new Set(lists.flatMap(list => query(MESSAGE_ROWS, list)))] : query(MESSAGE_ROWS);

        const rows = candidates.map(el => {
            if (el.closest('[role="tree"],nav,[role="navigation"],[role="dialog"],' +
                '#ReadingPane,[aria-label="Reading pane" i],[aria-label="Email message" i]') ||
                el.matches('[role="row"]') && el.querySelector('[role="columnheader"]')) {
                return null;
            }

            const selection = rowControls(el);
            const text = norm(el.innerText);
            const summary = text || label(el);
            if (!summary) return null;

            const id = el.getAttribute('data-message-id') || el.getAttribute('data-item-id');
            const conversation = el.closest('[data-convid]')?.getAttribute('data-convid');
            const focusableRowId = el.matches('[data-focusable-row="true"]') ? el.id : null;
            const listOption = lists.length && el.matches('[role="option"],[role="row"][aria-selected]');
            if (!id && !conversation && !focusableRowId && !listOption && !selection.checkbox) return null;

            const legacyKey = !id && text ? hash('text:' + text) : null;
            return {
                element: el,
                ...selection,
                key: hash(id ? 'id:' + id : conversation ? 'conversation:' + conversation :
                    focusableRowId ? 'row:' + focusableRowId : 'text:' + summary),
                legacyKey,
                // Outlook starts an unread row's accessible label with “Unread”.
                unread: /^unread\b/i.test(norm((el.closest('[role="option"]') || el).getAttribute('aria-label'))),
                summary: summary.slice(0, 180)
            };
        }).filter(Boolean);

        const unique = rows.filter((row, i) =>
            !rows.some((other, j) =>
                i !== j && row.element.contains(other.element)
            )
        );

        const keys = unique.map(r => r.key);

        if (new Set(keys).size !== keys.length) {
            throw new Error('Ambiguous message identifiers. Stopping.');
        }

        return unique;
    }

    function selected(row) {
        return row.element.getAttribute('aria-selected') === 'true' ||
            row.controls.some(c => c.checked === true ||
                c.getAttribute('aria-checked') === 'true' ||
                c.getAttribute('aria-pressed') === 'true' ||
                /^deselect\b/i.test(label(c)));
    }

    async function setRowSelection(key, checked) {
        verifyArmed();
        const row = getRows().find(candidate => candidate.key === key);
        if (row && selected(row) === checked) return;
        if (!row?.checkbox?.isConnected) throw new Error('Message selection control disappeared. ' + CHECKBOX_HINT);

        row.checkbox.click();
        for (let attempt = 0; attempt < 10; attempt++) {
            verifyArmed();
            const current = getRows().find(candidate => candidate.key === key);
            if (current && selected(current) === checked) return;
            if (paused) return;
            await sleep(50);
        }
        throw new Error('Could not verify message selection.');
    }

    // Reads Outlook's “27 conversations selected” header, which also counts rows out of view.
    // Returns null when there is no such header.
    function selectionCount() {
        for (const el of document.querySelectorAll('div,span,h1,h2,[role="heading"]')) {
            if (el.children.length > 3 || panel.contains(el)) continue;
            const match = norm(el.textContent).match(/^([\d,]+) (?:conversations?|messages?|items?|emails?) selected$/i);
            if (match && visible(el)) return Number(match[1].replace(/,/g, ''));
        }
        return null;
    }

    function verifySelection(keys) {
        const count = selectionCount();
        if (count !== null && count !== keys.size) {
            throw new Error(`Outlook shows ${count} selected instead of ${keys.size}.`);
        }
        if (getRows().some(row => selected(row) !== keys.has(row.key))) {
            throw new Error('Selection does not match planned batch.');
        }
    }

    function rememberBatch(rows, name, subjects) {
        state.pending = {
            ...state.armed,
            runId: state.session?.id,
            mode: sendMode,
            subjects: subjects.length ? subjects : rows.map(r => r.subject || r.summary.slice(0, 150)),
            keys: rows.map(r => r.key),
            summaries: rows.map(r => r.summary),
            unread: rows.every(r => r.unread),
            name,
            created: new Date().toISOString()
        };

        save();
        update();
    }

    function log(message) {
        const el = $('log');
        el.textContent +=
            '\n' + new Date().toLocaleTimeString() +
            ' — ' + message;

        el.scrollTop = el.scrollHeight;
    }

    function readSettings() {
        const folder = norm($('folder').value);
        const filter = $('filter').value;
        const email = norm($('email').value).toLowerCase();

        if (!folder) throw new Error('Enter the Outlook folder name.');
        if (!Object.hasOwn(FILTERS, filter)) throw new Error('Choose a message filter.');
        if (!GMAIL.test(email)) {
            throw new Error('Enter a valid Gmail address.');
        }

        state.folder = folder;
        state.filter = filter;
        state.email = email;
        state.batchSize = Math.max(
            1, Math.min(50, Math.floor(Number($('batch').value) || 10))
        );
        state.delay = Math.max(3, Number($('delay').value) || 5);
        state.maxBatches = Math.max(0, Math.floor(Number($('max').value) || 0));
        state.maxMb = Math.max(0, Number($('maxmb').value) || 0);
        state.subject = norm($('subject').value) || DEFAULT_SUBJECT;
        state.mode = $('mode').value;
        state.dryRun = $('dry').checked;

        save();
    }

    function checkpoint() {
        if (paused) throw new Error('Paused.');
    }

    async function waitFor(read, attempts, step = 200) {
        for (let attempt = 0; attempt < attempts; attempt++) {
            checkpoint();
            const value = read();
            if (value) return value;
            await sleep(step);
        }
        return null;
    }

    function listScroller() {
        for (let el = getRows()[0]?.element.parentElement; el && el !== document.body; el = el.parentElement) {
            if (el.scrollHeight > el.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
        }
        return null;
    }

    // Outlook only renders the rows near the viewport, so longer lists must be scrolled.
    // Calls visit with each screen of rows until it returns true or the list ends.
    async function sweepRows(visit, fromTop, verify = verifyArmed) {
        if (fromTop) {
            const list = listScroller();
            if (list) list.scrollTop = 0;
            await sleep(300);
        }
        for (let idle = 0; idle < 4;) {
            checkpoint();
            verify();
            if (await visit(getRows())) return;

            const list = listScroller();
            if (!list) return;
            const { scrollTop, scrollHeight } = list;
            list.scrollTop = scrollTop + Math.max(50, list.clientHeight * 0.8);
            await sleep(350);
            idle = list.scrollTop <= scrollTop + 1 && list.scrollHeight <= scrollHeight + 1 ? idle + 1 : 0;
        }
    }

    // Looks on screen, then where the message was when the plan was made.
    async function nearRow({ key, top }) {
        const find = () => getRows().find(candidate => candidate.key === key);
        const row = find();
        if (row) return row;
        const list = listScroller();
        if (!list || top === undefined) return null;
        list.scrollTop = top;
        return waitFor(find, 10, 100);
    }

    async function locateRow(message) {
        let row = await nearRow(message);
        if (row) return row;
        const find = rows => !!(row = rows.find(candidate => candidate.key === message.key));
        await sweepRows(find, false);
        if (!row) await sweepRows(find, true);
        return row;
    }

    function subjectFor(batch, total, count, runId) {
        const values = {
            folder: state.folder, batch, total, count, run_id: runId,
            date: new Date().toLocaleDateString('en-CA')
        };
        const subject = norm(state.subject.replace(/\{(\w+)\}/g, (token, name) => values[name] ?? token));
        // The completion email refers to batches by run ID, so custom subjects must include it too.
        return subject.includes(runId) ? subject : `${subject} – ${runId}`;
    }

    const endcapSubject = (folder, runId) => `[${folder}] Forwarding Complete – ${runId}`;
    const pad = n => String(n).padStart(2, '0');

    function newRunId() {
        const now = new Date();
        const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const suffix = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
        return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
            `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${suffix}`;
    }

    function timestamp(time) {
        const at = new Date(time);
        const offset = -at.getTimezoneOffset();
        const zone = `UTC${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
        return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ` +
            `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())} ` +
            `${zone} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
    }

    const megabytes = bytes => (bytes / 1048576).toFixed(1) + ' MB';
    // Google lists 50 MB for incoming mail after encoding, which adds about 37%.
    const GMAIL_MAX = 36 * 1048576;
    const sizeLimit = () => state.maxMb ? state.maxMb * 1048576 : Infinity;

    function describePlan({ batches, size, note, oversized, mode, skippedOnly, runId }) {
        const messages = batches.flat();
        const last = batches.at(-1).length;
        const lines = [
            `${messages.length} message(s) from “${state.folder}” (${FILTERS[state.filter].name})`,
            mode === 'individual' ? `${batches.length} separate email(s), forwarded normally (not as attachments)` :
                `${batches.length} email(s) with up to ${size} attached messages each` +
                (last < size ? ` (last one: ${last})` : ''),
            `To: ${state.email}`
        ];
        if (mode === 'attachments') {
            lines.push(`Subject: ${subjectFor(1, batches.length, batches[0].length, runId)}`);
            if (state.maxMb) lines.push(`Size limit: ${state.maxMb} MB each. Emails that reach it hold fewer messages, which can add emails.`);
        }
        lines.push(`Then one completion email: ${endcapSubject(state.folder, runId)}`);
        if (note) lines.push(note);
        if (oversized.length) {
            lines.push('', `Skipping ${oversized.length} message(s) too large to email:`,
                ...oversized.slice(0, 10).map(r => `• ${megabytes(r.bytes)}: ${r.summary}`));
            if (oversized.length > 10) lines.push(`…and ${oversized.length - 10} more`);
            lines.push('', 'Sending:');
        }
        if (skippedOnly) {
            const huge = messages.filter(r => r.bytes > GMAIL_MAX).length;
            if (huge) lines.push(`${huge} of these are over about 36 MB, so Gmail will probably reject them.`);
        }
        const shown = skippedOnly ? messages.length : 10;
        lines.push('', ...messages.slice(0, shown).map(r =>
            `• ${skippedOnly ? megabytes(r.bytes) + ': ' : ''}${r.summary.slice(0, 80)}`));
        if (messages.length > shown) lines.push(`…and ${messages.length - shown} more`);
        return lines.join('\n');
    }

    // Counts the messages and prepares a plan. Nothing is selected or sent until it is approved.
    // With skippedOnly, it plans normal forwards of the messages that were too large for a batch.
    async function run(skippedOnly = false) {
        if (running || plan || state.pending || state.session) return;

        running = true;
        paused = false;
        update();

        try {
            readSettings();
            verifyArmed();
            const filterVerified = verifyView(state);
            if (draftOpen()) throw new Error('Close existing email drafts first.');

            const done = state.forwarded[state.armed.folderUrl] || {};
            const mode = skippedOnly ? 'individual' : state.mode;
            const size = mode === 'individual' ? 1 : state.batchSize;
            const waiting = Object.keys(state.tooLarge).filter(key => !done[key]);
            if (skippedOnly && !waiting.length) {
                log('No skipped messages are waiting. They are recorded when a batch run finds one over the size limit.');
                return;
            }
            const limit = state.maxBatches ? state.maxBatches * size : Infinity;
            const checkUnread = state.filter === 'unread' && !filterVerified;
            const found = new Map();
            let unreadOnly = false;
            const matching = () => [...found.values()].filter(r => (!unreadOnly || r.unread) &&
                !done[r.key] && !(r.legacyKey && done[r.legacyKey]));
            const oversized = r => mode === 'attachments' && state.tooLarge[r.key]?.bytes > sizeLimit();
            const unsent = () => matching().filter(r => skippedOnly ? state.tooLarge[r.key] : !oversized(r));

            log('Counting messages. Keep this tab open; click Pause to stop.');
            await sweepRows(rows => {
                const top = listScroller()?.scrollTop;
                for (const { key, legacyKey, summary, unread, checkbox } of rows) {
                    if (!found.has(key)) found.set(key, { key, legacyKey, summary, unread, top, selectable: !!checkbox });
                }
                // Row labels identify unread messages even when the filter itself is unreadable.
                unreadOnly = checkUnread && [...found.values()].some(r => r.unread);
                if (skippedOnly && waiting.every(key => found.has(key))) return true;
                return (!checkUnread || unreadOnly) && unsent().length >= limit;
            }, true);

            if (!found.size) {
                log('No message rows recognized in this view. If the folder isn’t empty, scroll the message list and retry.');
                return;
            }
            const messages = unsent().slice(0, limit);
            if (skippedOnly) {
                for (const message of messages) message.bytes = state.tooLarge[message.key].bytes;
            }
            if (!messages.length && skippedOnly) {
                log(`None of the ${waiting.length} skipped message(s) are in this view. Check the folder and filter.`);
                return;
            }
            if (!messages.length) {
                const skipped = matching().length;
                log(skipped ? `Nothing left to send except ${skipped} message(s) over ${state.maxMb} MB each.` :
                    'Every matching message is already in the forwarding history.');
                return;
            }

            const batches = [];
            for (let i = 0; i < messages.length; i += size) batches.push(messages.slice(i, i + size));
            const proposed = {
                batches, size, mode, skippedOnly,
                runId: newRunId(),
                oversized: matching().filter(oversized).map(r => ({ key: r.key, ...state.tooLarge[r.key] })),
                note: filterVerified || unreadOnly || state.filter === 'all' ? '' : unreadableFilterNote()
            };
            const unavailable = messages.filter(r => !r.selectable).length;
            const problem = unavailable && `${unavailable} message(s) lack a usable selection checkbox. ${CHECKBOX_HINT}`;

            if (state.dryRun) {
                log('DRY RUN. Nothing was selected or sent.\n' + describePlan(proposed));
                if (problem) log(problem);
                return;
            }
            if (problem) throw new Error(problem);

            plan = proposed;
            log(`Ready: ${messages.length} message(s) in ${batches.length} email(s). Check the plan, then click Approve & Send.`);
        } catch (error) {
            log('STOP: ' + error.message);
        } finally {
            running = false;
            update();
        }
    }

    const SEND = /^Send(?:\s*\(Ctrl\+Enter\))?$/i;

    // Includes a disabled button: Outlook disables Send until there is a recipient and while sending.
    function sendButton() {
        return query('button,[role="button"]').find(el => SEND.test(label(el)));
    }

    function draftOpen() {
        return !!sendButton();
    }

    function recipientField() {
        return query('[contenteditable="true"][aria-label],input[aria-label]')
            .find(el => /^to(?:$|[\s,:;])/i.test(norm(el.getAttribute('aria-label'))));
    }

    function messageBody() {
        const named = query(MESSAGE_BODY)[0];
        if (named) return named;
        // Otherwise the body is the largest editor that isn't an address field.
        const area = el => {
            const box = el.getBoundingClientRect();
            return box.width * box.height;
        };
        return query('[contenteditable="true"]')
            .filter(el => !/^(?:to|cc|bcc|subject|add a subject|search)\b/i.test(norm(el.getAttribute('aria-label'))))
            .sort((a, b) => area(b) - area(a))[0];
    }

    function readDraft() {
        const send = sendButton();
        const to = recipientField();
        const subject = query('input[aria-label="Subject" i],input[aria-label="Add a subject" i],' +
            'input[placeholder="Add a subject" i]')[0] || null;
        return send && to ? { send, to, subject } : null;
    }

    // Reads addresses from resolved recipient chips; text that is only typed does not count.
    function draftRecipients() {
        const draft = readDraft();
        let area = draft?.to;
        for (let depth = 0; area && depth < 4; depth++, area = area.parentElement) {
            if (draft.subject && area.contains(draft.subject)) break;
            const found = new Set();
            for (const el of area.querySelectorAll('[aria-label],[title]')) {
                const text = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`;
                for (const address of text.match(/[^\s<>()[\]:;,"]+@[^\s<>()[\]:;,"]+/g) || []) {
                    found.add(address.toLowerCase());
                }
            }
            if (found.size) return [...found];
        }
        return [];
    }

    function draftAttachmentCount(subjects = []) {
        const lists = query('[role="listbox"],[role="list"],[role="group"]').filter(el =>
            /attachment/i.test(el.getAttribute('aria-label')) && !el.closest('[aria-label="Email message" i]'));
        const counts = lists.map(el => query('[role="option"],[role="listitem"]', el).length);
        for (const el of [...lists, ...buttons(/\b\d+ attachments?\b/i)]) {
            if (el.closest('[aria-label="Email message" i],[aria-label^="Message list" i]')) continue;
            counts.push(Number(label(el).match(/\b(\d+) attachments?\b/i)?.[1] || 0));
        }

        // Attached messages are named after their subjects, which identifies unlabeled tiles.
        const names = query('div,span').filter(el => !el.children.length &&
            !el.closest('[aria-label^="Message list" i],#MailList,[role="tree"],' + MESSAGE_BODY))
            .map(el => norm(el.textContent).replace(/\.(?:eml|msg)$/i, ''));
        let named = 0;
        for (const subject of new Set(subjects)) {
            named += Math.min(subjects.filter(s => s === subject).length, names.filter(n => n === subject).length);
        }
        return Math.max(0, named, ...counts);
    }

    async function setSubject(text) {
        const field = readDraft()?.subject;
        if (!field) throw new Error('Could not find the draft’s subject field.');
        field.focus();
        // The prototype setter lets Outlook’s own change tracking notice the new value.
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, text);
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(300);
    }

    function pressKey(target, key) {
        for (const type of ['keydown', 'keypress', 'keyup']) {
            target.dispatchEvent(new KeyboardEvent(type, { ...key, which: key.keyCode, bubbles: true, cancelable: true }));
        }
    }

    async function setRecipient(email) {
        if (draftRecipients().length) return;
        const { to } = readDraft();
        to.focus();
        document.execCommand('insertText', false, email);
        await sleep(1000);
        pressKey(to, { key: 'Enter', code: 'Enter', keyCode: 13 });
        if (await waitFor(() => draftRecipients().length, 10)) return;
        to.blur();
        await waitFor(() => draftRecipients().length, 15);
    }

    const MESSAGE_BODY = '[contenteditable="true"][aria-label^="Message body" i],[role="textbox"][aria-label^="Message body" i]';

    function fireDrag(target, type, dataTransfer) {
        const box = target.getBoundingClientRect();
        const event = new DragEvent(type, {
            bubbles: true, cancelable: true, composed: true, dataTransfer,
            clientX: box.left + box.width / 2, clientY: box.top + box.height / 2
        });
        target.dispatchEvent(event);
        return event.defaultPrevented;
    }

    // Outlook has no forward command for several messages, so this starts the same drag a user
    // would. Its data lists the message ids, so it stays valid after a draft replaces the list.
    async function pickUpSelection(keys) {
        for (let attempt = 1; ; attempt++) {
            try {
                return await startDrag(keys);
            } catch (error) {
                // Outlook can need a moment to include the message that was just ticked.
                if (attempt === 3) throw error;
                await sleep(200);
            }
        }
    }

    async function startDrag(keys) {
        const row = getRows().find(r => keys.has(r.key) && selected(r));
        if (!row) throw new Error('The selected messages are no longer visible.');

        const sources = new Set([row.element.closest('[draggable="true"]'), row.element,
            ...row.element.querySelectorAll('[draggable="true"]')].filter(Boolean));
        const seen = new Set();
        for (const source of sources) {
            const data = new DataTransfer();
            fireDrag(source, 'dragstart', data);
            if (!data.types.length) await sleep(100);

            for (const type of data.types) seen.add(type);
            const type = [...data.types].find(name => /maillist/i.test(name));
            if (!type) {
                fireDrag(source, 'dragend', data);
                continue;
            }
            let details = {};
            try {
                details = JSON.parse(data.getData(type)) || {};
            } catch (_) {
                // The attachment count is still checked before sending.
            }
            const count = (details.rowKeys || details.latestItemIds || details.itemIds)?.length;
            if (count !== undefined && count !== keys.size) {
                fireDrag(source, 'dragend', data);
                throw new Error(`Outlook’s drag contained ${count} message(s) instead of ${keys.size}.`);
            }
            const sizes = [].concat(details.sizes ?? details.size ?? []).map(Number);
            const measured = sizes.length === keys.size && sizes.every(size => size > 0);
            return {
                source, data,
                subjects: (details.subjects || []).map(norm).filter(Boolean),
                bytes: measured ? sizes.reduce((sum, size) => sum + size, 0) : null,
                fields: Object.keys(details)
            };
        }
        throw new Error('Outlook didn’t start dragging the selected messages' +
            (seen.size ? ` (drag data: ${[...seen].join(', ')}).` : '.'));
    }

    // Returns the combined size and the subjects of the ticked messages.
    async function measureSelection(keys) {
        const { source, data, bytes, fields, subjects } = await pickUpSelection(keys);
        fireDrag(source, 'dragend', data);
        if (bytes === null) {
            throw new Error(`Outlook didn’t report message sizes (drag fields: ${fields.join(', ') || 'none'}). ` +
                'Clear “Max MB per email” to send without the size check.');
        }
        return { bytes, subjects };
    }

    // The subject present in subjects but not in known, when there is exactly one.
    function addedSubject(subjects, known) {
        const rest = [...subjects];
        for (const subject of known) {
            const at = rest.indexOf(subject);
            if (at >= 0) rest.splice(at, 1);
        }
        return rest.length === 1 ? rest[0] : undefined;
    }

    // Ticks messages from the front of the queue, tallying their size, and stops before the
    // batch would exceed either limit. The first message that doesn't fit stays in the queue.
    async function fillBatch(queue, size) {
        const batch = [];
        const keys = new Set();
        const limit = sendMode === 'attachments' ? sizeLimit() : Infinity;
        let bytes = 0;
        let skipped = 0;
        let missing = 0;
        let known = [];

        while (queue.length && batch.length < size && missing < size) {
            checkpoint();
            const message = queue[0];
            if (bytes + (message.bytes || 0) > limit) break;
            if (!await locateRow(message)) {
                log(`Skipped, no longer in the list: ${message.summary.slice(0, 80)}`);
                markMessage(message, 'skipped', 'no longer in the list');
                queue.shift();
                missing++;
                continue;
            }

            picked.set(message.key, message);
            await setRowSelection(message.key, true);
            checkpoint();
            keys.add(message.key);
            if (limit < Infinity) {
                const { bytes: total, subjects } = await measureSelection(keys);
                message.bytes = total - bytes;
                message.subject = addedSubject(subjects, known) || message.subject;
                if (total > limit) {
                    await setRowSelection(message.key, false);
                    checkpoint();
                    picked.delete(message.key);
                    keys.delete(message.key);
                    if (message.bytes <= limit) break;

                    // Remembered, so later reviews leave it out from the start.
                    state.tooLarge[message.key] = {
                        bytes: message.bytes, summary: message.summary.slice(0, 80), subject: message.subject
                    };
                    markMessage(message, 'skipped', `too large, ${megabytes(message.bytes)}`);
                    save();
                    log(`Skipped, too large to email (${megabytes(message.bytes)}): ${message.summary.slice(0, 80)}`);
                    queue.shift();
                    skipped++;
                    continue;
                }
                bytes = total;
                known = subjects;
            }
            batch.push(message);
            queue.shift();
        }
        return { batch, keys, bytes, skipped };
    }

    async function openNewDraft() {
        const create = buttons(/^new (?:e-?mail|mail|message)$/i)[0];
        if (create) {
            create.click();
        } else {
            // “N” is Outlook’s keyboard shortcut for a new message.
            const target = getRows()[0]?.element || document.body;
            pressKey(target, { key: 'n', code: 'KeyN', keyCode: 78 });
        }
        if (await waitFor(() => readDraft() && messageBody(), 75)) return;

        const parts = { 'Send button': sendButton(), 'To field': recipientField(), 'message body': messageBody() };
        const missing = Object.keys(parts).filter(name => !parts[name]);
        if (missing.length && missing.length < 3) {
            const editors = query('[contenteditable="true"]').map(el => el.getAttribute('aria-label') || 'unlabeled');
            throw new Error(`A draft seems to be open, but its ${missing.join(' and ')} wasn’t recognized. ` +
                `Editors seen: ${editors.join(' | ') || 'none'}.`);
        }
        throw new Error('A new draft didn’t open in this tab' +
            (create ? '.' : ', and Outlook’s New mail button wasn’t found.'));
    }

    // Returns whether Outlook accepted the drag over the draft.
    async function dropOnDraft({ source, data }) {
        const body = messageBody();
        if (!body) throw new Error('Could not find the draft’s message body.');
        fireDrag(body, 'dragenter', data);
        let accepted = fireDrag(body, 'dragover', data);
        await sleep(400);

        // Outlook can cover the draft with a “Drop messages here” target during a drag.
        const hint = query('div,span').filter(el => /^drop (?:messages?|items?|files?|emails?)\b.{0,30}$/i.test(label(el))).at(-1);
        const target = hint || (body.isConnected ? body : messageBody());
        if (!target) throw new Error('The draft closed while attaching messages.');
        if (hint) fireDrag(hint, 'dragenter', data);
        accepted = fireDrag(target, 'dragover', data) || accepted;
        await sleep(100);
        // Dropping only once avoids attaching the batch twice.
        accepted = fireDrag(target, 'drop', data) || accepted;
        fireDrag(source.isConnected ? source : document.body, 'dragend', data);
        return accepted;
    }

    // Opens a normal forward of one message. Returns the reason if Outlook offers no way to.
    async function openForward(message) {
        const keys = new Set([message.key]);
        const action = () => buttons(/^forward$/i).find(el => !el.closest('[role="option"]'));
        const row = getRows().find(r => keys.has(r.key) && selected(r));
        if (!row) throw new Error('The selected messages are no longer visible.');

        let command = action();
        if (!command) {
            const box = row.element.getBoundingClientRect();
            row.element.dispatchEvent(new MouseEvent('contextmenu', {
                bubbles: true, cancelable: true, button: 2,
                clientX: box.left + box.width / 3, clientY: box.top + box.height / 2
            }));
            command = await waitFor(action, 10);
        }
        if (!command) {
            const submenu = buttons(/^(?:(?:other|more) reply actions|(?:more )?forward options)$/i)[0];
            if (submenu) {
                submenu.click();
                command = await waitFor(action, 10);
            }
        }
        if (!command) {
            const items = query('[role="menuitem"]');
            const seen = items.map(label).filter(Boolean).slice(0, 30).join(', ');
            if (items[0]) pressKey(items[0], { key: 'Escape', code: 'Escape', keyCode: 27 });
            await sleep(300);
            await setRowSelection(message.key, true);
            checkpoint();

            // The menu can lack Forward, so this tries Outlook's keyboard shortcut, Ctrl+Shift+F.
            const target = getRows().find(r => r.key === message.key)?.element || row.element;
            pressKey(target, { key: 'F', code: 'KeyF', keyCode: 70, ctrlKey: true, shiftKey: true });
            if (!await waitFor(readDraft, 40)) {
                return 'Outlook didn’t offer “Forward”, and its keyboard shortcut didn’t open a draft. ' +
                    (seen ? `Its menu showed: ${seen}.` : 'Its right-click menu didn’t open.');
            }

            // The shortcut names no message, so make sure the draft is for the right one.
            const plain = text => fold(text).replace(/^(?:(?:fwd?|re)\s*:\s*)+/, '').replace(/[^\p{L}\p{N}]/gu, '');
            const subject = await waitFor(() => plain(readDraft()?.subject?.value), 25);
            if (!subject || !plain(message.summary).includes(subject.slice(0, 40))) {
                throw new Error('Could not confirm that the draft forwards the planned message.');
            }
            return '';
        }
        command.click();
        if (!await waitFor(readDraft, 75)) throw new Error('The forwarding draft didn’t open in this tab.');
        return '';
    }

    async function clearSelection() {
        // Earlier batches can still be ticked far outside the rendered rows.
        for (const message of [...picked.values()]) {
            const row = await nearRow(message);
            if (!row) continue;
            if (selected(row)) await setRowSelection(message.key, false);
            checkpoint();
            picked.delete(message.key);
        }
        const clear = () => !selectionCount() && !getRows().some(selected);
        if (!await waitFor(clear, 5)) {
            // Something else is ticked, such as messages selected by hand.
            const expected = selectionCount() || 0;
            let cleared = 0;
            await sweepRows(async rows => {
                for (const row of rows.filter(selected)) {
                    await setRowSelection(row.key, false);
                    checkpoint();
                    cleared++;
                }
                return cleared >= expected;
            }, true);
            if (!await waitFor(clear, 5)) throw new Error('Could not clear Outlook’s message selection.');
        }
        picked.clear();
    }

    function restoreUnread(p) {
        // Only unread-only batches can safely have their unread status restored.
        if (p.filter !== 'unread' || p.folderUrl !== folderUrl() || draftOpen()) return;
        try {
            if (!verifyView(p) && !p.unread) return;
            const actual = getRows().filter(selected).map(r => r.key).sort().join('|');
            const markUnread = buttons(/^Mark as unread$/i);
            if (actual === p.keys.slice().sort().join('|') && markUnread.length === 1) markUnread[0].click();
        } catch (_) {
            // Leave uncertain source messages untouched.
        }
    }

    function recordBatch() {
        const p = state.pending;
        const history = state.forwarded[p.folderUrl] ||= {};
        const sentAt = Date.now();
        for (const key of p.keys) history[key] = sentAt;
        if (p.name) state.batchNames[sentAt] = p.name;
        const session = state.session;
        if (session && session.id === p.runId) {
            session.sent.push({ name: p.name, mode: p.mode, time: sentAt, count: p.keys.length, subjects: p.subjects });
            for (const message of session.messages) {
                if (p.keys.includes(message.key)) message.status = p.mode === 'attachments' ? 'attached' : 'individual';
            }
        }
        state.pending = null;
        save();
        update();
    }

    // Groups the forwarding history into batches, newest first.
    function sentBatches() {
        const history = state.forwarded[(state.pending || state.armed)?.folderUrl] || {};
        const groups = [];
        for (const [key, time] of Object.entries(history).sort((a, b) => a[1] - b[1])) {
            const group = groups.at(-1);
            // Older versions stamped each message separately, a few milliseconds apart.
            if (group && time - group.time < 1000) group.keys.push(key);
            else groups.push({ time, keys: [key] });
        }
        return groups.reverse();
    }

    function requeueBounced() {
        if (running || plan || state.pending) return;
        const chosen = new Set([...$('history').children].filter(o => o.selected).map(o => Number(o.value)));
        const groups = sentBatches().filter(group => chosen.has(group.time));
        if (!groups.length) {
            log('Select the bounced batches in the list first.');
            return;
        }
        const count = groups.reduce((sum, group) => sum + group.keys.length, 0);
        if (!confirm(`Mark ${groups.length} batch(es), ${count} message(s), as not delivered? ` +
            'The next review will include them again.')) return;
        markUndelivered(groups);
    }

    function markUndelivered(groups) {
        const keys = groups.flatMap(group => group.keys);
        const history = state.forwarded[state.armed.folderUrl];
        for (const key of keys) delete history[key];
        for (const group of groups) delete state.batchNames[group.time];
        save();
        update();
        log(`${keys.length} message(s) will be included in the next review.`);
    }

    const BOUNCE = /rejected your message|undeliverable|delivery has failed|couldn['’]t be delivered/i;

    function batchNumber(text) {
        const match = text.match(/\bbatch (\d+) of (\d+)\b/i);
        return match && { number: Number(match[1]), total: Number(match[2]) };
    }

    // “batch 1 of 3” must not match inside “batch 1 of 39”.
    function mentions(text, name) {
        const at = name ? text.indexOf(name) : -1;
        return at >= 0 && !/\d/.test(text[at + name.length] || '');
    }

    // Collects unhandled rejection emails from the open folder: row key -> text.
    async function scanBounces() {
        const bounces = new Map();
        let quiet = 0;
        await sweepRows(rows => {
            const before = bounces.size;
            for (const row of rows) {
                const text = norm(row.element.innerText);
                if (BOUNCE.test(text) && !state.handledBounces[row.key]) bounces.set(row.key, text);
            }
            // Rejections arrive soon after sending, so there's no need to scan years of mail.
            quiet = bounces.size > before ? 0 : quiet + 1;
            return quiet >= 12;
        }, true, () => {});
        return bounces;
    }

    // Finds rejection emails in the open folder and re-queues the batches they refer to.
    async function checkBounces() {
        if (running || plan || state.pending || state.session) return;

        let bounces;
        running = true;
        paused = false;
        update();
        try {
            if (!state.armed) throw new Error('Arm the source folder first.');
            if (folderUrl() === state.armed.folderUrl) {
                throw new Error('Open your Inbox in Outlook, then click Check for Bounces again.');
            }
            log('Looking for rejected batches in the open folder.');
            bounces = await scanBounces();
        } catch (error) {
            log('STOP: ' + error.message);
            return;
        } finally {
            running = false;
            update();
        }

        const groups = sentBatches();
        const old = state.oldBatches || [];
        // Small test runs came first; the main run starts at the first full-size batch.
        const start = old.findIndex(batch => batch.count === Math.max(...old.map(b => b.count)));
        const unnamed = [...bounces.values()]
            .filter(text => !groups.some(group => mentions(text, state.batchNames[group.time])))
            .map(batchNumber).filter(Boolean);
        const mainTotal = Math.max(0, ...unnamed.map(batch => batch.total));

        const found = new Map();
        const unmatched = [];
        let byOrder = false;
        for (const [key, text] of bounces) {
            const batch = batchNumber(text);
            const named = groups.filter(group => mentions(text, state.batchNames[group.time]));
            let group = named.length === 1 ? named[0] : null;
            if (!named.length && batch && batch.total === mainTotal && start >= 0) {
                const time = old[start + batch.number - 1]?.time;
                group = groups.find(candidate => candidate.time === time) || null;
                if (group) byOrder = true;
            }
            const name = batch ? `batch ${batch.number} of ${batch.total}` : text.slice(0, 80);
            if (!group) {
                unmatched.push(name);
                continue;
            }
            const entry = found.get(group.time) || { group, name, bounces: [] };
            entry.bounces.push(key);
            found.set(group.time, entry);
        }

        if (unmatched.length) {
            log(`Could not match: ${unmatched.join('; ')}. If they still need resending, select them under Sent batches.`);
        }
        const entries = [...found.values()].sort((a, b) => a.group.time - b.group.time);
        if (!entries.length) {
            if (!unmatched.length) log('No new rejected batches found.');
            return;
        }
        const count = entries.reduce((sum, entry) => sum + entry.group.keys.length, 0);
        if (!confirm(`Rejected batches found:\n` + entries.map(({ group, name }) =>
            `• ${name}: sent ${new Date(group.time).toLocaleTimeString()}, ${group.keys.length} message(s)`).join('\n') +
            (byOrder ? '\n\nBatches without a saved subject line were matched by the order they were sent. ' +
                'Each should have been sent shortly before its rejection arrived.' : '') +
            `\n\nInclude these ${count} message(s) in the next review?`)) {
            log('Nothing was re-queued.');
            return;
        }
        for (const entry of entries) {
            for (const key of entry.bounces) state.handledBounces[key] = Date.now();
        }
        markUndelivered(entries.map(entry => entry.group));
        log(`Re-queued: ${entries.map(entry => entry.name).join(', ')}. Go back to “${state.armed.folder}” and click Review Batches.`);
    }

    function markMessage({ key, subject }, status, reason) {
        const entry = state.session?.messages.find(message => message.key === key);
        if (entry) Object.assign(entry, { status, reason, text: subject || entry.text });
    }

    function startSession({ batches, oversized, runId }) {
        const entry = ({ key, subject, summary }) => ({ key, text: subject || summary.slice(0, 150) });
        state.session = {
            id: runId,
            folder: state.folder,
            folderUrl: state.armed.folderUrl,
            email: state.email,
            started: Date.now(),
            completed: null,
            problem: '',
            sent: [],
            messages: [
                ...batches.flat().map(entry),
                // Known oversized messages were left out of the plan but still need reporting.
                ...oversized.map(r => ({ ...entry(r), status: 'skipped', reason: `too large, ${megabytes(r.bytes)}` }))
            ]
        };
        save();
    }

    function sessionReport(session) {
        const having = status => session.messages.filter(message => message.status === status);
        const [attached, individual, skipped, failed] = ['attached', 'individual', 'skipped', 'failed'].map(having);
        const unsent = session.messages.filter(message => !message.status);
        const bounced = session.sent.filter(email => email.bounced);
        const sum = emails => emails.reduce((total, email) => total + email.count, 0);
        const forwarded = attached.length + individual.length;
        const batches = session.sent.filter(email => email.mode === 'attachments');
        const singles = session.sent.filter(email => email.mode !== 'attachments');
        const short = text => norm(text).slice(0, 150);
        const complete = forwarded === session.messages.length && !bounced.length;

        const lines = [
            `Run ID: ${session.id}`,
            `Status: ${complete ? 'Complete' : forwarded ? 'Partially successful' : 'Nothing was forwarded'}`,
            `Source folder: ${session.folder}`,
            `Started: ${timestamp(session.started)}`,
            `Completed: ${timestamp(session.completed || Date.now())}`
        ];
        if (session.problem) lines.push(`Stopped early: ${session.problem}`);
        lines.push('', 'TOTALS',
            `Original messages selected: ${session.messages.length}`,
            `Batches sent: ${batches.length}`,
            `Messages forwarded as attachments: ${attached.length}`,
            `Messages forwarded individually: ${individual.length}`,
            `Messages skipped: ${skipped.length}`,
            `Messages failed: ${failed.length}`,
            `Messages not attempted: ${unsent.length}`,
            `Messages bounced: ${session.bouncesChecked ? `${sum(bounced)} (checked ${timestamp(session.bouncesChecked)})` :
                session.sent.length ? `not checked (${session.bounceNote || 'the check did not finish'})` : '0'}`,
            `Messages expected in Gmail: ${forwarded - sum(bounced)}`,
            'Selected = attachments + individual + skipped + failed + not attempted. Bounced messages were forwarded, then rejected.');

        const list = (title, items) => {
            if (items.length) lines.push('', `${title} (${items.length})`, ...items.map(item => `• ${item}`));
        };
        const describe = message => short(message.text) + (message.reason ? ` [${message.reason}]` : '');
        list('FORWARDED INDIVIDUALLY', singles.map(email => short(email.name) + (email.bounced ? ' [bounced]' : '')));
        list('SKIPPED', skipped.map(describe));
        list('FAILED', failed.map(describe));
        list('BOUNCED', bounced.flatMap(email => email.subjects.map(subject =>
            short(subject) + (email.mode === 'attachments' ? ` [in: ${email.name}]` : ''))));
        list('NOT ATTEMPTED', unsent.map(describe));

        if (batches.length) lines.push('', 'BATCH MANIFEST');
        for (const email of batches) {
            lines.push('', `${email.name} [${email.count} message(s)${email.bounced ? ', bounced' : ''}]`,
                ...email.subjects.map((subject, i) => `[${i + 1}] ${short(subject)}`));
        }
        lines.push('', `End of report ${session.id}`);
        return lines.join('\n');
    }

    function folderItem(name) {
        const items = query('[role="treeitem"],[data-folder-name]');
        const text = new RegExp(`^${fold(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\W*[\\d,.]+.*)?$`);
        return items.find(el => fold(el.getAttribute('data-folder-name')) === fold(name)) ||
            items.find(el => text.test(fold(label(el))));
    }

    // Waits for rejections, then looks for this session's in the Inbox and returns to the source folder.
    async function findSessionBounces(session) {
        if (!session.sent.length || session.bouncesChecked) return;

        const until = session.sent.at(-1).time + BOUNCE_WAIT;
        if (Date.now() < until) {
            log('Waiting up to 3 minutes for rejections, then sending the completion email. Click Pause to hold it.');
        }
        while (Date.now() < until) {
            checkpoint();
            await sleep(1000);
        }

        const inSource = () => folderUrl() === session.folderUrl;
        const separate = fold(session.folder) !== 'inbox';
        try {
            if (separate) {
                const inbox = folderItem('Inbox');
                if (!inbox) throw new Error('Inbox was not found in the folder pane');
                inbox.click();
                if (!await waitFor(() => !inSource(), 50)) throw new Error('Inbox did not open');
                // The previous folder's rows can stay up briefly.
                await sleep(2000);
            }
            if (!await waitFor(() => getRows().length, 50)) throw new Error('Inbox did not load');

            for (const text of (await scanBounces()).values()) {
                // The longest name wins, since one subject can be the start of another.
                const email = session.sent.filter(item => !item.bounced && mentions(text, item.name))
                    .sort((a, b) => b.name.length - a.name.length)[0];
                if (email) email.bounced = true;
            }
            session.bouncesChecked = Date.now();
        } catch (error) {
            if (paused) throw error;
            session.bounceNote = error.message;
            log(`Could not check for bounces: ${error.message}. The completion email will say so.`);
        } finally {
            save();
            if (separate && !inSource()) folderItem(session.folder)?.click();
        }
        await sleep(2000);
    }

    async function setBody(text) {
        const body = messageBody();
        if (!body) throw new Error('Could not find the draft’s message body.');
        body.focus();
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i += 40) {
            checkpoint();
            document.execCommand('insertText', false, (i ? '\n' : '') + lines.slice(i, i + 40).join('\n'));
            await sleep(50);
        }
        await sleep(500);

        // Outlook can reformat small details, so this checks both ends and the overall length.
        const squash = value => String(value || '').replace(/\s+/g, '');
        const written = squash(messageBody()?.textContent);
        if (!written.includes(squash(lines[0])) || !written.includes(squash(lines.at(-1))) ||
            written.length < squash(text).length * 0.95) {
            throw new Error('Could not confirm the completion email’s text.');
        }
    }

    async function sendEndcap(session) {
        await waitFor(() => getRows().length, 25);
        await openNewDraft();
        const subject = endcapSubject(session.folder, session.id);
        await setSubject(subject);
        await setRecipient(session.email);
        await setBody(sessionReport(session));
        checkpoint();

        const recipients = draftRecipients();
        if (recipients.length !== 1 || recipients[0] !== session.email) {
            throw new Error(`Could not confirm the recipient (found: ${recipients.join(', ') || 'none'}).`);
        }
        if (norm(readDraft()?.subject?.value) !== subject) throw new Error('Could not confirm the subject line.');
        await submitDraft(() => {
            // Saved first, so a retry can warn that this may already have been sent.
            session.endcapClicked = true;
            save();
        });
    }

    // Ends the approved session with its one completion email.
    async function completeSession() {
        const session = state.session;
        if (!session || running || state.pending) return;
        if (session.endcapClicked && !confirm('Outlook may already have sent this completion email. ' +
            'Check Sent Items first. Send it again?')) return;

        running = true;
        paused = false;
        update();
        try {
            if (!session.completed) {
                session.completed = Date.now();
                session.problem = 'Outlook was refreshed or closed during the run.';
            }
            save();
            if (draftOpen()) throw new Error('An email draft is still open.');
            await findSessionBounces(session);
            await sendEndcap(session);

            const bounced = session.sent.filter(email => email.bounced).length;
            state.session = null;
            save();
            log(`Completion email sent for run ${session.id}.` +
                (bounced ? ` ${bounced} email(s) bounced. Open your Inbox and click Check for Bounces to re-queue them.` : ''));
        } catch (error) {
            log(`STOP: ${error.message} The completion email is not confirmed as sent. ` +
                'Discard any open draft, then click Send Completion Email.');
        } finally {
            running = false;
            update();
        }
    }

    function discardCompletion() {
        if (!state.session || running || state.pending) return;
        if (!confirm(`Close run ${state.session.id} without sending its completion email?`)) return;
        log(`Closed run ${state.session.id} without a completion email.`);
        state.session = null;
        save();
        update();
    }

    async function submitDraft(beforeClick) {
        const send = await waitFor(() => buttons(SEND)[0], 25);
        if (!send) throw new Error('Outlook’s Send button stayed disabled.');
        beforeClick();
        send.click();

        // A click that leaves the draft open has not sent it.
        for (let attempt = 0, closed = 0; attempt < 150; attempt++) {
            await sleep(200);
            closed = draftOpen() ? 0 : closed + 1;
            if (closed >= 3) return;
        }
        throw new Error('The draft is still open.');
    }

    // Fills and sends one email from the front of the queue.
    async function sendBatch(queue, number, size) {
        if (!await waitFor(() => getRows().length, 75)) throw new Error('Outlook’s message list didn’t come back.');
        verifyArmed();
        verifyView(state);
        if (draftOpen()) throw new Error('Close existing email drafts first.');
        await clearSelection();

        let sendClicked = false;
        try {
            const { batch, keys, bytes, skipped } = await fillBatch(queue, size);
            checkpoint();
            if (!batch.length) {
                if (skipped) return { sent: false, skipped };
                throw new Error('None of this batch’s messages are in the list anymore.');
            }
            await sleep(300);
            verifySelection(keys);

            const attachments = sendMode === 'attachments';
            const measured = bytes ? ', ' + megabytes(bytes) : '';
            let subjects = [];
            let accepted = true;
            if (attachments) {
                if (!await locateRow(batch.at(-1))) throw new Error('A selected message disappeared from the list.');
                const drag = await pickUpSelection(keys);
                if (drag.bytes > sizeLimit()) throw new Error(`The batch is over ${state.maxMb} MB.`);
                subjects = drag.subjects;
                await openNewDraft();
                accepted = await dropOnDraft(drag);
            } else {
                const problem = await openForward(batch[0]);
                if (problem) {
                    // No draft opened, so the remaining messages can still be forwarded.
                    markMessage(batch[0], 'failed', 'Outlook offered no way to forward it');
                    save();
                    log(`Not forwarded: ${batch[0].summary.slice(0, 80)}. ${problem}`);
                    return { sent: false, skipped };
                }
            }

            // The size limit can add emails, so the total is updated as sizes become known.
            const total = Math.min(state.maxBatches || Infinity, number + Math.ceil(queue.length / size));
            const subject = subjectFor(number, total, batch.length, state.session.id);
            if (attachments) await setSubject(subject);
            await setRecipient(state.email);
            if (attachments) {
                // A drop Outlook ignored won't produce attachments later, so don't wait a full minute for it.
                await waitFor(() => draftAttachmentCount(subjects) >= batch.length &&
                    !query('[role="progressbar"]').length, accepted ? 300 : 50);
                await sleep(500);
            } else {
                // Lets Outlook finish copying the original's own files and images into the draft.
                await sleep(1500);
                await waitFor(() => !query('[role="progressbar"]').length, 300);
            }
            checkpoint();

            const draft = readDraft();
            if (!draft) throw new Error('The draft closed before it could be sent.');
            const recipients = draftRecipients();
            if (recipients.length !== 1 || recipients[0] !== state.email) {
                throw new Error(`Could not confirm the recipient (found: ${recipients.join(', ') || 'none'}).`);
            }
            if (attachments) {
                if (norm(draft.subject?.value) !== subject) throw new Error('Could not confirm the subject line.');
                const count = draftAttachmentCount(subjects);
                if (count < batch.length) {
                    const seen = [...new Set(query('[aria-label*="attach" i]').map(label))].slice(0, 8).join(' | ');
                    throw new Error(`Could only confirm ${count} of ${batch.length} attachments. ` +
                        (accepted ? 'Outlook accepted the drop.' : 'Outlook ignored the drop.') +
                        (seen ? ` Attachment labels seen: ${seen}.` : ''));
                }
                if (count > batch.length) log(`Outlook attached ${count} items, likely because of conversation threads.`);
            }

            // The draft's own subject lets Check for Bounces recognize a rejected forward.
            const name = attachments ? subject : norm(draft.subject?.value) || batch[0].summary.slice(0, 80);
            await submitDraft(() => {
                rememberBatch(batch, name, attachments ? subjects : [name]);
                sendClicked = true;
            });
            restoreUnread(state.pending);
            recordBatch();
            log(`Sent ${number} of ${total} (${batch.length} message(s)${measured}).`);
            return { sent: true, skipped };
        } catch (error) {
            throw new Error(error.message + (sendClicked ?
                ' Check Sent Items, then click Record Sent or Release Unsent.' :
                ` Batch ${number} was not sent. Discard its draft if one is open.`));
        }
    }

    async function approve() {
        if (!plan || running || state.pending || state.session) return;

        const { batches, size } = plan;
        sendMode = plan.mode;
        const messages = batches.flat();
        const queue = [...messages];
        startSession(plan);
        const session = state.session;
        const limit = state.maxBatches || Infinity;
        plan = null;
        running = true;
        paused = false;
        update();
        try {
            log('Approved. Keep this tab in front and don’t use Outlook until it finishes.');
            let count = 0;
            let tooLarge = 0;
            while (queue.length && count < limit) {
                checkpoint();
                const { sent, skipped } = await sendBatch(queue, count + 1, size);
                tooLarge += skipped;
                if (!sent) continue;
                count++;
                if (queue.length && count < limit) await sleep(state.delay * 1000);
            }
            log(`Finished: ${count} email(s) sent to ${state.email}.` +
                (tooLarge ? ` ${tooLarge} message(s) were too large and were not sent.` : '') +
                (queue.length ? ` ${queue.length} planned message(s) are left for the next run.` : ''));
        } catch (error) {
            log('STOP: ' + error.message);
            session.problem = error.message;
            if (!error.message.startsWith('Paused.')) {
                // Messages taken from the queue without being sent belong to the batch that failed.
                const open = new Set([...queue.map(r => r.key), ...(state.pending?.keys || [])]);
                for (const message of messages) {
                    const entry = session.messages.find(r => r.key === message.key);
                    if (!entry.status && !open.has(message.key)) markMessage(message, 'failed', 'its batch could not be sent');
                }
            }
        } finally {
            session.completed = Date.now();
            save();
            running = false;
            update();
        }
        if (state.pending) log('The completion email will be sent after you resolve this batch.');
        else await completeSession();
    }

    function cancelPlan() {
        if (!plan || running) return;
        plan = null;
        update();
        log('Plan canceled. Nothing was sent.');
    }

    async function recordSent() {
        if (!state.pending || running) return;

        if (!confirm(
            'Confirm that this exact batch was successfully sent to ' +
            state.pending.email + '.'
        )) return;

        const count = state.pending.keys.length;
        recordBatch();
        log(`Recorded ${count} forwarded message(s).`);
        await completeSession();
    }

    async function releasePending() {
        if (!state.pending || running) return;

        if (confirm(
            'Confirm this batch was NOT sent. ' +
            'Discard any unsent draft and clear the Outlook selection first.'
        )) {
            for (const key of state.pending.keys) markMessage({ key }, 'failed', 'reported as not sent');
            state.pending = null;
            save();
            update();
            log('Unsent batch released.');
            await completeSession();
        }
    }

    async function arm() {
        if (running || plan || state.pending || state.session) return;

        running = true;
        paused = false;
        update();
        try {
            readSettings();
            verifyView(state);

            state.armed = {
                folderUrl: folderUrl(),
                folder: state.folder,
                filter: state.filter,
                email: state.email
            };

            save();
            log(`Armed “${state.folder}” (${FILTERS[state.filter].name}) for ${state.email}.`);

        } catch (e) {
            log(e.message);
        } finally {
            running = false;
            update();
        }
    }

    const panel = document.createElement('div');
    panel.id = 'outlook-email-forwarder-panel';

    panel.style.cssText = `
        position: fixed;
        bottom: 20px;
        right: 20px;
        z-index: 2147483647;
        width: 380px;
        max-width: calc(100vw - 40px);
        box-sizing: border-box;
        max-height: 85vh;
        overflow: auto;
        background: #ffffff;
        color: #222222;
        border: 1px solid #aaa;
        border-radius: 12px;
        padding: 16px;
        box-shadow: 0 4px 24px #0003;
        font: 13px/1.5 Arial, sans-serif;
        text-align: left;
    `;

    // Building nodes directly also works on pages that restrict HTML string insertion.
    const controls = new Map();
    const $ = id => controls.get(id);
    const fieldStyle = 'display:block;width:100%;margin:4px 0 0;padding:6px;box-sizing:border-box';
    const buttonRow = 'display:flex;gap:5px;flex-wrap:wrap';

    function element(tag, style = '', ...children) {
        const el = document.createElement(tag);
        if (style) el.style.cssText = style;
        if (children.length) el.append(...children);
        return el;
    }

    function control(id, el, props = {}) {
        Object.assign(el, props, { id: panel.id + '-' + id });
        controls.set(id, el);
        return el;
    }

    function field(tag, label, input) {
        const caption = element('label', '', label);
        caption.htmlFor = input.id;
        return element(tag, '', caption, input);
    }

    const input = (id, props) => control(id, element('input', fieldStyle), props);
    const dropdown = (id, options) => control(id, element('select', fieldStyle,
        ...options.map(([value, name]) => Object.assign(element('option', '', name), { value }))));
    const button = (id, name) => control(id, element('button', '', name), { type: 'button' });

    panel.append(
        element('div', 'display:flex;justify-content:space-between',
            element('strong', 'font-size:17px', 'Outlook Email Forwarder'),
            button('collapse', 'Hide')),
        control('body', element('div', '',
            element('p', '', 'Open your source folder and select the same message filter in Outlook.'),
            field('p', 'Source folder', input('folder', { type: 'text' })),
            field('p', 'Destination email (Gmail)',
                input('email', { type: 'email', placeholder: 'you@gmail.com' })),
            field('p', 'Message filter', dropdown('filter',
                Object.entries(FILTERS).map(([key, filter]) => [key, filter.name]))),
            element('div', 'display:grid;grid-template-columns:1fr 1fr;gap:8px',
                field('div', 'Max messages per batch', input('batch', { type: 'number', min: '1', max: '50' })),
                field('div', 'Delay (seconds)', input('delay', { type: 'number', min: '3' }))),
            element('div', 'display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px',
                field('div', 'Max batches (blank = all)', input('max', { type: 'number', min: '1' })),
                field('div', 'Max MB per email', input('maxmb', { type: 'number', min: '1', placeholder: 'No limit' }))),
            field('p', 'Subject line ({folder}, {date}, {batch}, {total}, {count}, {run_id})',
                input('subject', { type: 'text' })),
            field('p', 'Forwarding mode', dropdown('mode', [
                ['attachments', 'Batches, as email attachments'],
                ['individual', 'One email per message (keeps its subject)']
            ])),
            element('p', '', element('label', '',
                control('dry', element('input'), { type: 'checkbox' }), ' Dry run')),
            element('div', buttonRow,
                button('arm', 'Arm Folder'), button('start', 'Review Batches'),
                button('skipped', 'Review Skipped'), button('pause', 'Pause')),
            control('status', element('p', 'font-weight:bold')),
            control('pending', element('pre', 'white-space:pre-wrap;max-height:200px;overflow:auto')),
            element('div', buttonRow,
                button('approve', 'Approve & Send'), button('cancel', 'Cancel Plan')),
            element('div', buttonRow,
                button('sent', 'Record Sent'), button('release', 'Release Unsent')),
            element('div', buttonRow,
                button('endcap', 'Send Completion Email'), button('dropcap', 'Skip Completion Email')),
            field('p', 'Sent batches (select any that bounced; Ctrl+click for several)',
                control('history', element('select', fieldStyle), { multiple: true, size: 5 })),
            element('div', buttonRow,
                button('bounces', 'Check for Bounces'), button('requeue', 'Resend Selected')),
            control('log', element('pre',
                'white-space:pre-wrap;max-height:180px;overflow:auto;background:#f1f3f5;padding:8px',
                'Ready.'))))
    );

    function update() {
        const source = state.pending || state.armed;
        const count = Object.keys(
            state.forwarded[source?.folderUrl] || {}
        ).length;

        $('status').textContent =
            (running ? 'Working' :
                state.pending ? 'Was this batch sent?' :
                    state.session ? 'Completion email not sent' :
                    plan ? 'Waiting for approval' :
                        paused ? 'Paused' : 'Idle') +
            (source ? ` | ${source.folder} | Forwarded: ${count}` : ' | Folder not armed');

        $('pending').textContent = state.pending
            ? `To: ${state.pending.email}\n${state.pending.summaries.join('\n')}`
            : plan ? describePlan(plan)
                : state.session && !running ? sessionReport(state.session) : '';

        const groups = sentBatches();
        const shown = groups.map(group => group.time).join();
        if ($('history').shown !== shown) {
            // Rebuilding only on changes keeps the user's selection.
            $('history').shown = shown;
            $('history').replaceChildren(...groups.map(({ time, keys }) => Object.assign(
                element('option', '', `${new Date(time).toLocaleString()}, ${keys.length} message(s)` +
                    (state.batchNames[time] ? `, ${state.batchNames[time]}` : '')), { value: String(time) })));
        }

        const locked = running || !!plan || !!state.pending || !!state.session;
        for (const id of ['arm', 'start', 'skipped', 'folder', 'filter', 'email', 'batch', 'delay', 'max', 'maxmb', 'subject', 'mode', 'dry', 'history', 'requeue', 'bounces']) {
            $(id).disabled = locked;
        }
        $('approve').disabled = $('cancel').disabled = running || !plan;
        $('sent').disabled = $('release').disabled = running || !state.pending;
        $('endcap').disabled = $('dropcap').disabled = running || !!state.pending || !state.session;
    }

    $('arm').onclick = arm;
    $('start').onclick = () => run();
    $('skipped').onclick = () => run(true);
    $('approve').onclick = approve;
    $('cancel').onclick = cancelPlan;
    $('sent').onclick = recordSent;
    $('release').onclick = releasePending;
    $('endcap').onclick = completeSession;
    $('dropcap').onclick = discardCompletion;
    $('requeue').onclick = requeueBounced;
    $('bounces').onclick = checkBounces;

    $('pause').onclick = () => {
        paused = true;
        if (running) log('Pausing. An email that is already sending will finish.');
        update();
    };

    $('collapse').onclick = () => {
        $('body').hidden = !$('body').hidden;
        $('collapse').textContent =
            $('body').hidden ? 'Show' : 'Hide';
    };

    function initializePanel() {
        try {
            Object.assign(state, GM_getValue(KEY, {}));
            migrateLegacyState();
            if (state.mode === 'auto') state.mode = 'attachments';
            if (!state.oldBatches && state.armed) {
                // Saved once, so re-queuing a batch doesn't renumber the ones after it.
                state.oldBatches = sentBatches().reverse()
                    .filter(group => !state.batchNames[group.time])
                    .map(({ time, keys }) => ({ time, count: keys.length }));
                save();
            }
            $('max').value = state.maxBatches || '';
            $('maxmb').value = state.maxMb || '';
            $('subject').value = state.subject;
            $('folder').value = state.folder;
            $('filter').value = state.filter;
            $('email').value = state.email;
            $('batch').value = state.batchSize;
            $('delay').value = state.delay;
            $('mode').value = state.mode;
            $('dry').checked = state.dryRun;
            update();
        } catch (error) {
            // Keep the panel visible but do not allow work without saved history.
            for (const el of controls.values()) {
                if (el !== $('collapse') && 'disabled' in el) el.disabled = true;
            }
            $('status').textContent = 'Could not load saved settings from the userscript manager.';
            console.error('[Outlook Email Forwarder] Startup failed:', error);
        }
    }

    let initialized = false;
    function syncPanel() {
        if (!/^\/(?:mail|owa)(?:\/|$)/i.test(location.pathname)) {
            if (panel.parentNode) panel.remove();
            return;
        }
        if (!document.body || panel.parentNode === document.body) return;

        if (!initialized) {
            initialized = true;
            initializePanel();
        }
        document.body.appendChild(panel);
    }

    // Outlook switches between apps without a full reload and can replace the body.
    syncPanel();
    setInterval(syncPanel, 1000);

})();
