// @namespace    https://github.com/amallar428/Userscripts
// @author       amallar428
// @updateURL    https://raw.githubusercontent.com/amallar428/Userscripts/main/Email/email-forwarder.user.js
// @downloadURL  https://raw.githubusercontent.com/amallar428/Userscripts/main/Email/email-forwarder.user.js


 // ==UserScript==
 // @name         Dormspam Unread Forwarder
 // @namespace    local.dormspam
 // @version      1.0.1
 // @description  Forward unread emails in batches
 // @match        https://outlook.office.com/*
 // @match        https://outlook.office365.com/*
 // @match        https://outlook.live.com/*
 // @match        https://outlook.cloud.microsoft/*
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

    let state = {
        email: '',
        batchSize: 10,
        delay: 5,
        dryRun: true,
        mode: 'auto',
        scope: null,
        forwarded: {},
        pending: null,
        ...GM_getValue(KEY, {})
    };

    let running = false;
    let paused = false;

    function save() {
        GM_setValue(KEY, state);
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

    function scope() {
        return location.origin +
            location.pathname.replace(/\/$/, '') +
            '|' + state.email.toLowerCase();
    }

    function verifyFolder() {
        const folder = query(
            '[aria-current="page"],' +
            '[aria-current="true"],' +
            '[role="treeitem"][aria-selected="true"],' +
            'h1,h2,[role="heading"]'
        ).some(el =>
            /^Dormspam(?:\s*\(\d+\))?$/i.test(label(el))
        );

        const unread = query(
            'button,[role="button"],[role="combobox"]'
        ).some(el =>
            /^(Unread|Filter:\s*Unread|Filter by:\s*Unread|Filter,\s*Unread)$/i
                .test(label(el))
        );

        if (!folder || !unread) {
            throw new Error(
                'Open Dormspam and apply the Unread filter first.'
            );
        }

        if (state.scope !== scope()) {
            throw new Error(
                'Folder or destination changed. Click Arm Folder.'
            );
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
            scope: state.scope,
            email: state.email,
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
        const email = norm($('email').value).toLowerCase();

        if (!/^[a-z0-9][a-z0-9._+-]*@gmail\.com$/i.test(email)) {
            throw new Error('Enter a valid Gmail address.');
        }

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
            verifyFolder();

            if (buttons(/^Send(?:\s*\(Ctrl\+Enter\))?$/i).length) {
                throw new Error('Close existing email drafts first.');
            }

            const done = state.forwarded[state.scope] || {};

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
                'Prepare forwarding for ' +
                candidates.length + ' Dormspam message(s) to ' +
                state.email + '?'
            )) return;

            rememberBatch(candidates);
            selectRows(candidates);

            await sleep(500);
            if (paused) return;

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

        // Best-effort unread preservation.
        // Only modify status if the source selection is still exact.
        try {
            verifyFolder();

            const rows = getRows().filter(selected);
            const actual = rows.map(r => r.key).sort().join('|');
            const expected = p.keys.slice().sort().join('|');

            const markUnread = buttons(/^Mark as unread$/i);

            if (
                actual === expected &&
                markUnread.length === 1 &&
                !buttons(/^Send$/i).length
            ) {
                markUnread[0].click();
                log('Requested restoration of unread status.');
            }
        } catch (_) {
            // Leave uncertain source messages untouched.
        }

        if (!state.forwarded[p.scope]) {
            state.forwarded[p.scope] = {};
        }

        for (const key of p.keys) {
            state.forwarded[p.scope][key] = Date.now();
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
        try {
            if (state.pending) {
                throw new Error('Resolve pending batch first.');
            }

            readSettings();

            const previous = state.scope;
            state.scope = scope();

            try {
                verifyFolder();
            } catch (e) {
                state.scope = previous;
                save();
                throw e;
            }

            save();
            update();
            log('Dormspam folder and Gmail address armed.');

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
        width: 340px;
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

    panel.innerHTML = `
        <div style="display:flex;justify-content:space-between">
            <strong style="font-size:17px">
                Dormspam Forwarder
            </strong>
            <button id="collapse">Hide</button>
        </div>

        <div id="body">

            <p>Open Dormspam and apply the Unread filter.</p>

            <label>Destination Gmail</label>
            <input id="email" type="email"
                placeholder="you@gmail.com"
                style="width:100%;box-sizing:border-box">

            <p>
                <label>Batch size</label>
                <input id="batch" type="number"
                    min="1" max="50" style="width:55px">

                <label>Delay (s)</label>
                <input id="delay" type="number"
                    min="3" style="width:55px">
            </p>

            <label>Forwarding mode</label>

            <select id="mode" style="width:100%">
                <option value="auto">Auto / individual fallback</option>
                <option value="attachments">Attachments</option>
                <option value="individual">Individual</option>
            </select>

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
        const count = Object.keys(
            state.forwarded[state.scope] || {}
        ).length;

        $('status').textContent =
            (running ? 'Working' :
                state.pending ? 'Pending confirmation' :
                    paused ? 'Paused' : 'Idle') +
            ' | Forwarded: ' + count;

        $('pending').textContent = state.pending
            ? state.pending.summaries.join('\n')
            : '';

        $('start').disabled = running || !!state.pending;
        $('arm').disabled = running || !!state.pending;
        $('sent').disabled = running || !state.pending;
        $('release').disabled = running || !state.pending;

        for (const id of ['email', 'batch', 'delay', 'mode', 'dry']) {
            $(id).disabled = running || !!state.pending;
        }
    }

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
