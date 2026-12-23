// @namespace    https://github.com/amallar428/Userscripts
// @author       amallar428
// @updateURL    https://raw.githubusercontent.com/amallar428/Userscripts/main/Email/email-forwarder.user.js
// @downloadURL  https://raw.githubusercontent.com/amallar428/Userscripts/main/Email/email-forwarder.user.js


// ==UserScript==
// @name         Outlook Email Forwarder
// @namespace    https://github.com/amallar428/Userscripts
// @version      1.2.0
// @description  Prepare batches of Outlook forwards from a selected folder and message filter
// @author       amallar428
// @match        https://outlook.cloud.microsoft/mail/*
// @match        https://outlook.office.com/mail/*
// @match        https://outlook.office365.com/mail/*
// @match        https://outlook.live.com/mail/*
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
        pending: null,
        ...GM_getValue(KEY, {})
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

    function matchesFolder(el, name) {
        const text = fold(label(el));
        return text === name || text.replace(/\s*\(\d+\)$/, '') === name;
    }

    function activeFilter() {
        const explicit = new Set();
        const plain = new Set();
        const checkedMenuItems = '[role="menuitemradio"][aria-checked="true"]';
        for (const el of query('button,[role="button"],[role="combobox"],' + checkedMenuItems)) {
            if (el.closest('nav,[role="navigation"],[role="tree"],[role="dialog"],' +
                '[role="option"],[role="row"],[role="listitem"],[data-message-id],[data-item-id]')) continue;
            if (el.closest('[role="menu"]') && !el.matches(checkedMenuItems)) continue;

            for (const text of [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent].map(fold)) {
                const prefixed = text.match(/^filter(?: by)?\s*[:,–-]\s*(.+)$/) ||
                    text.match(/^filter(?: by)?\s*\((.+)\)$/);
                const name = prefixed ? norm(prefixed[1]) : text;
                const match = Object.keys(FILTERS).find(key => FILTERS[key].labels.includes(name));
                if (match) (prefixed || el.matches(checkedMenuItems) ? explicit : plain).add(match);
            }
        }

        const matches = explicit.size ? explicit : plain;
        return matches.size === 1 ? [...matches][0] : null;
    }

    function verifyView(settings) {
        const selectedFolders = query('[role="treeitem"][aria-selected="true"],' +
            '[aria-current="page"],[aria-current="true"]').filter(el =>
            el.closest('[role="treeitem"],[role="tree"]'));
        const folderLabels = selectedFolders.length ? selectedFolders :
            query('[aria-current="page"],[aria-current="true"],h1,h2,[role="heading"]')
                .filter(el => !el.closest('nav,[role="navigation"],[role="dialog"],[role="option"],[role="listitem"]'));
        if (!folderLabels.some(el => matchesFolder(el, fold(settings.folder)))) {
            throw new Error(`Open the “${settings.folder}” folder in Outlook first.`);
        }

        const active = activeFilter();
        if (active !== settings.filter) {
            const filter = FILTERS[settings.filter];
            const detail = active ? `Outlook currently shows “${FILTERS[active].name}”.` :
                'The active Outlook filter could not be verified.';
            throw new Error(`Select “${filter.menu || filter.name}” in Outlook’s Filter menu. ${detail}`);
        }
    }

    function verifyArmed() {
        const armed = state.armed;
        if (!armed || armed.folderUrl !== folderUrl() ||
            fold(armed.folder) !== fold(state.folder) ||
            armed.email !== state.email || armed.filter !== state.filter) {
            throw new Error('Folder, destination, or filter changed. Click Arm Folder.');
        }
    }

    function getRows() {
        const candidates = query(
            '[role="option"],[role="row"],[role="listitem"],' +
            '[data-item-id],[data-message-id]'
        );

        const rows = candidates.map(el => {
            if (el.closest('[role="tree"],nav,[role="navigation"]')) {
                return null;
            }

            const checks = query(
                'input[type="checkbox"],[role="checkbox"],' +
                'button[aria-label]',
                el
            ).filter(c =>
                c.matches('input[type="checkbox"],[role="checkbox"]') ||
                /^(Select|Deselect)( message| item)?$/i.test(label(c))
            );

            if (checks.length !== 1) return null;

            const summary = norm(el.innerText);

            if (!summary) return null;

            const id =
                el.getAttribute('data-message-id') ||
                el.getAttribute('data-item-id');

            return {
                element: el,
                checkbox: checks[0],
                key: hash(id ? 'id:' + id : 'text:' + summary),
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
        const c = row.checkbox;

        return c.checked === true ||
            c.getAttribute('aria-checked') === 'true' ||
            c.getAttribute('aria-pressed') === 'true' ||
            row.element.getAttribute('aria-selected') === 'true' ||
            /^Deselect( message| item)?$/i.test(label(c));
    }

    function selectRows(rows) {
        if (getRows().some(selected)) {
            throw new Error('Clear existing Outlook selection first.');
        }

        for (const row of rows) {
            if (!row.checkbox.isConnected) {
                throw new Error('Message list changed.');
            }

            row.checkbox.click();

            if (!selected(row)) {
                throw new Error('Could not verify message selection.');
            }
        }

        verifySelection(rows);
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
            verifyView(state);

            if (buttons(/^Send(?:\s*\(Ctrl\+Enter\))?$/i).length) {
                throw new Error('Close existing email drafts first.');
            }

            const done = state.forwarded[state.armed.folderUrl] || {};

            let candidates = getRows().filter(r => !done[r.key]);

            const size = state.mode === 'individual'
                ? 1 : state.batchSize;

            candidates = candidates.slice(0, size);

            if (!candidates.length) {
                log('No eligible recognized messages. Scroll to more messages and retry.');
                return;
            }

            log('Found ' + candidates.length + ' candidate(s).');

            if (state.dryRun) {
                for (const r of candidates) log(r.summary);
                log('DRY RUN complete. No Outlook controls clicked.');
                return;
            }

            if (!confirm(
                `Prepare forwarding for ${candidates.length} message(s) from ` +
                `“${state.folder}” (${FILTERS[state.filter].name}) to ${state.email}?`
            )) return;

            verifyArmed();
            verifyView(state);
            rememberBatch(candidates);
            selectRows(candidates);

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
                    row.checkbox.click();
                }

                if (getRows().some(selected)) {
                    throw new Error('Could not clear selection.');
                }

                candidates = candidates.slice(0, 1);
                rememberBatch(candidates);
                selectRows(candidates);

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

        // Only unread-only batches can safely have their unread status restored.
        if (p.filter === 'unread' && p.folderUrl === folderUrl()) {
            try {
                verifyView(p);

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
        update();

        log('Recorded ' + p.keys.length + ' forwarded message(s).');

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

    function arm() {
        if (running) return;
        try {
            if (state.pending) {
                throw new Error('Resolve pending batch first.');
            }

            readSettings();
            verifyView(state);

            state.armed = {
                folderUrl: folderUrl(),
                folder: state.folder,
                filter: state.filter,
                email: state.email
            };

            save();
            update();
            log(`Armed “${state.folder}” (${FILTERS[state.filter].name}) for ${state.email}.`);

        } catch (e) {
            log(e.message);
        }
    }

    const panel = document.createElement('div');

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

    const fieldStyle = 'display:block;width:100%;margin:4px 0 0;padding:6px;box-sizing:border-box';
    panel.innerHTML = `
        <div style="display:flex;justify-content:space-between">
            <strong style="font-size:17px">
                Outlook Email Forwarder
            </strong>
            <button id="collapse">Hide</button>
        </div>

        <div id="body">

            <p>Open your source folder and select the same message filter in Outlook.</p>

            <p>
                <label for="folder">Source folder</label>
                <input id="folder" type="text" style="${fieldStyle}">
            </p>

            <p>
                <label for="email">Destination email (Gmail)</label>
                <input id="email" type="email"
                    placeholder="you@gmail.com" style="${fieldStyle}">
            </p>

            <p>
                <label for="filter">Message filter</label>
                <select id="filter" style="${fieldStyle}">
                    ${Object.entries(FILTERS).map(([key, filter]) =>
                        `<option value="${key}">${filter.name}</option>`).join('')}
                </select>
            </p>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                <div>
                    <label for="batch">Batch size</label>
                    <input id="batch" type="number" min="1" max="50" style="${fieldStyle}">
                </div>
                <div>
                    <label for="delay">Delay (seconds)</label>
                    <input id="delay" type="number" min="3" style="${fieldStyle}">
                </div>
            </div>

            <p>
                <label for="mode">Forwarding mode</label>
                <select id="mode" style="${fieldStyle}">
                    <option value="auto">Automatic / individual fallback</option>
                    <option value="attachments">Attachments</option>
                    <option value="individual">Individual</option>
                </select>
            </p>

            <p>
                <label>
                    <input id="dry" type="checkbox">
                    Dry run
                </label>
            </p>

            <div style="display:flex;gap:5px;flex-wrap:wrap">
                <button id="arm">Arm Folder</button>
                <button id="start">Start / Resume</button>
                <button id="pause">Pause</button>
            </div>

            <p id="status" style="font-weight:bold"></p>

            <div style="display:flex;gap:5px">
                <button id="sent">Record Sent</button>
                <button id="release">Release Unsent</button>
            </div>

            <pre id="pending"
                style="white-space:pre-wrap;max-height:100px;overflow:auto">
            </pre>

            <pre id="log"
                style="white-space:pre-wrap;max-height:180px;
                overflow:auto;background:#f1f3f5;padding:8px">
Ready.
            </pre>

        </div>
    `;

    document.body.appendChild(panel);

    const $ = id => panel.querySelector('#' + id);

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

    migrateLegacyState();
    $('folder').value = state.folder;
    $('filter').value = state.filter;
    $('email').value = state.email;
    $('batch').value = state.batchSize;
    $('delay').value = state.delay;
    $('mode').value = state.mode;
    $('dry').checked = state.dryRun;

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

    update();

})();
