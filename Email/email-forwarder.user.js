// ==UserScript==
// @name         Outlook Email Forwarder
// @namespace    https://github.com/amallar428/Userscripts
// @version      1.2.5
// @description  Prepare batches of Outlook forwards from a selected folder and message filter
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
        dryRun: true,
        mode: 'auto',
        armed: null,
        forwarded: {},
        pending: null
    };

    let running = false;
    let paused = false;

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
        return norm(
            el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            el.textContent
        );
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
        return location.origin + location.pathname.replace(/\/$/, '');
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
                if (match) (prefixed || el.matches(checkedMenuItems) ? explicit : plain).add(match);
            }
        }

        const matches = explicit.size ? explicit : plain;
        return matches.size === 1 ? [...matches][0] : null;
    }

    function outlookFilterMenuOpen(options = query(VIEW_FILTER_OPTIONS)) {
        return options.length > 0 ||
            document.getElementById('mailListFilterMenu')?.getAttribute('aria-expanded') === 'true';
    }

    async function observeOutlookFilterMenu(url) {
        const trigger = document.getElementById('mailListFilterMenu');
        if (!outlookFilterMenuOpen() &&
            (!visible(trigger) || trigger.disabled || trigger.getAttribute('aria-disabled') === 'true')) return null;

        let sawMenu = false;
        let latest = null;
        let choiceMade = false;
        let askedToClose = false;
        function noteChoice(event) {
            if (event.type !== 'click' && !['Enter', ' ', 'Spacebar'].includes(event.key)) return;
            if (event.target?.closest?.(VIEW_FILTER_OPTIONS)) {
                sawMenu = true;
                choiceMade = true;
                return;
            }
            const button = event.target?.closest?.('button,[role="button"]');
            const clear = button && filterLabels(button).some(text => /^clear (?:the )?filters?$/.test(text));
            if (sawMenu && (clear || event.target?.closest?.('#mailListFilterMenu'))) choiceMade = true;
        }

        document.addEventListener('click', noteChoice, true);
        document.addEventListener('keydown', noteChoice, true);
        try {
            if (!outlookFilterMenuOpen()) {
                log('Open Outlook’s Filter menu so the script can read the checked option (20 seconds).');
            }
            for (let attempt = 0; attempt < 200; attempt++) {
                if (paused || folderUrl() !== url) return null;
                const options = query(VIEW_FILTER_OPTIONS);
                if (outlookFilterMenuOpen(options)) {
                    sawMenu = true;
                    if (options.length) latest = checkedOutlookFilter(options);
                    if (latest && !choiceMade && !askedToClose) {
                        askedToClose = true;
                        log(`Outlook shows “${FILTERS[latest].name}”. Click a blank area to close the menu.`);
                    }
                } else if (sawMenu) {
                    const active = activeFilter();
                    if (active || !choiceMade) return active || latest;

                    // The menu closed on a selection; the last checked item may be stale.
                    log('The filter may have changed. Reopen Outlook’s Filter menu to verify the new selection.');
                    sawMenu = false;
                    latest = null;
                    choiceMade = false;
                    askedToClose = false;
                }
                await sleep(100);
            }
            return null;
        } finally {
            document.removeEventListener('click', noteChoice, true);
            document.removeEventListener('keydown', noteChoice, true);
        }
    }

    function requireFilter(expected, active) {
        if (active === expected) return;
        const filter = FILTERS[expected];
        const detail = active ? `Outlook currently shows “${FILTERS[active].name}”.` :
            'The active Outlook filter could not be verified.';
        throw new Error(`Select “${filter.menu || filter.name}” in Outlook’s Filter menu. ${detail}`);
    }

    async function verifyView(settings) {
        const url = folderUrl();
        verifySourceFolder(settings.folder);

        let active = activeFilter();
        if (!active || outlookFilterMenuOpen()) {
            active = await observeOutlookFilterMenu(url);
            if (paused) return;
            if (folderUrl() !== url) throw new Error('Outlook changed folders while checking the filter. Try again.');
            verifySourceFolder(settings.folder);
        }
        requireFilter(settings.filter, active);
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

    async function selectRows(rows) {
        if (getRows().some(selected)) {
            throw new Error('Clear existing Outlook selection first.');
        }

        for (const row of rows) {
            if (paused) return;
            await setRowSelection(row.key, true);
        }

        if (!paused) verifySelection(rows);
    }

    function verifySelection(rows) {
        const actual = getRows()
            .filter(selected)
            .map(r => r.key)
            .sort()
            .join('|');

        const expected = rows
            .map(r => r.key)
            .sort()
            .join('|');

        if (actual !== expected) {
            throw new Error('Selection does not match planned batch.');
        }
    }

    function rememberBatch(rows) {
        state.pending = {
            ...state.armed,
            keys: rows.map(r => r.key),
            summaries: rows.map(r => r.summary),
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
        state.mode = $('mode').value;
        state.dryRun = $('dry').checked;

        save();
    }

    async function run() {
        if (running || state.pending) return;

        running = true;
        paused = false;
        update();

        try {
            readSettings();
            verifyArmed();
            await verifyView(state);
            if (paused) return;

            if (buttons(/^Send(?:\s*\(Ctrl\+Enter\))?$/i).length) {
                throw new Error('Close existing email drafts first.');
            }

            const done = state.forwarded[state.armed.folderUrl] || {};

            const rows = getRows();
            if (!rows.length) {
                log('No message rows recognized in this view. If the folder isn’t empty, scroll the message list and retry.');
                return;
            }

            const size = state.mode === 'individual'
                ? 1 : state.batchSize;

            let candidates = rows.filter(r => !done[r.key] && !(r.legacyKey && done[r.legacyKey])).slice(0, size);

            if (!candidates.length) {
                log(`All ${rows.length} recognized message(s) are already in the forwarding history. Scroll for more.`);
                return;
            }

            log('Found ' + candidates.length + ' candidate(s).');
            const unavailable = candidates.filter(row => !row.checkbox).length;

            if (state.dryRun) {
                for (const r of candidates) log(r.summary);
                if (unavailable) log(`${unavailable} candidate(s) lack a usable selection checkbox. ${CHECKBOX_HINT}`);
                log('DRY RUN complete. No messages selected or drafts opened.');
                return;
            }

            if (unavailable) throw new Error(`${unavailable} candidate(s) lack a usable selection checkbox. ${CHECKBOX_HINT}`);

            if (!confirm(
                `Prepare forwarding for ${candidates.length} message(s) from ` +
                `“${state.folder}” (${FILTERS[state.filter].name}) to ${state.email}?`
            )) return;

            // The synchronous confirmation does not allow interacting with Outlook.
            // Recheck the source and rows without reopening the filter menu.
            verifyArmed();
            verifySourceFolder(state.folder);
            const active = activeFilter();
            if (active) requireFilter(state.filter, active);
            const recognized = getRows();
            if (recognized.some(selected)) throw new Error('Clear existing Outlook selection first.');
            const currentRows = new Map(recognized.map(row => [row.key, row]));
            candidates = candidates.map(row => currentRows.get(row.key));
            if (candidates.some(row => !row)) throw new Error('Message list changed. Try again.');
            if (candidates.some(row => !row.checkbox)) throw new Error('Selection controls changed. ' + CHECKBOX_HINT);
            rememberBatch(candidates);
            await selectRows(candidates);

            if (paused) return;
            await sleep(500);
            if (paused) return;
            verifyArmed();
            verifySelection(candidates);

            const attachmentAction =
                buttons(/^Forward as attachments?$/i);

            if (
                state.mode !== 'individual' &&
                attachmentAction.length === 1
            ) {
                attachmentAction[0].click();

                log('Attachment draft opened. Check attachments and address.');
            } else if (state.mode === 'attachments') {
                log('Batch selected. Use Outlook attachment drag-and-drop manually.');
            } else {
                // Safely deselect the batch and fall back to one message.
                for (const row of getRows().filter(selected)) {
                    if (paused) return;
                    await setRowSelection(row.key, false);
                }

                if (paused) return;
                if (getRows().some(selected)) {
                    throw new Error('Could not clear selection.');
                }

                candidates = candidates.slice(0, 1);
                rememberBatch(candidates);
                await selectRows(candidates);

                if (paused) return;
                await sleep(400);
                if (paused) return;
                verifyArmed();
                verifySelection(candidates);

                const forward = buttons(/^Forward$/i);

                if (forward.length === 1) {
                    forward[0].click();
                    log('Individual forwarding draft opened.');
                } else {
                    log('Use Outlook’s Forward action manually.');
                }
            }

            log('Destination: ' + state.email);
            log('Verify recipient, attachments and message, then send using Outlook.');
            log('After confirming delivery, click Record Sent.');

        } catch (error) {
            log('STOP: ' + error.message);
        } finally {
            running = false;
            update();
        }
    }

    async function recordSent() {
        if (!state.pending || running) return;

        if (!confirm(
            'Confirm that this exact batch was successfully sent to ' +
            state.pending.email + '.'
        )) return;

        const p = state.pending;

        running = true;
        update();
        try {
            // Only unread-only batches can safely have their unread status restored.
            if (p.filter === 'unread' && p.folderUrl === folderUrl() && !outlookFilterMenuOpen()) {
                try {
                    verifySourceFolder(p.folder);
                    requireFilter(p.filter, activeFilter());

                    const rows = getRows().filter(selected);
                    const actual = rows.map(r => r.key).sort().join('|');
                    const expected = p.keys.slice().sort().join('|');

                    const markUnread = buttons(/^Mark as unread$/i);

                    if (
                        actual === expected &&
                        markUnread.length === 1 &&
                        !buttons(/^Send(?:\s*\(Ctrl\+Enter\))?$/i).length
                    ) {
                        markUnread[0].click();
                        log('Requested restoration of unread status.');
                    }
                } catch (_) {
                    // Leave uncertain source messages untouched.
                }
            }

            const history = state.forwarded[p.folderUrl] ||= {};
            for (const key of p.keys) {
                history[key] = Date.now();
            }
            state.pending = null;
            save();
            log('Recorded ' + p.keys.length + ' forwarded message(s).');
        } finally {
            running = false;
            update();
        }

        if (!paused && confirm('Prepare the next batch?')) {
            running = true;
            update();

            await sleep(state.delay * 1000);

            running = false;
            update();

            if (!paused) await run();
        }
    }

    function releasePending() {
        if (!state.pending || running) return;

        if (confirm(
            'Confirm this batch was NOT sent. ' +
            'Discard any unsent draft and clear the Outlook selection first.'
        )) {
            state.pending = null;
            save();
            update();
            log('Unsent batch released.');
        }
    }

    async function arm() {
        if (running || state.pending) return;

        running = true;
        paused = false;
        update();
        try {
            readSettings();
            await verifyView(state);
            if (paused) return;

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
                field('div', 'Batch size', input('batch', { type: 'number', min: '1', max: '50' })),
                field('div', 'Delay (seconds)', input('delay', { type: 'number', min: '3' }))),
            field('p', 'Forwarding mode', dropdown('mode', [
                ['auto', 'Automatic / individual fallback'],
                ['attachments', 'Attachments'],
                ['individual', 'Individual']
            ])),
            element('p', '', element('label', '',
                control('dry', element('input'), { type: 'checkbox' }), ' Dry run')),
            element('div', buttonRow,
                button('arm', 'Arm Folder'), button('start', 'Start / Resume'), button('pause', 'Pause')),
            control('status', element('p', 'font-weight:bold')),
            element('div', buttonRow,
                button('sent', 'Record Sent'), button('release', 'Release Unsent')),
            control('pending', element('pre', 'white-space:pre-wrap;max-height:100px;overflow:auto')),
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
                state.pending ? 'Pending confirmation' :
                    paused ? 'Paused' : 'Idle') +
            (source ? ` | ${source.folder} | Forwarded: ${count}` : ' | Folder not armed');

        $('pending').textContent = state.pending
            ? `To: ${state.pending.email}\n${state.pending.summaries.join('\n')}`
            : '';

        $('start').disabled = running || !!state.pending;
        $('arm').disabled = running || !!state.pending;
        $('sent').disabled = running || !state.pending;
        $('release').disabled = running || !state.pending;

        for (const id of ['folder', 'filter', 'email', 'batch', 'delay', 'mode', 'dry']) {
            $(id).disabled = running || !!state.pending;
        }
    }

    $('arm').onclick = arm;
    $('start').onclick = run;
    $('sent').onclick = recordSent;
    $('release').onclick = releasePending;

    $('pause').onclick = () => {
        paused = true;
        log('Paused. Pending drafts retained.');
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
