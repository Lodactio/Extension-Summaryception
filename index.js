/**
 * Summaryception v6.7.0 — Layered Recursive Summarization for SillyTavern
 *
 * NON-DESTRUCTIVE: Uses SillyTavern's native /hide and /unhide commands
 * to exclude summarized messages from LLM context while keeping them
 * fully visible and readable in the chat UI.
 *
 * Tunable values are in TUNING; per-chat memory lives in chat metadata
 * (see getChatStore and the Snippet Lineage section).
 *
 * AGPL-3.0
 */

// ─── Imports ─────────────────────────────────────────────────────────
import {
    sendSummarizerRequest,
    fetchOllamaModels,
    testOpenAIConnection,
    populateProfileDropdown,
    getConnectionDisplayName,
    SOURCE,
} from './connectionutil.js';

const MODULE_NAME = 'summaryception';

// SillyTavern's Regex extension engine. Not exposed through getContext(), so
// it is imported as a module (same instance ST uses). Missing → passages are sent raw.
let regexEngine = null;
(async () => {
    for (const path of [new URL('../../regex/engine.js', import.meta.url).href, '/scripts/extensions/regex/engine.js']) {
        try {
            const mod = await import(path);
            if (typeof mod.getRegexedString === 'function') { regexEngine = mod; return; }
        } catch { /* try next */ }
    }
    console.warn('[Summaryception] Regex engine not found; regex scripts will not be applied to summarizer input.');
})();
const LOG_PREFIX = '[Summaryception]';
const TOAST_TITLE = 'Summaryception';
const EXPORT_FORMAT = 2;              // sc_export.format in memory files; bump if the layout changes
const EMPTY_CONTEXT = '(none yet)';   // {{context_str}} before anything has been summarized
const LABEL_PLAYER = 'Player';        // speaker labels when Label Speakers by Name is off
const LABEL_ASSISTANT = 'Assistant';
const BATCH_EMPTY_SKIP = 'EMPTY_SKIP';  // summarizeOneBatchFromTurns: nothing to summarize, not a failure
const ABORTED_BY_USER = 'Aborted by user';
const ST_CHAT_COMPLETION_API = 'openai';  // SillyTavern's main_api value for Chat Completion
// Typed into a chat message, this places the memory block there instead of the
// chosen position. Deliberately not registered as a SillyTavern macro: unknown
// macros are left as typed, so the message keeps it and each prompt gets the
// current memory (a registered macro would be baked in when the message is sent).
const MEMORY_MACRO = '{{summaryception}}';
const MEMORY_MACRO_RE = /\{\{\s*summaryception\s*\}\}/i;
const MEMORY_MACRO_RE_ALL = /\{\{\s*summaryception\s*\}\}/gi;

/** Summarize When modes (#25). */
const TRIGGER = Object.freeze({
    TURNS: 'turns',                         // every N turns past Verbatim Turns
    CONTEXT_FULL: 'contextFull',            // Cache Maximizer, keep Verbatim Turns
    CONTEXT_FULL_TOKENS: 'contextFullTokens', // Cache Maximizer, keep Verbatim Tokens
    TOKENS: 'tokens',                       // Verbatim Tokens + Allowed Growth
});
// const TRACE_MODE = true;  // ultra-verbose logging

// ═══════════════════════════════════════════════════════════════════════
//  TUNING — Centralised operational constants.
//  Change these instead of hunting through function bodies.
// ═══════════════════════════════════════════════════════════════════════

const TUNING = Object.freeze({

    // ── Retry / Resilience ─────────────────────────────────────────
    maxRetries:               5,        // LLM call retry attempts before giving up
    retryBaseDelay:           2_000,    // ms — initial back-off delay
    retryMaxDelay:            60_000,   // ms — ceiling for exponential back-off
    retryBackoffMultiplier:   2,        // exponential growth factor
    retryableStatuses:        [429, 500, 502, 503, 504],
    consecutiveFailureLimit:  3,        // catchup aborts after this many failures in a row

    // ── Backlog / Catchup ──────────────────────────────────────────
    backlogMultiplier:        2,        // overflow > turnsPerSummary × this triggers catchup dialog
    messagesPerTurn:          2,        // a turn is roughly a user message plus a reply

    // ── Token-Aware Pacing (#25) ───────────────────────────────────
    charsPerTokenEstimate:    3.5,      // fallback when SillyTavern's tokenizer isn't available
    tokenCacheMaxEntries:     5000,     // per-text token counts kept before the cache is cleared
    tokensPerPromptMessage:   3,        // chat-completion overhead per message, only if SillyTavern's own per-message count fails
    promptCountConcurrency:   16,       // chat-completion messages counted at once through SillyTavern's tokenizer endpoint
    growthHistoryLength:      5,        // recent turns whose unexplained prompt growth (World Info etc.) sets the extra margin
    recentUserMessages:       3,        // largest of these estimates the next user message
    minUserMessageTokens:     50,       // floor for that estimate
    contextSlackRatio:        0.01,     // headroom kept below the budget for counting differences

    // ── Lineage ────────────────────────────────────────────────────
    branchRepairMaxPasses:    1000,     // safety stop for un-merging past a branch point
    reloadMatchMinRatio:      0.5,      // a reloaded chat must match this share of old messages to be remapped
    sourceTreeMaxDepth:       12,       // Snippet Browser source tree nesting limit

    // ── Event Debouncing ───────────────────────────────────────────
    deletionSettleDelay:      2000,     // ms — wait after the last deletion before re-summarizing
    generationIdlePoll:       1000,     // ms — re-check interval while SillyTavern is generating
    generationIdleSettle:     1500,     // ms — SillyTavern must stay idle this long before summarizing
    messageReceivedDelay:     500,      // ms — delay after new message before summarisation check
    chatChangedDelay:         100,      // ms — delay after chat switch before UI refresh
    catchupInterBatchDelay:   200,      // ms — breathing room between catchup batches

    // ── Progress Reporting ─────────────────────────────────────────
    ghostProgressInterval:    10,       // update toast every N messages during ghost/unghost
    repairProgressInterval:   5,        // update toast every N messages during repair scan

    // ── Injection Placement ────────────────────────────────────────
    // Position, depth, role and WI scan are user settings (see defaultSettings).
    injectionDepthMax:        100,      // upper bound for the depth input
    injectionTopDepth:        10_000,   // "Top of chat history": deeper than any chat, so ST places the
                                        // block before the oldest message sent. ST scans every depth up to
                                        // its MAX_INJECTION_DEPTH (10,000) on each generation, so this costs nothing extra.

    // ── Toast Durations (ms) ───────────────────────────────────────
    // Named by intent so you can tune notification verbosity in one place.
    toastShort:               1_500,
    toastDefault:             2_000,
    toastMedium:              3_000,
    toastLong:                4_000,
    toastLonger:              5_000,
    toastExtended:            6_000,
    toastError:               8_000,

    // ── Connection UI ──────────────────────────────────────────────
    connectionStatusTimeout:  8_000,    // ms — auto-hide the status indicator
    stopButtonCooldown:       2_000,    // ms — brief disable after clicking Stop
});

// Legacy alias — keeps RETRY_CONFIG references readable without a noisy diff.
const RETRY_CONFIG = Object.freeze({
    maxRetries:         TUNING.maxRetries,
    baseDelay:          TUNING.retryBaseDelay,
    maxDelay:           TUNING.retryMaxDelay,
    backoffMultiplier:  TUNING.retryBackoffMultiplier,
    retryableStatuses:  TUNING.retryableStatuses,
});

// ─── Default Settings ────────────────────────────────────────────────

/** The default summarizer user prompt: the Narrative Fact Extractor preset. */
const NARRATIVE_FACT_EXTRACTOR_PROMPT = `<player_name>
{{player_name}}
</player_name>

<prior_context>
{{context_str}}
</prior_context>

<passage_in_question>
{{story_txt}}
</passage_in_question>

Summarize only the necessary elements from the passage_in_question to coherently continue the prior_context. If the passage_in_question has 2nd person point of view, 'you' pronoun in prose refers to the player. Use the player name in the summary output instead of 'you'.

Focus on: character interactions, dialogue tone, and relationship dynamics; emotional beats and character motivations; atmosphere, mood, and sensory details that establish tone; narrative themes and subtext; names, location changes, and time; plot developments and unresolved tensions; details that distinguish this moment from any other.

Exclude anything insubstantial, fluff, atmospheric details, or events already covered in Prior Context.

Write in short phrases, no more than 20; output must be a single line:`;

const defaultSettings = Object.freeze({
    enabled: true,
    verbatimTurns: 10,
    triggerMode: TRIGGER.CONTEXT_FULL,   // see TRIGGER (#25); installs from before 6.6 keep TRIGGER.TURNS
    verbatimTokens: 8000,    // token modes: verbatim history to keep after summarizing
    tokenAllowance: 4000,    // 'tokens' mode: growth allowed past verbatimTokens before summarizing
    turnsPerSummary: 3,
    snippetsPerLayer: 20,
    snippetsPerPromotion: 3,
    maxLayers: 5,
    injectionTemplate: '\n\n<auto_injected_historical_context>\n[system guidance: this is a historical summary of messages that occurred prior to the oldest assistant message currently in context for this chat]\n{{summary}}\n</auto_injected_historical_context>\n\n',

    summarizerSystemPrompt:
        'Role: precise narrative-state tracker. Output only the summary line — no preamble, no commentary, no markdown.',

    summarizerUserPrompt: NARRATIVE_FACT_EXTRACTOR_PROMPT,

    promptPreset: 'factextractor',  // a PROMPT_PRESETS key ('factextractor' | 'narrative' | 'gamestate') or 'custom'
    savedCustomPrompts: {},        // { name: promptText } — named custom prompt slots
    lastCustomPrompt: '',          // Auto-saved when switching away from custom
    pauseSummarization: false,  // true = stop processing, keep injecting
    summarizeDelaySeconds: 0,   // extra wait after a reply before summarizing (#37); 0 = right away
    quietNotifications: false,  // true = hide routine progress toasts from automatic summarization; errors still show
    disableGhosting: false,  // true = mark as summarized but don't hide messages
    useSpeakerNames: true,   // true = label passage lines with character/persona names; false = "Player"/"Assistant"
    applyRegexToPassage: true, // run Regex extension scripts marked "Alter Outgoing Prompt" on summarizer input

    // ─── Injection Placement ─────────────────────────────────────
    // Default (in-chat, depth 12, user role) keeps the block close enough to the latest
    // turns that small models use it, without crowding out those turns. The trade-off is
    // prompt caching: the block moves with every new turn, so it and the ~12 messages
    // after it are processed again on most turns. 'chat_top' and the main-prompt
    // positions only change when the summary updates.
    injectionPosition: 'chat_top',  // 'in_chat' | 'chat_top' | 'after_main' | 'before_main'; installs from before 6.6 keep 'in_chat'
    injectionDepth: 12,             // in-chat only: messages back from the newest one
    injectionRole: 'user',          // in-chat and chat_top: 'system' | 'user' | 'assistant'
    injectionScan: false,           // let World Info scan the summary text for keywords
    memoryAfterPinned: false,       // chat_top only: memory goes after pinned messages, right before the unsummarized turns
    skipPinnedInSummaries: false,   // leave pinned messages out of summaries; the summarizer sees them as context instead

    stripPatterns: [
        '<|channel>thought',
        '<channel|>',
        '<output>',
        '</output>',
        '<thinking>',
        '</thinking>',
    ],

    debugMode: false,
    traceMode: false,

    // ─── Connection Settings ─────────────────────────────────────
    connectionSource: SOURCE.DEFAULT,     // see SOURCE in connectionutil.js
    requestTimeoutSeconds: 120,           // 0 = no limit; OpenAI Compatible: seconds without any streamed data (#50)
    summarizerResponseLength: 0,          // 0 = use preset default; set lower if you get "max_tokens > 4096 must have stream=true" errors
    connectionProfileId: '',              // ID of selected ST Connection Profile
    ollamaUrl: 'http://localhost:11434',
    ollamaModel: '',
    ollamaModelsCache: [],                // Cached model list from Ollama
    openaiUrl: '',
    openaiKey: '',
    openaiModel: '',
    openaiMaxTokens: 0,                   // 0 = no limit (provider default)
});

// ─── Prompt Presets ──────────────────────────────────────────────────

const PROMPT_PRESETS = {
    factextractor: NARRATIVE_FACT_EXTRACTOR_PROMPT,

    narrative: `<player_name>
{{player_name}}
</player_name>

<prior_context>
{{context_str}}
</prior_context>

<passage_in_question>
{{story_txt}}
</passage_in_question>

Summarize only the necessary elements from the passage_in_question to coherently continue the prior_context. If the passage_in_question has 2nd person point of view, 'you' pronoun in prose refers to the player. Use the player name in the final response instead of 'you'.

IF prior_context has no content: include establishing details in the generated summary, extend the maximum number of short phrases up to 40.

Priority Elements: Time + location changes + narrative themes and subtext + sensory details that establish tone + atmosphere + mood + plot developments + proper names + character motivations + character interactions + dialogue tone + relationship dynamics + emotional beats + unresolved tensions.

Exclude anything insubstantial, fluff, or events already covered in prior_context.

Write in short *phrases* — up to 20; final response must be a single line:`,

    gamestate: `<player_name>
{{player_name}}
</player_name>

<prior_context>
{{context_str}}
</prior_context>

<passage_in_question>
{{story_txt}}
</passage_in_question>

Summarize only the necessary elements from the passage_in_question to coherently continue the prior_context.

Focus on: story progression, plot points, plans, tasks, quests; location changes and current location (reference by name); location interactables encountered, used, or discovered; significant changes to player, NPCs, locations, world, or setting.

Exclude anything insubstantial, fluff, atmospheric details, or events already covered in Prior Context.
Skip any passages that are empty, unclear, or lack significant content.
Write in short phrases, no more than 20; output must be a single line:`,

    custom: null, // Uses whatever is in the textarea
};

/**
 * The preset the dropdown should show for a user prompt: the saved one while
 * the text still matches it, else a preset with the same text, else 'custom'.
 * Settings from before the presets existed, or saved while the default prompt
 * was mislabelled as Narrative State, end up on the right entry this way.
 */
function presetForPrompt(text, saved) {
    const t = (text || '').trim();
    if (saved === 'custom') return 'custom';
    if (PROMPT_PRESETS[saved] && PROMPT_PRESETS[saved].trim() === t) return saved;
    const match = Object.keys(PROMPT_PRESETS).find(k => PROMPT_PRESETS[k] && PROMPT_PRESETS[k].trim() === t);
    return match || 'custom';
}

// ─── Helpers ─────────────────────────────────────────────────────────

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function parseRetryAfter(error) {
    try {
        const retryAfter = error?.response?.headers?.['retry-after']
            || error?.retryAfter
            || error?.data?.retry_after;
        if (!retryAfter) return null;
        const seconds = Number(retryAfter);
        if (!isNaN(seconds)) return seconds * 1000;
        const date = new Date(retryAfter);
        if (!isNaN(date.getTime())) {
            return Math.max(0, date.getTime() - Date.now());
        }
    } catch (e) { /* ignore */ }
    return null;
}

function isRetryableError(error) {
    if (error?.name === 'AbortError') return false;
    if (error instanceof SummarizerTimeout) return !!error.retryable;

    // ConnectionError from connectionutil.js carries an explicit retryable flag.
    if (error?.name === 'ConnectionError' && typeof error.retryable === 'boolean') {
        return error.retryable;
    }

    if (error?.name === 'TypeError' && error?.message?.includes('fetch')) return true;
    const status = error?.status || error?.response?.status || error?.statusCode;
    if (status && RETRY_CONFIG.retryableStatuses.includes(status)) return true;
    const msg = (error?.message || error?.toString() || '').toLowerCase();
    if (msg.includes('rate limit')) return true;
    if (msg.includes('too many requests')) return true;
    if (msg.includes('server error')) return true;
    if (msg.includes('timeout')) return true;
    if (msg.includes('econnreset')) return true;
    if (msg.includes('econnrefused')) return true;
    if (msg.includes('network')) return true;
    if (msg.includes('overloaded')) return true;
    if (msg.includes('capacity')) return true;
    return false;
}

/**
 * Toast for routine progress from automatic summarization. Suppressed when
 * Quiet Notifications is on; errors and responses to user actions use toastr directly.
 */
function routineToast(level, ...args) {
    if (getSettings().quietNotifications) return null;
    return toastr[level](...args);
}

function log(...args) {
    if (getSettings().debugMode) console.log(LOG_PREFIX, ...args);
}

function trace(...args) {
    const s = getSettings();
    if (s.debugMode && s.traceMode) {
        const normalized = args.map((arg, idx) => (idx === 0 && typeof arg === 'string')
            ? arg.toUpperCase()
            : arg);
        console.log(LOG_PREFIX, '[TRACE]', ...normalized);
    }
}

function debugVisibleTurns(chat, store) {
    trace('=== DEBUG VISIBLE TURNS ===');
    trace('  store.summarizedUpTo:', store.summarizedUpTo);
    trace('  Total chat messages:', chat.length);

    let visibleCount = 0;
    let ghostedCount = 0;
    let hiddenCount = 0;
    let visibleIndices = [];

    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m.is_user && !m.is_system && !m.extra?.sc_ghosted && m.mes?.trim()?.length > 0) {
            visibleCount++;
            visibleIndices.push(i);
        }
        if (m.extra?.sc_ghosted) ghostedCount++;
        if (m.is_hidden || m.is_system) hiddenCount++;
    }

    trace('  Visible non-ghosted turns:', visibleCount);
    trace('  Ghosted turns:', ghostedCount);
    trace('  Hidden/System turns:', hiddenCount);
    trace('  First 10 visible indices:', visibleIndices.slice(0, 10));
    trace('  Last 10 visible indices:', visibleIndices.slice(-10));

    // Check for messages that should have been ghosted but aren't
    const unghosteredSummarized = visibleIndices.filter(idx => idx <= store.summarizedUpTo);
    if (unghosteredSummarized.length > 0) {
        trace('  ⚠️ WARNING: Found ' + unghosteredSummarized.length + ' visible messages that are BEFORE summarizedUpTo!');
        trace('  First 5 unghostered summarized indices:', unghosteredSummarized.slice(0, 5));
    }
    trace('=== END DEBUG ===');
}

function getSettings() {
    const { extensionSettings } = SillyTavern.getContext();
    if (!extensionSettings[MODULE_NAME]) {
        extensionSettings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    // Existing installs keep the generic Player/Assistant labels they had before
    // this setting existed; only fresh installs get speaker names by default.
    if (!Object.hasOwn(extensionSettings[MODULE_NAME], 'useSpeakerNames')) {
        extensionSettings[MODULE_NAME].useSpeakerNames = false;
    }
    // Likewise for the 6.6 defaults (Cache Maximizer, Top of chat history):
    // an install from before these settings existed keeps how it behaved.
    if (!Object.hasOwn(extensionSettings[MODULE_NAME], 'triggerMode')) {
        extensionSettings[MODULE_NAME].triggerMode = TRIGGER.TURNS;
    }
    if (!Object.hasOwn(extensionSettings[MODULE_NAME], 'injectionPosition')) {
        extensionSettings[MODULE_NAME].injectionPosition = 'in_chat';
    }
    for (const key of Object.keys(defaultSettings)) {
        if (!Object.hasOwn(extensionSettings[MODULE_NAME], key)) {
            extensionSettings[MODULE_NAME][key] = defaultSettings[key];
        }
    }
    return extensionSettings[MODULE_NAME];
}

function saveSettings() {
    SillyTavern.getContext().saveSettingsDebounced();
}

function getChatStore() {
    const { chatMetadata } = SillyTavern.getContext();
    if (!chatMetadata[MODULE_NAME]) {
        chatMetadata[MODULE_NAME] = {
            layers: [],
            summarizedUpTo: -1,
            ghostedIndices: [],
        };
    }
    const store = chatMetadata[MODULE_NAME];

    // Existing migrations
    if (!Array.isArray(store.layers)) store.layers = [];
    if (!Array.isArray(store.ghostedIndices)) store.ghostedIndices = [];
    if (!store.archive || typeof store.archive !== 'object') store.archive = {};
    if (store.lineage !== LINEAGE_VERSION) migrateLineage(store);

    // Migrate summarizedUpTo if missing/invalid (e.g. store written by
    // another version of the extension). Comparing against undefined
    // yields NaN → always false → every turn looks "already summarized"
    // while nothing is.
    if (!Number.isInteger(store.summarizedUpTo)) {
        const layer0 = Array.isArray(store.layers[0]) ? store.layers[0] : [];
        const ends = layer0.map(sn => sn?.turnRange?.[1]).filter(Number.isInteger);
        store.summarizedUpTo = ends.length ? Math.max(...ends) : -1;
        log(`Store migration: summarizedUpTo was missing/invalid → derived ${store.summarizedUpTo}`);
    }

    return store;
}

async function saveChatStore() {
    await SillyTavern.getContext().saveMetadata();
}

function getPlayerName() {
    const ctx = SillyTavern.getContext();
    return ctx.name1 || 'User';
}

// ─── Message Hiding (Ghosting via native /hide /unhide) ──────────────
async function repairGhostingForRange(startIdx, endIdx) {
    trace('>>> ENTERING repairGhostingForRange');
    trace(' startIdx:', startIdx, 'endIdx:', endIdx);

    const { chat } = SillyTavern.getContext();
    const store = getChatStore();
    const s = getSettings();
    let repaired = 0;
    const newlyMarked = [];

    // ── Phase 1: Mark metadata ──
    for (let i = startIdx; i <= endIdx; i++) {
        const m = chat[i];
        if (!m) continue;
        if (m.extra?.sc_ghosted) continue;
        if (m.is_hidden && !m.extra?.sc_ghosted) continue;  // user-hidden
        if (m.is_system || !m.mes?.trim()) continue;
        if (m.is_user) continue;
        if (isPinned(m)) continue;

        m.extra = m.extra || {};
        m.extra.sc_ghosted = true;

        if (!store.ghostedIndices.includes(i)) {
            store.ghostedIndices.push(i);
        }
        newlyMarked.push(i);
        repaired++;
    }

    // ── Phase 2: /hide only what we marked, in contiguous runs ──
    if (!s.disableGhosting && repaired > 0) {
        try {
            await hideIndices(newlyMarked);
        } catch (e) {
            console.error(LOG_PREFIX, `Failed to ghost range ${startIdx}-${endIdx}:`, e);
        }
    }

    await saveChatStore();
    trace(' Repaired:', repaired);
    trace('<<< EXITING repairGhostingForRange');
    return repaired;
}

async function ghostMessage(messageIndex) {
    const { chat } = SillyTavern.getContext();
    const msg = chat[messageIndex];
    if (!msg) return;
    if (!msg.extra) msg.extra = {};
    if (msg.extra.sc_ghosted) return;
    if (isPinned(msg)) return;

    msg.extra.sc_ghosted = true;

    // Track that WE ghosted this message
    const store = getChatStore();
    if (!store.ghostedIndices.includes(messageIndex)) {
        store.ghostedIndices.push(messageIndex);
    }

    // Only visually hide if ghosting is enabled
    const s = getSettings();
    if (!s.disableGhosting) {
        try {
            await SillyTavern.getContext().executeSlashCommandsWithOptions(`/hide ${messageIndex}`, { showOutput: false });
        } catch (e) {
            log(`Failed to hide message ${messageIndex}:`, e);
        }
    }

    log(`Ghosted message at index ${messageIndex}${s.disableGhosting ? ' (hiding disabled)' : ''}`);
}

/**
 * Split sorted indices into contiguous [start, end] runs.
 * @param {number[]} indices - Ascending message indices
 * @returns {Array<[number, number]>}
 */
function toContiguousRuns(indices) {
    const runs = [];
    for (const idx of indices) {
        const last = runs[runs.length - 1];
        if (last && idx === last[1] + 1) {
            last[1] = idx;
        } else {
            runs.push([idx, idx]);
        }
    }
    return runs;
}

/**
 * Undo Summaryception's ghosting for this chat.
 *
 * Only messages carrying our own `sc_ghosted` marker are touched. Anything else
 * that is hidden (`is_system`) stays hidden: messages the user hid by hand,
 * /comment notes, tool-invocation records. SillyTavern's /unhide clears
 * `is_system` on every message in its range, so we unhide contiguous runs of our
 * own messages instead of one min–max range.
 *
 * The marker lives on the message itself, so it stays correct when messages are
 * deleted and indices shift; `store.ghostedIndices` is not used here.
 */
async function unghostAllMessages() {
    const { chat } = SillyTavern.getContext();
    const store = getChatStore();

    const ours = [];
    for (let i = 0; i < chat.length; i++) {
        if (chat[i]?.extra?.sc_ghosted) ours.push(i);
    }

    store.ghostedIndices = [];
    if (ours.length === 0) return;

    // Only messages that are actually hidden need /unhide (with Disable Message
    // Hiding on, ours may never have been hidden).
    const toUnhide = ours.filter(i => chat[i].is_system);

    // ── Clear metadata first ──
    for (const i of ours) {
        delete chat[i].extra.sc_ghosted;
    }

    if (toUnhide.length === 0) {
        log(`Unghosted ${ours.length} messages (none were hidden)`);
        return;
    }

    const runs = toContiguousRuns(toUnhide);
    const progressToast = toastr.info(
        `Unhiding ${toUnhide.length} messages...`,
        'Summaryception — Clearing',
        { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false }
    );

    try {
        for (const [start, end] of runs) {
            try {
                await SillyTavern.getContext().executeSlashCommandsWithOptions(
                    start === end ? `/unhide ${start}` : `/unhide ${start}-${end}`,
                    { showOutput: false }
                );
            } catch (e) {
                log(`Failed to unhide range ${start}-${end}:`, e);
            }
        }
    } finally {
        toastr.clear(progressToast);
    }

    log(`Unghosted ${ours.length} messages; unhid ${toUnhide.length} in ${runs.length} range command(s)`);
}

// ─── REPLACE ghostMessagesUpTo() ─────────────────────────────────────

/** /hide the given message indices, one command per contiguous run. */
async function hideIndices(indices) {
    const sorted = [...new Set(indices)].sort((a, b) => a - b);
    for (const [start, end] of toContiguousRuns(sorted)) {
        await SillyTavern.getContext().executeSlashCommandsWithOptions(
            start === end ? `/hide ${start}` : `/hide ${start}-${end}`,
            { showOutput: false }
        );
    }
}

async function ghostMessagesUpTo(endIndex, startIndex = 0) {
    const { chat } = SillyTavern.getContext();
    const store = getChatStore();
    const s = getSettings();

    // ── Phase 1: Mark metadata (fast, no DOM/command overhead) ──
    let newlyGhosted = 0;
    const newlyMarked = [];
    const rangeStart = startIndex;  // Only process from startIndex
    const rangeEnd = endIndex;

    for (let i = rangeStart; i <= rangeEnd; i++) {
        const msg = chat[i];
        if (!msg) continue;
        if (msg.is_system && !msg.extra?.sc_ghosted) continue;
        if (!msg.extra) msg.extra = {};
        if (msg.extra.sc_ghosted) continue;

        // Skip messages already hidden by the user (not by us)
        if (msg.is_hidden) {
            log(`Skipping message ${i} — already hidden by user`);
            continue;
        }

        // Pinned messages are summarized with their neighbours but stay visible.
        if (isPinned(msg)) continue;

        msg.extra.sc_ghosted = true;

        if (!store.ghostedIndices.includes(i)) {
            store.ghostedIndices.push(i);
        }

        newlyMarked.push(i);
        newlyGhosted++;
    }

    // ── Phase 2: /hide in contiguous runs (the expensive part) ──
    // Runs, not the whole range, so pinned messages in between stay visible.
    if (!s.disableGhosting && newlyGhosted > 0) {
        try {
            await hideIndices(newlyMarked);
        } catch (e) {
            console.error(LOG_PREFIX, `Failed to hide range ${rangeStart}-${rangeEnd}:`, e);
        }
    }

    log(`Ghosted messages ${rangeStart}–${rangeEnd} (${newlyGhosted} newly marked)${s.disableGhosting ? ' (hiding disabled — metadata only)' : ''}`);
}

// ─── Branch Detection & Repair ───────────────────────────────────────

/**
 * Detect if the current chat was branched before the summarized point.
 * When ST creates a branch at message N, it copies messages 0..N into a new chat file.
 * But chatMetadata (including our store) is copied as-is, so summarizedUpTo might
 * point beyond the end of the new chat, and snippets may reference turns that
 * no longer exist in this branch.
 *
 * This function detects that condition and trims our store to match reality.
 */
/** Highest turn index covered by a Layer 0 snippet, or -1 if none has a turn range. */
function lastLayer0TurnEnd(store) {
    const ends = (store.layers[0] || []).map(sn => sn?.turnRange?.[1]).filter(Number.isInteger);
    return ends.length ? Math.max(...ends) : -1;
}

async function repairIfBranched() {
    const { chat } = SillyTavern.getContext();
    const store = getChatStore();

    if (!chat || chat.length === 0) return;
    if (store.summarizedUpTo < 0) return;

    const chatLength = chat.length;

    // If summarizedUpTo is beyond (or at) the end of the chat, we branched
    if (store.summarizedUpTo >= chatLength) {
        const oldSummarizedUpTo = store.summarizedUpTo;
        log(`Branch detected! summarizedUpTo (${oldSummarizedUpTo}) >= chat length (${chatLength}). Repairing...`);

        // 1. Merged snippets that reach past the branch point are taken apart
        //    into what they were made from, until every piece fits or is a leaf.
        let unmerged = 0;
        for (let guard = 0; guard < TUNING.branchRepairMaxPasses; guard++) {
            let found = false;
            for (let l = store.layers.length - 1; l >= 1 && !found; l--) {
                const idx = (store.layers[l] || []).findIndex(sn => isMerged(sn) && spanOf(sn) && spanOf(sn)[1] >= chatLength);
                if (idx >= 0) { unmergeSnippet(store, l, idx); unmerged++; found = true; }
            }
            if (!found) break;
        }

        // 2. Leaves (any layer) past the branch point are dropped; ones that
        //    straddle it are cut back and re-summarized.
        let removed = 0, clipped = 0;
        for (let l = 0; l < store.layers.length; l++) {
            store.layers[l] = (store.layers[l] || []).filter(sn => {
                if (!isLeaf(sn)) return true;   // pre-6.3 merged snippets: coverage unknown, kept
                if (sn.turnRange[0] >= chatLength) { removed++; return false; }
                if (sn.turnRange[1] >= chatLength) {
                    sn.turnRange = [sn.turnRange[0], chatLength - 1];
                    sn.span = [...sn.turnRange];
                    sn.stale = true;
                    clipped++;
                }
                return true;
            });
        }
        recomputeLineage(store);
        pruneArchive(store);
        log(`Branch repair: ${unmerged} merged snippets taken apart, ${removed} removed, ${clipped} cut back`);

        // Recalculate summarizedUpTo from what's still covered
        const ends = store.layers.flatMap(l => (l || []).map(sn => spanOf(sn)?.[1])).filter(Number.isInteger);
        store.summarizedUpTo = ends.length ? Math.max(...ends) : Math.min(oldSummarizedUpTo, chatLength - 1);
        if (clipped) setTimeout(() => resummarizeStaleSnippets().then(() => { updateInjection(); updateUI(); }), 0);

        // Trim ghostedIndices to only include valid indices
        if (store.ghostedIndices) {
            store.ghostedIndices = store.ghostedIndices.filter(idx => idx < chatLength);
        }

        await saveChatStore();

        log(`Branch repair complete. summarizedUpTo: ${oldSummarizedUpTo} → ${store.summarizedUpTo}`);

        toastr.info(
            `Branch detected — trimmed ${oldSummarizedUpTo - store.summarizedUpTo} turns of stale summary data that referenced messages beyond the branch point.`,
            'Summaryception — Branch Repair',
            { timeOut: TUNING.toastExtended }
        );
    }
}

// ─── Snippet Lineage (#43) ───────────────────────────────────────────
// Every snippet has an id and `span` (first and last chat message it covers).
// Leaves were summarized from messages and keep `turnRange`; merged snippets
// keep `sources` (ids of the snippets they were made from). Merged-away
// snippets move to store.archive instead of being thrown away, so any snippet
// can be regenerated from its original input, and deleting one can put its
// sources back. Snippets merged before 6.3 have no sources: `legacy: true`.

const LINEAGE_VERSION = 1;

function newSnippetId() {
    return `sn_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

const isLeaf = (sn) => Array.isArray(sn?.turnRange);
const isMerged = (sn) => Array.isArray(sn?.sources);
const spanOf = (sn) => (Array.isArray(sn?.span) ? sn.span : isLeaf(sn) ? sn.turnRange : null);

function migrateLineage(store) {
    for (const layer of store.layers) {
        for (const sn of layer || []) {
            if (!sn) continue;
            if (!sn.id) sn.id = newSnippetId();
            if (isLeaf(sn)) sn.span = [...sn.turnRange];
            else if (!isMerged(sn) && !sn.imported && (sn.mergedCount || sn.fromLayer !== undefined)) sn.legacy = true;
        }
    }
    store.lineage = LINEAGE_VERSION;
}

/** Every snippet, active or archived, with where it lives. */
function* allSnippets(store) {
    for (let l = 0; l < store.layers.length; l++) {
        for (const sn of store.layers[l] || []) if (sn) yield { sn, layer: l, active: true };
    }
    for (const sn of Object.values(store.archive || {})) yield { sn, layer: sn.layer ?? null, active: false };
}

/** Leaves (snippets summarized straight from messages) under a snippet, itself included. */
function leavesUnder(store, sn, out = [], seen = new Set()) {
    if (!sn || seen.has(sn.id)) return out;
    seen.add(sn.id);
    if (isLeaf(sn)) out.push(sn);
    for (const id of sn.sources || []) leavesUnder(store, store.archive[id], out, seen);
    return out;
}

/**
 * Bring merged snippets in line with their sources: span is the union of the
 * sources' spans, and `sourcesChanged` is set when a source (at any depth)
 * lost messages or was deleted along with its messages.
 */
function recomputeLineage(store) {
    const memo = new Map();
    const visit = (sn) => {
        if (!sn) return { span: null, changed: true };
        if (memo.has(sn.id)) return memo.get(sn.id);
        memo.set(sn.id, { span: spanOf(sn), changed: false });   // cycle guard
        let result;
        if (isMerged(sn)) {
            let lo = Infinity, hi = -Infinity, changed = false;
            for (const id of sn.sources) {
                const r = visit(store.archive[id]);
                if (r.changed) changed = true;
                if (r.span) { lo = Math.min(lo, r.span[0]); hi = Math.max(hi, r.span[1]); }
            }
            sn.span = lo <= hi ? [lo, hi] : null;
            if (changed) sn.sourcesChanged = true;
            result = { span: sn.span, changed: changed || !!sn.sourcesChanged };
        } else {
            if (isLeaf(sn)) sn.span = [...sn.turnRange];
            result = { span: spanOf(sn), changed: !!(sn.stale || sn.gone) };
        }
        memo.set(sn.id, result);
        return result;
    };
    for (const { sn } of allSnippets(store)) visit(sn);
}

/** Drop archived snippets no active snippet is built from any more. */
function pruneArchive(store) {
    const keep = new Set();
    const mark = (id) => {
        if (keep.has(id) || !store.archive[id]) return;
        keep.add(id);
        for (const s of store.archive[id].sources || []) mark(s);
    };
    for (const layer of store.layers) for (const sn of layer || []) for (const id of sn?.sources || []) mark(id);
    for (const id of Object.keys(store.archive)) if (!keep.has(id)) delete store.archive[id];
}

/** Insert snippets into a layer in chronological (span) order. */
function insertBySpan(layer, items) {
    for (const item of items) {
        const start = spanOf(item)?.[0];
        let at = 0;
        if (Number.isInteger(start)) {
            at = layer.length;
            for (let i = 0; i < layer.length; i++) {
                const s = spanOf(layer[i])?.[0];
                if (Number.isInteger(s) && s > start) { at = i; break; }
            }
        }
        layer.splice(at, 0, item);
    }
}

/**
 * Replace a merged snippet with the snippets it was made from, back in the
 * layer below. Returns how many were restored (0 if it has no sources left).
 */
function unmergeSnippet(store, layerIdx, snippetIdx) {
    const layer = store.layers[layerIdx];
    const sn = layer?.[snippetIdx];
    if (!isMerged(sn) || layerIdx < 1) return 0;
    const children = sn.sources.map(id => store.archive[id]).filter(c => c && !c.gone);
    layer.splice(snippetIdx, 1);
    if (!store.layers[layerIdx - 1]) store.layers[layerIdx - 1] = [];
    for (const c of children) {
        delete store.archive[c.id];
        delete c.layer;
    }
    insertBySpan(store.layers[layerIdx - 1], children);
    pruneArchive(store);
    return children.length;
}

/** Text the summarizer had when it made a merged snippet (deleted-message sources left out). */
function mergedSourceText(store, sn) {
    return sn.sources.map(id => store.archive[id]).filter(c => c && !c.gone).map(c => c.text).join(' ');
}

/** Context for regenerating a snippet at layerIdx: that layer and deeper, minus the snippet itself. */
function regenerationContext(store, layerIdx, sn) {
    const parts = [];
    for (let i = store.layers.length - 1; i >= layerIdx; i--) {
        for (const other of store.layers[i] || []) if (other !== sn) parts.push(other.text);
    }
    return parts.length ? parts.join(' ') : EMPTY_CONTEXT;
}

/** Order snippets for injection: deepest first, but by coverage when un-merging has mixed layers. */
function orderedActiveSnippets(store) {
    const list = [];
    for (let i = store.layers.length - 1; i >= 0; i--) for (const sn of store.layers[i] || []) if (sn) list.push(sn);
    let carry = -Infinity;
    const keyed = list.map((sn, i) => {
        const s = spanOf(sn)?.[0];
        if (Number.isInteger(s)) carry = s;
        return { sn, key: carry, i };
    });
    keyed.sort((a, b) => (a.key - b.key) || (a.i - b.i));
    return keyed.map(k => k.sn);
}

// ─── Memory Export / Import ──────────────────────────────────────────

function hashText(text) {
    let h = 5381;
    const str = String(text ?? '');
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
}

/**
 * Fingerprint of the raw chat messages a leaf snippet was made from, so an
 * edit to one of them (or a swipe, or another extension rewriting it) can be
 * noticed later. Hidden/shown state is left out: ghosting changes it.
 */
function rangeFingerprint(chat, a, b) {
    const parts = [];
    for (let i = a; i <= b; i++) {
        const m = chat?.[i];
        if (!m) { parts.push('∅'); continue; }
        parts.push(`${m.is_user ? 1 : 0}|${m.name ?? ''}|${stripMemoryMacro(m.mes)}`);   // the macro isn't story text
    }
    return hashText(parts.join('\u241E'));
}

/** Identify the chat message at idx, so an import can tell whether it is the same chat. */
function getMessageAnchor(chat, idx) {
    const m = chat?.[idx];
    if (!m) return null;
    return { index: idx, send_date: m.send_date ?? null, hash: hashText(m.mes) };
}

function buildExportMeta(chat, store) {
    const ctx = SillyTavern.getContext();
    const anchorIdx = Math.min(Math.max(store.summarizedUpTo, 0), (chat?.length || 1) - 1);
    return {
        format: EXPORT_FORMAT,
        chatId: ctx.getCurrentChatId?.() ?? null,
        chatLength: chat?.length ?? 0,
        anchor: getMessageAnchor(chat, anchorIdx),
    };
}

/**
 * 'same'      — the export came from this chat (restore its progress as-is)
 * 'different' — it came from another chat (its turn indices mean nothing here)
 * 'unknown'   — older export without metadata that might fit this chat
 */
function classifyImport(data, chat) {
    const meta = data.sc_export;
    const length = chat?.length ?? 0;
    if (meta) {
        const currentId = SillyTavern.getContext().getCurrentChatId?.();
        if (meta.chatId && currentId && meta.chatId === currentId) return 'same';
        const a = meta.anchor;
        if (a && chat?.[a.index]) {
            const here = getMessageAnchor(chat, a.index);
            if (here.hash === a.hash && here.send_date === a.send_date) return 'same';
        }
        return 'different';
    }
    if (Number.isInteger(data.summarizedUpTo) && data.summarizedUpTo >= length) return 'different';
    return 'unknown';
}

/** Generic modal with one button per choice. Resolves to the chosen id, or null. */
function showChoiceDialog(title, bodyHtml, choices) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'sc-catchup-overlay';
        const buttons = choices.map(c => `
        <button data-choice="${c.id}" class="menu_button">
        <i class="fa-solid ${c.icon}"></i>
        <div class="sc-btn-text">
        <span class="sc-btn-label">${c.label}</span>
        <span class="sc-btn-desc">${c.desc}</span>
        </div>
        </button>`).join('');
        overlay.innerHTML = `
        <div class="sc-catchup-modal">
        <h3>${title}</h3>
        <div class="sc-catchup-dialog">${bodyHtml}<hr>
        <div class="sc-catchup-options">${buttons}</div>
        </div>
        </div>`;
        document.body.appendChild(overlay);
        overlay.querySelectorAll('[data-choice]').forEach(btn => {
            btn.addEventListener('click', () => {
                overlay.remove();
                const id = btn.getAttribute('data-choice');
                resolve(id === 'cancel' ? null : id);
            });
        });
    });
}

const countSnippets = (layers) => layers.reduce((sum, l) => sum + (l?.length || 0), 0);

/**
 * Import exported memory. From the same chat it restores the saved progress.
 * From another chat the snippets become background memory: they keep their
 * layers but lose their turn ranges, and this chat's own progress and
 * snippets stay as they are, so its messages are summarized normally (#22).
 */
async function importMemory(data) {
    const { chat } = SillyTavern.getContext();
    const store = getChatStore();
    const kind = classifyImport(data, chat);
    log('Import classified as', kind, data.sc_export);
    const total = countSnippets(data.layers);

    let mode = 'restore';
    if (kind !== 'same') {
        const intro = kind === 'different'
            ? `<p>This memory (<strong>${total} snippets</strong>) was exported from a <strong>different chat</strong>. Its turn numbers don't match this chat's messages.</p>`
            : `<p>This export (<strong>${total} snippets</strong>) has no record of which chat it came from.</p>`;
        mode = await showChoiceDialog('🧠 Summaryception — Import Memory', intro, [
            { id: 'background', icon: 'fa-box-archive', label: 'Carry Over as Earlier History',
                desc: 'Keep the snippets as memory of what came before. This chat\'s messages stay visible and are summarized normally.' },
            { id: 'restore', icon: 'fa-clock-rotate-left', label: 'Restore as This Chat\'s Memory',
                desc: 'Only if this export came from this chat: replaces its memory and hides the messages the export covered.' },
            { id: 'cancel', icon: 'fa-xmark', label: 'Cancel', desc: 'Change nothing.' },
        ]);
        if (!mode) return;
    }

    if (mode === 'background') {
        // Fresh ids (so importing twice can't collide), no turn ranges (they
        // point at the other chat's messages). Their archive comes along, so
        // imported merged snippets can still be regenerated from their sources.
        const idMap = new Map();
        const newId = (old) => {
            if (!old) return newSnippetId();
            if (!idMap.has(old)) idMap.set(old, newSnippetId());
            return idMap.get(old);
        };
        const strip = (sn) => {
            const { turnRange, span, stale, ...rest } = sn || {};
            const out = { ...rest, id: newId(rest.id), text: String(rest.text ?? ''), imported: true, span: null };
            if (Array.isArray(rest.sources)) out.sources = rest.sources.map(newId);
            return out;
        };
        // Earlier imports' archive entries go; pruneArchive below clears them.
        for (const sn of Object.values(data.archive || {})) {
            const c = strip(sn);
            store.archive[c.id] = c;
        }
        const stripped = data.layers.map(layer => (Array.isArray(layer) ? layer : []).map(strip));
        // Replace earlier imports, keep this chat's own snippets after the imported ones.
        const depth = Math.max(stripped.length, store.layers.length);
        const merged = [];
        for (let i = 0; i < depth; i++) {
            const own = (store.layers[i] || []).filter(sn => !sn?.imported);
            merged.push([...(stripped[i] || []), ...own]);
        }
        store.layers = merged;
        pruneArchive(store);
        await saveChatStore();
        updateInjection();
        updateUI();
        toastr.success(
            `Carried over ${total} snippets as earlier history. This chat's own memory and messages are unchanged.`,
            TOAST_TITLE,
            { timeOut: TUNING.toastLong }
        );
        return;
    }

    // Restore: replace this chat's memory with the export, clamped to this chat.
    await unghostAllMessages();
    const lastIdx = (chat?.length ?? 0) - 1;
    store.layers = data.layers;
    store.archive = data.archive && typeof data.archive === 'object' ? data.archive : {};
    store.lineage = data.lineage;
    if (store.lineage !== LINEAGE_VERSION) migrateLineage(store);
    store.summarizedUpTo = Math.min(Number.isInteger(data.summarizedUpTo) ? data.summarizedUpTo : -1, lastIdx);
    store.ghostedIndices = (data.ghostedIndices || []).filter(i => Number.isInteger(i) && i <= lastIdx);

    if (store.summarizedUpTo >= 0) {
        await ghostMessagesUpTo(store.summarizedUpTo);
    }

    await saveChatStore();
    try {
        const ctx = SillyTavern.getContext();
        if (ctx.saveChat) await ctx.saveChat();
    } catch (e) {
        log('Could not save chat:', e);
    }
    updateInjection();
    updateUI();
    toastr.success(
        `Memory imported. ${countSnippets(store.layers)} snippets loaded, messages hidden up to index ${store.summarizedUpTo}.`,
        TOAST_TITLE,
        { timeOut: TUNING.toastLong }
    );
}

// ─── Assistant Turn Utilities ────────────────────────────────────────

/** Pinned with the 📌 button, or holding {{summaryception}} (that message must stay in the prompt too). */
function isPinned(m) {
    return m?.extra?.sc_pinned === true || hasMemoryMacro(m);
}

function hasMemoryMacro(m) {
    return typeof m?.mes === 'string' && MEMORY_MACRO_RE.test(m.mes);
}

function stripMemoryMacro(text) {
    return String(text ?? '').replace(MEMORY_MACRO_RE_ALL, '');
}

/** A message the user can see in the prompt holds {{summaryception}}: the memory goes there. */
function memoryMacroInChat(chat) {
    return Array.isArray(chat) && chat.some(m => m && !m.is_system && hasMemoryMacro(m));
}

/**
 * A turn that still counts toward the verbatim window: not hidden by us, and
 * not a pinned message that has already been summarized (pinned messages stay
 * visible after summarization but shouldn't crowd out recent turns).
 */
function isLiveTurn(chat, idx) {
    const m = chat[idx];
    if (!m || m.extra?.sc_ghosted) return false;
    if (isPinned(m) && idx <= getChatStore().summarizedUpTo) return false;
    return true;
}

function getAssistantTurns(chat) {
    const turns = [];
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        const isOurGhost = m.extra?.sc_ghosted === true;
        const isAssistant = !m.is_user && (!m.is_system || isOurGhost);
        if (isAssistant && m.mes && m.mes.trim().length > 0) {
            turns.push({ index: i, mes: m.mes, name: m.name || LABEL_ASSISTANT });
        }
    }
    return turns;
}

function getVisibleAssistantTurns(chat) {
    const turns = [];
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m.is_user && !m.is_system && !m.extra?.sc_ghosted && m.mes && m.mes.trim().length > 0) {
            turns.push({ index: i, mes: m.mes, name: m.name || LABEL_ASSISTANT });
        }
    }
    return turns;
}

/**
 * Build passage text from a range of chat messages.
 * Skips messages that are hidden (by user or system) UNLESS they were
 * hidden by Summaryception (sc_ghosted). Also skips empty messages.
 */
/**
 * The summarizer's view of chat[startIdx..endIdx], one "Speaker: text" line a
 * message. `pick` 'pinned' returns only pinned messages (their context, when
 * Don't Summarize Pinned Messages is on); otherwise pinned ones are left out
 * when that option is on.
 */
function buildPassageFromRange(chat, startIdx, endIdx, stats = null, pick = 'summary') {
    const lines = [];
    const s = getSettings();
    const skipPinned = !!s.skipPinnedInSummaries;
    const useNames = s.useSpeakerNames !== false;
    const useRegex = s.applyRegexToPassage !== false && !!regexEngine;
    for (let i = startIdx; i <= endIdx; i++) {
        const m = chat[i];
        if (!m) continue;
        if (!m.mes || !m.mes.trim()) continue;

        // Skip messages hidden by the user (not by us)
        // A message hidden by the user will be is_system/is_hidden but NOT sc_ghosted
        // A message hidden by us will have sc_ghosted = true
        const isUserHidden = (m.is_system || m.is_hidden) && !m.extra?.sc_ghosted;
        if (isUserHidden) continue;
        if (pick === 'pinned' ? !isPinned(m) : (skipPinned && isPinned(m))) continue;

        // Label speakers with their real names so the summarizer attributes
        // dialogue to the right person instead of collapsing everyone into
        // "assistant". Falls back to the generic labels if a name is missing.
        // Toggle off for the original generic labels.
        const speaker = useNames
            ? (m.is_user ? (m.name || getPlayerName()) : (m.name || LABEL_ASSISTANT))
            : (m.is_user ? LABEL_PLAYER : LABEL_ASSISTANT);

        let text = stripMemoryMacro(m.mes);
        if (useRegex) {
            // Same call SillyTavern makes when it builds the main prompt (#27):
            // only "Alter Outgoing Prompt" scripts run, with min/max depth honoured.
            try {
                text = regexEngine.getRegexedString(text, m.is_user ? regexEngine.regex_placement.USER_INPUT : regexEngine.regex_placement.AI_OUTPUT, {
                    isPrompt: true,
                    depth: chat.length - 1 - i,
                });
            } catch (e) {
                log('Regex failed on message', i, e);
            }
        }
        if (stats) {
            stats.messages++;
            if (text !== stripMemoryMacro(m.mes)) stats.changed++;
        }
        if (!text || !text.trim()) continue;

        lines.push(`${speaker}: ${text.trim()}`);
    }
    return lines.join('\n');
}

/**
 * What the next Layer 0 summary will be fed, worked out the same way
 * summarizeOneBatch picks its batch. `due` is false while the turns are
 * still inside the verbatim window.
 */
function planNextBatch() {
    const s = getSettings();
    const { chat } = SillyTavern.getContext();
    const store = getChatStore();
    if (!chat?.length) return null;
    const visible = getAssistantTurns(chat).filter(t => isLiveTurn(chat, t.index));
    const eligible = visible.filter(t => t.index > store.summarizedUpTo);
    if (eligible.length === 0) return null;
    const batch = eligible.slice(0, Math.min(s.turnsPerSummary, eligible.length));
    const startIdx = store.summarizedUpTo < 0 ? 0 : store.summarizedUpTo + 1;
    const endIdx = batch[batch.length - 1].index;
    const stats = { messages: 0, changed: 0 };
    const text = buildPassageFromRange(chat, startIdx, endIdx, stats);
    return {
        startIdx, endIdx, turns: batch.length, text, stats,
        due: visible.length > s.verbatimTurns,
        turnsUntilDue: Math.max(0, s.verbatimTurns + 1 - visible.length),
    };
}

function updatePassagePreview() {
    const s = getSettings();
    const plan = planNextBatch();
    const mode = effectiveTriggerMode();
    let info;
    if (!plan) {
        info = 'Nothing waiting to be summarized.';
    } else {
        const when = mode === TRIGGER.CONTEXT_FULL || mode === TRIGGER.CONTEXT_FULL_TOKENS
            ? 'due when the context fills'
            : mode === TRIGGER.TOKENS
                ? 'due when unsummarized history passes your token limit'
                : plan.due ? 'due now' : `due after ${plan.turnsUntilDue} more repl${plan.turnsUntilDue === 1 ? 'y' : 'ies'}`;
        const regex = s.applyRegexToPassage === false
            ? 'regex scripts off'
            : !regexEngine
                ? 'regex engine not found'
                : `regex changed ${plan.stats.changed} of ${plan.stats.messages} messages`;
        info = `Turns ${plan.startIdx}–${plan.endIdx} (${plan.turns} repl${plan.turns === 1 ? 'y' : 'ies'}, ${when}) · ${regex}`;
    }
    $('#sc_passage_preview_info').text(info);
    $('#sc_passage_preview').val(plan?.text || '');
}

/**
 * Build a full context string from all layers down to (and including) a target layer.
 * Deepest layers first, target layer last — gives the summarizer full awareness
 * of what's already been captured so it can avoid redundancy.
 *
 * @param {number} downToLayer - Include this layer and all layers above it
 * @returns {string} - Combined context string, or EMPTY_CONTEXT
 */
/**
 * With Don't Summarize Pinned Messages on, the summarizer still needs to know
 * what the pinned messages up to endIdx say, or the first summaries would
 * start with no setup at all: they go in front of {{context_str}}.
 */
function withPinnedContext(contextStr, chat, endIdx) {
    if (!getSettings().skipPinnedInSummaries) return contextStr;
    const pinned = buildPassageFromRange(chat, 0, endIdx, null, 'pinned');
    if (!pinned.trim()) return contextStr;
    return `Pinned messages (kept word for word in the story; don't summarize them again):\n${pinned}\n\n${contextStr || EMPTY_CONTEXT}`;
}

function buildFullContext(downToLayer = 0) {
    const store = getChatStore();
    const parts = [];

    for (let i = store.layers.length - 1; i >= downToLayer; i--) {
        const layer = store.layers[i];
        if (!layer || layer.length === 0) continue;
        for (const sn of layer) {
            parts.push(sn.text);
        }
    }

    return parts.length > 0 ? parts.join(' ') : EMPTY_CONTEXT;
}

// ─── Prompt Toggle Management ────────────────────────────────────────

function snapshotPromptToggles() {
    const snapshot = new Map();
    try {
        const ctx = SillyTavern.getContext();
        const promptManager = ctx.promptManager;
        if (!promptManager) {
            log('No prompt manager available, skipping toggle snapshot.');
            return snapshot;
        }
        const collection = promptManager.getPromptCollection();
        if (!collection?.collection) return snapshot;
        const orderList = promptManager.getPromptOrderEntries();
        if (!orderList) return snapshot;
        for (const entry of collection.collection) {
            for (const orderEntry of orderList) {
                if (orderEntry.identifier === entry.identifier) {
                    snapshot.set(entry.identifier, orderEntry.enabled);
                }
            }
        }
        log(`Snapshot captured: ${snapshot.size} prompt toggles`);
    } catch (e) {
        log('Error capturing snapshot:', e);
    }
    return snapshot;
}

function disableAllPromptToggles() {
    try {
        const ctx = SillyTavern.getContext();
        const promptManager = ctx.promptManager;
        if (!promptManager) return;
        const orderList = promptManager.getPromptOrderEntries();
        if (!orderList) return;
        let count = 0;
        for (const entry of orderList) {
            if (entry.enabled) {
                entry.enabled = false;
                count++;
            }
        }
        log(`Disabled ${count} prompt toggles`);
    } catch (e) {
        log('Error disabling prompt toggles:', e);
    }
}

function restorePromptToggles(snapshot) {
    if (!snapshot || snapshot.size === 0) return;
    try {
        const ctx = SillyTavern.getContext();
        const promptManager = ctx.promptManager;
        if (!promptManager) return;
        const orderList = promptManager.getPromptOrderEntries();
        if (!orderList) return;
        let count = 0;
        for (const entry of orderList) {
            if (snapshot.has(entry.identifier)) {
                entry.enabled = snapshot.get(entry.identifier);
                count++;
            }
        }
        log(`Restored ${count} prompt toggles`);
    } catch (e) {
        log('Error restoring prompt toggles:', e);
    }
}

// ─── Output Cleaning ─────────────────────────────────────────────────

// Reasoning formats: [opening tag, closing tag]. Matched case-insensitively.
const REASONING_TAGS = Object.freeze([
    ['<|channel>thought', '<channel|>'],   // Gemma 4
    ['<think>', '</think>'],               // DeepSeek-R1, Qwen3, many local models
    ['<thinking>', '</thinking>'],
    ['<reasoning>', '</reasoning>'],
    ['<thought>', '</thought>'],
    ['<reflect>', '</reflect>'],
    ['<inner_monologue>', '</inner_monologue>'],
]);

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip reasoning blocks, wrapper tags and other model artifacts from the
 * summarizer output.
 *
 * Order matters: reasoning blocks are removed first, while their tags are still
 * there to find them. The user's strip patterns run afterwards, so a pattern
 * such as `<|channel>thought` can no longer remove the tags and leave the
 * reasoning text behind (issue #32).
 */
function cleanSummarizerOutput(raw) {
    let text = raw;

    const s = getSettings();

    for (const [open, close] of REASONING_TAGS) {
        // Complete blocks: <think>…</think>
        const block = new RegExp(`${escapeRegExp(open)}[\\s\\S]*?${escapeRegExp(close)}`, 'gi');
        text = text.replace(block, '');

        // Opening tag supplied by the chat template, so only the closing tag
        // appears: everything before the last closing tag is reasoning.
        const closeRe = new RegExp(escapeRegExp(close), 'gi');
        let lastClose = -1;
        let match;
        while ((match = closeRe.exec(text)) !== null) {
            lastClose = match.index + match[0].length;
        }
        if (lastClose !== -1) text = text.slice(lastClose);

        // Unterminated block (reply cut off mid-reasoning): drop from the opening tag on.
        const openIdx = text.toLowerCase().indexOf(open.toLowerCase());
        if (openIdx !== -1) text = text.slice(0, openIdx);
    }

    // <output>…</output> wraps the answer: keep the content.
    text = text.replace(/<output>([\s\S]*?)<\/output>/gi, '$1');

    // Then the configurable strip patterns
    for (const pattern of s.stripPatterns) {
        if (!pattern) continue;
        while (text.includes(pattern)) {
            text = text.replace(pattern, '');
        }
    }

    // Clean up leftover whitespace
    text = text.replace(/\n{3,}/g, '\n').trim();

    return text;
}

// ─── Core: Summarization State ───────────────────────────────────────

let isSummarizing = false;
let catchupDismissed = false;
let currentAbortController = null;

// ─── Pinned Messages (#33) ───────────────────────────────────────────

/**
 * Pin or unpin a message. Pinned messages are never hidden: they are still
 * summarized with their neighbours (so memory stays complete and unpinning is
 * safe), but they remain in the prompt verbatim and don't count toward the
 * verbatim window once summarized.
 */
async function setMessagePinned(idx, pinned) {
    const { chat } = SillyTavern.getContext();
    const m = chat[idx];
    if (!m) return;
    m.extra = m.extra || {};
    const store = getChatStore();

    if (pinned) {
        m.extra.sc_pinned = true;
        await unghostMessage(idx);
    } else {
        delete m.extra.sc_pinned;
        // Already covered by a snippet → hide it like its neighbours.
        if (idx <= store.summarizedUpTo && !m.is_user && !m.is_system) {
            await ghostMessage(idx);
        }
    }

    await saveChatStore();
    try {
        const ctx = SillyTavern.getContext();
        if (ctx.saveChat) await ctx.saveChat();
    } catch (e) {
        log('Could not save chat:', e);
    }
    refreshPinButtons();
    updateInjection();
    updateUI();
}

/** Show a message we hid again (it was pinned, or now holds {{summaryception}}). */
async function unghostMessage(idx) {
    const m = SillyTavern.getContext().chat?.[idx];
    if (!m?.extra?.sc_ghosted) return false;
    const store = getChatStore();
    delete m.extra.sc_ghosted;
    store.ghostedIndices = store.ghostedIndices.filter(i => i !== idx);
    if (!getSettings().disableGhosting) {
        await SillyTavern.getContext().executeSlashCommandsWithOptions(`/unhide ${idx}`, { showOutput: false });
    }
    return true;
}

/** A message edited to hold {{summaryception}} after we hid it: show it again so the memory can go there. */
async function unghostMacroMessages() {
    const { chat } = SillyTavern.getContext();
    let changed = 0;
    for (let i = 0; i < (chat?.length ?? 0); i++) {
        if (chat[i]?.extra?.sc_ghosted && hasMemoryMacro(chat[i]) && await unghostMessage(i)) changed++;
    }
    if (changed) {
        await saveChatStore();
        log(`Showed ${changed} hidden message(s) holding ${MEMORY_MACRO}`);
    }
    return changed;
}

function refreshPinButtons() {
    const { chat } = SillyTavern.getContext();
    $('#chat .mes').each(function () {
        const idx = Number($(this).attr('mesid'));
        const pinned = isPinned(chat?.[idx]);
        const macro = hasMemoryMacro(chat?.[idx]);
        $(this).toggleClass('sc-pinned', pinned);
        $(this).find('.sc-pin-button')
            .toggleClass('sc-pin-active', pinned)
            .attr('title', macro
                ? `Holds ${MEMORY_MACRO}: the memory goes here, and the message always stays in the prompt`
                : pinned ? 'Unpin (Summaryception may hide it once summarized)' : 'Pin: Summaryception never hides this message');
    });
}

function installPinButton() {
    const template = $('#message_template .extraMesButtons');
    if (template.length && !template.find('.sc-pin-button').length) {
        template.prepend('<div class="mes_button sc-pin-button fa-solid fa-thumbtack" title="Pin: Summaryception never hides this message"></div>');
    }
    // Messages already rendered before the template was patched
    $('#chat .mes .extraMesButtons').each(function () {
        if (!$(this).find('.sc-pin-button').length) {
            $(this).prepend('<div class="mes_button sc-pin-button fa-solid fa-thumbtack" title="Pin: Summaryception never hides this message"></div>');
        }
    });
    $(document).off('click.scpin').on('click.scpin', '.sc-pin-button', async function (e) {
        e.stopPropagation();
        const idx = Number($(this).closest('.mes').attr('mesid'));
        const { chat } = SillyTavern.getContext();
        if (!chat[idx]) return;
        if (hasMemoryMacro(chat[idx])) {
            toastr.info(`This message holds ${MEMORY_MACRO}, so it always stays in the prompt with the memory in it. Remove the macro to unpin it.`, TOAST_TITLE, { timeOut: TUNING.toastMedium });
            return;
        }
        const pinned = !isPinned(chat[idx]);
        await setMessagePinned(idx, pinned);
        toastr.info(pinned ? 'Pinned — this message will stay visible.' : 'Unpinned.', TOAST_TITLE, { timeOut: TUNING.toastShort });
    });
    refreshPinButtons();
}

// ─── Message Deletion (#30, #18) ─────────────────────────────────────
// ST deletes messages by splicing the chat array, so every stored index after
// the deleted ones goes stale. We keep the message objects from the last time
// the indices were known to be right and map each stored index through them.

let chatSnapshot = null;
let chatSnapshotId = null;

function snapshotChat() {
    const ctx = SillyTavern.getContext();
    chatSnapshot = ctx.chat ? ctx.chat.slice() : null;
    chatSnapshotId = ctx.getCurrentChatId?.() ?? null;
}

const messageKey = (m) => `${m?.send_date ?? ''}|${m?.is_user ? 1 : 0}|${m?.name ?? ''}`;

/**
 * Map each snapshot index to its index in the current chat (-1 = gone).
 * Uses object identity; if the chat was reloaded (all objects new) falls back
 * to matching send date, role and name in order. Returns null when the two
 * can't be matched (a different chat).
 */
function mapSnapshotToChat(old, chat) {
    const byRef = new Map();
    chat.forEach((m, i) => byRef.set(m, i));
    const refMap = old.map(m => (byRef.has(m) ? byRef.get(m) : -1));
    if (old.length === 0 || refMap.some(i => i >= 0)) return refMap;

    // Reloaded: align by key, in order.
    const keyMap = [];
    let j = 0, matched = 0;
    for (const m of old) {
        const key = messageKey(m);
        let k = j;
        while (k < chat.length && messageKey(chat[k]) !== key) k++;
        if (k < chat.length) { keyMap.push(k); j = k + 1; matched++; } else keyMap.push(-1);
    }
    return matched >= old.length * TUNING.reloadMatchMinRatio ? keyMap : null;
}

/**
 * Bring stored indices in line with the chat after messages were removed or
 * inserted: shift turn ranges, summarizedUpTo and ghostedIndices; drop Layer 0
 * snippets whose turns are all gone; flag snippets that lost some turns for
 * re-summary. Returns { deleted, removed, stale, deep }, or null if nothing moved.
 */
async function reconcileChatIndices() {
    const ctx = SillyTavern.getContext();
    const { chat } = ctx;
    const old = chatSnapshot;
    if (!chat || !old || chatSnapshotId !== (ctx.getCurrentChatId?.() ?? null)) { snapshotChat(); return null; }

    const map = mapSnapshotToChat(old, chat);
    if (!map) { snapshotChat(); return null; }

    const deletedOld = [];
    for (let i = 0; i < old.length; i++) if (map[i] < 0) deletedOld.push(i);
    const moved = deletedOld.length > 0 || map.some((n, i) => n !== i);
    if (!moved) { snapshotChat(); return null; }

    const deletedSet = new Set(deletedOld);
    // Messages added after the snapshot keep their offset from the end of the known ones.
    const lastKnown = old.length - 1;
    const tailShift = lastKnown >= 0 && map[lastKnown] >= 0 ? lastKnown - map[lastKnown] : deletedOld.length;
    const mapIdx = (i) => (i < old.length ? map[i] : i - tailShift);
    /** Highest surviving new index among old indices ≤ i, or -1. */
    const mapFloor = (i) => {
        if (i >= old.length) return i - tailShift;
        for (let k = i; k >= 0; k--) {
            if (!deletedSet.has(k)) return map[k];
        }
        return -1;
    };

    const store = getChatStore();
    let removed = 0, stale = 0;

    // Deleted turns that were summarized but aren't covered by any snippet with
    // lineage are inside pre-6.3 merged snippets, which can't be unpicked.
    const covered = new Set();
    for (const { sn } of allSnippets(store)) {
        if (isLeaf(sn)) for (let i = sn.turnRange[0]; i <= sn.turnRange[1]; i++) covered.add(i);
    }
    const deep = deletedOld.filter(i => i <= store.summarizedUpTo && !covered.has(i) && !old[i]?.is_user).length;

    /** Remap a leaf's range. Returns 'gone' (all its messages deleted), 'partial' or 'ok'. */
    const remapLeaf = (sn) => {
        const [a, b] = sn.turnRange;
        const survivors = [];
        let lost = 0;
        for (let i = a; i <= b; i++) {
            const j = mapIdx(i);
            if (j >= 0) survivors.push(j); else lost++;
        }
        if (survivors.length === 0) return 'gone';
        sn.turnRange = [Math.min(...survivors), Math.max(...survivors)];
        sn.span = [...sn.turnRange];
        return lost > 0 ? 'partial' : 'ok';
    };

    // Active leaves, at any layer (seeds keep their turn range when moved down).
    for (let l = 0; l < store.layers.length; l++) {
        const kept = [];
        for (const sn of store.layers[l] || []) {
            if (!isLeaf(sn)) { kept.push(sn); continue; }
            const r = remapLeaf(sn);
            if (r === 'gone') { removed++; continue; }
            if (r === 'partial') { sn.stale = true; stale++; }
            kept.push(sn);
        }
        store.layers[l] = kept;
    }

    // Archived leaves: what deeper snippets were made from.
    for (const sn of Object.values(store.archive)) {
        if (!isLeaf(sn) || sn.gone) continue;
        const r = remapLeaf(sn);
        if (r === 'gone') { sn.gone = true; delete sn.turnRange; sn.span = null; }
        else if (r === 'partial') sn.stale = true;
    }
    const changedBefore = new Set([...allSnippets(store)].filter(x => x.active && x.sn.sourcesChanged).map(x => x.sn.id));
    recomputeLineage(store);
    const deeperChanged = [...allSnippets(store)].filter(x => x.active && x.sn.sourcesChanged && !changedBefore.has(x.sn.id)).length;

    store.summarizedUpTo = store.summarizedUpTo >= 0 ? mapFloor(store.summarizedUpTo) : -1;
    store.ghostedIndices = store.ghostedIndices.map(mapIdx).filter(i => i >= 0);

    await saveChatStore();
    snapshotChat();
    log(`Reconciled ${deletedOld.length} deleted / moved messages: ${removed} snippets removed, ${stale} need re-summary, ${deeperChanged} deeper snippets affected; summarizedUpTo → ${store.summarizedUpTo}`);
    return { deleted: deletedOld.length, removed, stale, deep, deeperChanged };
}

/** Active leaves needing re-summary. Hand-edited ones are left for the user to regenerate. */
function activeStaleLeaves(store, includeEdited = false) {
    return store.layers.flatMap(l => (l || []).filter(sn => isLeaf(sn) && sn.stale && (includeEdited || !sn.edited)));
}

/**
 * Compare every leaf snippet's fingerprint with the chat messages it covers.
 * A mismatch means a message was edited after it was summarized: the leaf is
 * marked stale (and anything built from it, via recomputeLineage). Leaves
 * without a fingerprint (made before 6.4) get one now, without a flag.
 */
async function checkLeafFingerprints() {
    const store = getChatStore();
    const { chat } = SillyTavern.getContext();
    if (!chat?.length) return null;
    let changed = 0, baselined = 0, keptEdited = 0;
    const changedBefore = new Set([...allSnippets(store)].filter(x => x.active && x.sn.sourcesChanged).map(x => x.sn.id));
    for (const { sn, active } of allSnippets(store)) {
        if (!isLeaf(sn) || sn.gone) continue;
        const [a, b] = sn.turnRange;
        if (b >= chat.length) continue;   // branch repair deals with these
        const fp = rangeFingerprint(chat, a, b);
        if (!sn.sourceHash) { sn.sourceHash = fp; baselined++; continue; }
        if (fp === sn.sourceHash || sn.stale) continue;
        sn.stale = true;
        sn.sourceHash = fp;   // flag once per edit, not on every check
        if (active) { changed++; if (sn.edited) keptEdited++; }
    }
    recomputeLineage(store);
    const deeperChanged = [...allSnippets(store)].filter(x => x.active && x.sn.sourcesChanged && !changedBefore.has(x.sn.id)).length;
    if (changed || baselined || deeperChanged) await saveChatStore();
    if (changed || deeperChanged) log(`Edited messages: ${changed} snippets need re-summary, ${deeperChanged} deeper snippets affected`);
    return { changed, deeperChanged, keptEdited };
}

async function onMessageEdited() {
    if (!getSettings().enabled) return;
    try {
        if (await unghostMacroMessages()) {
            try { await SillyTavern.getContext().saveChat?.(); } catch (e) { log('Could not save chat:', e); }
        }
        refreshPinButtons();
        updateInjection();
        const r = await checkLeafFingerprints();
        if (!r || (!r.changed && !r.deeperChanged)) return;
        deletionTally = deletionTally || { removed: 0, deep: 0, deeperChanged: 0, edited: 0, keptEdited: 0 };
        deletionTally.edited = (deletionTally.edited || 0) + r.changed;
        deletionTally.keptEdited = (deletionTally.keptEdited || 0) + r.keptEdited;
        deletionTally.deeperChanged += r.deeperChanged;
        updateUI();
        clearTimeout(deletionTimer);
        deletionTimer = setTimeout(finishDeletionRepair, TUNING.deletionSettleDelay);
    } catch (e) {
        console.error(LOG_PREFIX, 'Edit check failed:', e);
    }
}

/** Re-summarize active leaf snippets (any layer) flagged stale, in place. */
async function resummarizeStaleSnippets() {
    const s = getSettings();
    if (!s.enabled || s.pauseSummarization || isSummarizing) return 0;
    const store = getChatStore();
    const { chat } = SillyTavern.getContext();
    let done = 0;
    for (const sn of activeStaleLeaves(store)) {
        const ok = await resummarizeSnippet(sn, chat, store);
        if (!ok) break;
        done++;
    }
    return done;
}

/**
 * Regenerate any snippet: a leaf from its chat messages, a merged snippet from
 * the snippets it was made from (rebuilding first any underneath that lost
 * turns). Returns true on success.
 */
async function regenerateSnippet(store, sn, layerIdx) {
    const { chat } = SillyTavern.getContext();
    if (isLeaf(sn)) return resummarizeSnippet(sn, chat, store);
    if (!isMerged(sn)) return false;

    for (const id of sn.sources) {
        const c = store.archive[id];
        if (!c || c.gone) continue;
        if ((isLeaf(c) && c.stale) || (isMerged(c) && c.sourcesChanged)) {
            if (!await regenerateSnippet(store, c, Math.max(0, layerIdx - 1))) return false;
        }
    }

    const storyTxt = mergedSourceText(store, sn);
    if (!storyTxt.trim()) return false;
    isSummarizing = true;
    try {
        const text = await callSummarizer(storyTxt, regenerationContext(store, layerIdx, sn), layerPromptFor(layerIdx));
        if (!text) return false;
        sn.text = text;
        sn.timestamp = Date.now();
        sn.regenerated = true;
        delete sn.sourcesChanged;
        delete sn.edited;
        // Sources whose messages were all deleted aren't part of it any more.
        sn.sources = sn.sources.filter(id => store.archive[id] && !store.archive[id].gone);
        sn.mergedCount = sn.sources.length;
        pruneArchive(store);
        recomputeLineage(store);
        await saveChatStore();
        return true;
    } finally {
        isSummarizing = false;
    }
}

/** Hand-edited snippets that regenerating sn would rebuild (the changed ones underneath). */
function countEditedToRebuild(store, sn) {
    let n = 0;
    for (const id of sn.sources || []) {
        const c = store.archive[id];
        if (!c || c.gone) continue;
        if ((isLeaf(c) && c.stale) || (isMerged(c) && c.sourcesChanged)) {
            if (c.edited) n++;
            if (isMerged(c)) n += countEditedToRebuild(store, c);
        }
    }
    return n;
}

/** Regenerate one snippet's text from its turn range. Returns true on success. */
async function resummarizeSnippet(sn, chat, store) {
    const [rangeStart, rangeEnd] = sn.turnRange;
    const storyTxt = buildPassageFromRange(chat, rangeStart, rangeEnd);
    if (!storyTxt.trim()) {
        const wasActive = store.layers.some(l => (l || []).includes(sn));
        store.layers = store.layers.map(l => (l || []).filter(x => x !== sn));
        if (!wasActive) { sn.gone = true; delete sn.turnRange; sn.span = null; delete sn.stale; }
        await saveChatStore();
        return true;
    }
    const contextStr = withPinnedContext(regenerationContext(store, 0, sn), chat, rangeEnd);

    isSummarizing = true;
    try {
        const text = await callSummarizer(storyTxt, contextStr);
        if (!text) return false;
        sn.text = text;
        sn.timestamp = Date.now();
        sn.regenerated = true;
        sn.sourceHash = rangeFingerprint(chat, rangeStart, rangeEnd);
        delete sn.stale;
        delete sn.edited;
        await saveChatStore();
        return true;
    } finally {
        isSummarizing = false;
    }
}

// Deleting a range happens one message at a time, so indices are fixed on
// every deletion but the toast and any re-summarizing wait until it settles.
let deletionTally = null;
let deletionTimer = null;

async function onChatMutated() {
    if (!getSettings().enabled) { snapshotChat(); return; }
    try {
        const result = await reconcileChatIndices();
        if (!result) return;
        deletionTally = deletionTally || { removed: 0, deep: 0, deeperChanged: 0 };
        deletionTally.removed += result.removed;
        deletionTally.deep += result.deep;
        deletionTally.deeperChanged += result.deeperChanged;
        updateInjection();
        updateUI();
        clearTimeout(deletionTimer);
        deletionTimer = setTimeout(finishDeletionRepair, TUNING.deletionSettleDelay);
    } catch (e) {
        console.error(LOG_PREFIX, 'Deletion reconcile failed:', e);
    }
}

async function finishDeletionRepair() {
    const tally = deletionTally || { removed: 0, deep: 0, deeperChanged: 0 };
    deletionTally = null;
    const stale = activeStaleLeaves(getChatStore()).length;
    const edits = tally.edited || 0;
    const kept = tally.keptEdited || 0;
    const what = edits && !tally.removed ? 'changed' : 'deleted';
    const parts = [];
    if (tally.removed) parts.push(`removed ${tally.removed} snippet${tally.removed > 1 ? 's' : ''} for the deleted turns`);
    if (stale) parts.push(`re-summarizing ${stale} snippet${stale > 1 ? 's' : ''} whose turns ${edits ? 'changed' : 'were partly deleted'}`);
    if (kept) parts.push(`${kept} you edited by hand ${kept > 1 ? 'were' : 'was'} left alone (marked ⚠️; regenerate to refresh)`);
    if (tally.deeperChanged) parts.push(`${tally.deeperChanged} deeper snippet${tally.deeperChanged > 1 ? 's were' : ' was'} built from those turns; regenerate ${tally.deeperChanged > 1 ? 'them' : 'it'} in the Snippet Browser (marked ⚠️)`);
    if (tally.deep) parts.push('some deleted turns were in older merged snippets that can\'t be unpicked; edit those if needed');
    if (parts.length) {
        routineToast('info', `Messages ${what} — ${parts.join('; ')}.`, TOAST_TITLE, { timeOut: TUNING.toastLong });
    }
    if (stale) {
        await resummarizeStaleSnippets();
        updateInjection();
        updateUI();
    }
}

// Bumped by Stop, so loops that run several batches (catch-up, bursts) end too.
let stopCount = 0;

function abortSummarization() {
    stopCount++;
    if (currentAbortController) {
        currentAbortController.abort();
        log('Abort signal sent.');
    }
    isSummarizing = false;
}

// ─── Core: LLM Summarization with Retry ──────────────────────────────

/** The merge prompt set for a layer (≥ 1), or '' to use the User Prompt. */
function layerPromptFor(layer) {
    const t = getSettings().layerPrompts?.[layer];
    return typeof t === 'string' && t.trim() ? t : '';
}

/** Why the last summarizer call failed (null after a success), for loops that decide whether to go on. */
let lastSummarizerFailure = null;

class SummarizerTimeout extends Error {
    constructor(message, retryable) {
        super(message);
        this.name = 'SummarizerTimeout';
        this.retryable = retryable;
    }
}

/**
 * One summarizer request with the Request Timeout applied (#50). The request
 * is cancelled when it times out or the user presses Stop, so a slow local
 * server isn't left working on an answer nobody will read. For OpenAI
 * Compatible (streamed) the timer restarts whenever data arrives, reasoning
 * included; other sources get a limit on total time. Default (generateRaw)
 * can't be cancelled, so its timeouts aren't retried: a retry would queue
 * behind the request still running.
 */
async function requestWithTimeout(s, systemPrompt, prompt, userSignal) {
    const source = s.connectionSource || SOURCE.DEFAULT;
    const seconds = Number.isFinite(Number(s.requestTimeoutSeconds)) ? Number(s.requestTimeoutSeconds) : defaultSettings.requestTimeoutSeconds;
    const limitMs = Math.max(0, seconds) * 1000;
    const streamed = source === SOURCE.OPENAI;
    const cancellable = source !== SOURCE.DEFAULT;
    // Ollama isn't streamed, so through SillyTavern's proxy a cancel can't reach it
    // until it has finished; like Default, a retry would queue behind it.
    const retryable = cancellable && source !== SOURCE.OLLAMA;
    const attempt = new AbortController();
    let timer = null;
    let onUserAbort = null;
    let restart = null;

    const timeout = new Promise((_, reject) => {
        const fire = () => {
            const how = streamed ? `sent nothing for ${formatDelay(seconds)}` : `didn't finish within ${formatDelay(seconds)}`;
            reject(new SummarizerTimeout(
                `The summarizer ${how}${retryable ? '' : ' (the request may still be running on the server, so it isn\'t retried)'}. If your model is slow, raise Request Timeout in Summarizer Connection.`,
                retryable,
            ));
            attempt.abort();
        };
        const arm = () => {
            if (!limitMs) return;
            clearTimeout(timer);
            timer = setTimeout(fire, limitMs);
        };
        arm();
        restart = arm;
        onUserAbort = () => { clearTimeout(timer); attempt.abort(); reject(new Error(ABORTED_BY_USER)); };
        if (userSignal.aborted) onUserAbort();
        else userSignal.addEventListener('abort', onUserAbort, { once: true });
    });

    try {
        return await Promise.race([
            sendSummarizerRequest(s, systemPrompt, prompt, {
                signal: cancellable ? attempt.signal : undefined,
                onActivity: streamed ? () => restart?.() : undefined,
            }),
            timeout,
        ]);
    } finally {
        clearTimeout(timer);
        if (onUserAbort) userSignal.removeEventListener('abort', onUserAbort);
    }
}

/**
 * Summarize a passage. promptOverride replaces the User Prompt (used for the
 * per-layer merge prompts); it takes the same {{variables}}.
 */
async function callSummarizer(storyTxt, contextStr, promptOverride = '') {
    trace('>>> ENTERING callSummarizer');
    trace('  storyTxt length:', storyTxt?.length ?? 'UNDEFINED');
    trace('  contextStr length:', contextStr?.length ?? 'UNDEFINED');

    const s = getSettings();
    trace('  settings loaded:', {
        connectionSource: s.connectionSource,
        enabled: s.enabled,
    });

    const prompt = (promptOverride || s.summarizerUserPrompt)
        .replace('{{player_name}}', getPlayerName())
        .replace('{{context_str}}', contextStr || EMPTY_CONTEXT)
        .replace('{{story_txt}}', storyTxt);

    log('── Summarizer Call ──');
    log('Context str length:', contextStr.length, 'chars');
    log('Story txt length:', storyTxt.length, 'chars');

    const isDefaultMode = !s.connectionSource || s.connectionSource === SOURCE.DEFAULT;
    const snapshot = isDefaultMode ? snapshotPromptToggles() : null;
    if (isDefaultMode) disableAllPromptToggles();

    currentAbortController = new AbortController();
    const { signal } = currentAbortController;

    let lastError = null;
    let attemptsMade = 0;

    try {
        for (let attempt = 0; attempt <= RETRY_CONFIG.maxRetries; attempt++) {
            trace(`  Attempt ${attempt} starting...`);

            if (signal.aborted) {
                log('Summarization aborted by user.');
                toastr.warning('Summarization aborted.', TOAST_TITLE, { timeOut: TUNING.toastMedium });
                return '';
            }

            attemptsMade = attempt + 1;
            try {
                if (attempt > 0) {
                    log(`Retry attempt ${attempt}/${RETRY_CONFIG.maxRetries}`);
                }

                trace(`  About to call sendSummarizerRequest with:`, {
                    connectionSource: s.connectionSource,
                    summarizerSystemPrompt: s.summarizerSystemPrompt?.substring(0, 50),
                    promptLength: prompt.length,
                });

                const result = await requestWithTimeout(s, s.summarizerSystemPrompt, prompt, signal);

                trace('  sendSummarizerRequest returned:', result?.substring?.(0, 50));

                let trimmed = (result || '').trim();
                trimmed = cleanSummarizerOutput(trimmed);

                if (!trimmed) {
                    log('Empty response from LLM, treating as retryable');
                    throw new Error('Empty response from summarizer');
                }

                log('Result:', trimmed);
                lastSummarizerFailure = null;
                trace('<<< EXITING callSummarizer WITH SUCCESS');
                return trimmed;

            } catch (err) {
                lastError = err;
                trace(`  Caught error on attempt ${attempt}:`, {
                    name: err?.name,
                    message: err?.message,
                    retryable: err?.retryable,
                });

                if (signal.aborted || err.message === ABORTED_BY_USER) {
                    log('Summarization aborted by user.');
                    toastr.warning('Summarization aborted.', TOAST_TITLE, { timeOut: TUNING.toastMedium });
                    return '';
                }

                if (!isRetryableError(err)) {
                    trace('  ERROR IS NON-RETRYABLE, BREAKING');
                    console.error(LOG_PREFIX, 'Non-retryable error:', err);
                    break;
                }

                if (attempt >= RETRY_CONFIG.maxRetries) {
                    trace('  MAX RETRIES EXHAUSTED');
                    console.error(LOG_PREFIX, `All ${RETRY_CONFIG.maxRetries} retries exhausted.`);
                    break;
                }

                let delay;
                const retryAfterMs = parseRetryAfter(err);
                if (retryAfterMs) {
                    delay = Math.min(retryAfterMs, RETRY_CONFIG.maxDelay);
                    log(`Server requested retry after ${delay}ms`);
                } else {
                    const exponentialDelay = RETRY_CONFIG.baseDelay * Math.pow(RETRY_CONFIG.backoffMultiplier, attempt);
                    const jitter = Math.random() * RETRY_CONFIG.baseDelay;
                    delay = Math.min(exponentialDelay + jitter, RETRY_CONFIG.maxDelay);
                }

                const delaySec = (delay / 1000).toFixed(1);
                const status = err instanceof SummarizerTimeout ? 'timed out' : (err?.status || err?.response?.status || '?');

                console.warn(LOG_PREFIX, `Attempt ${attempt + 1} failed (${status}). Retrying in ${delaySec}s...`, err.message || err);

                routineToast('warning',
                    `API error (${status}). Retrying in ${delaySec}s... (${attempt + 1}/${RETRY_CONFIG.maxRetries})`,
                    TOAST_TITLE,
                    { timeOut: delay }
                );

                await new Promise((resolve) => {
                    const timer = setTimeout(resolve, delay);
                    signal.addEventListener('abort', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                });
            }
        }

        lastSummarizerFailure = lastError;
        const status = lastError?.status || lastError?.response?.status || '';
        const retriesUsed = Math.max(0, attemptsMade - 1);
        const failedHow = retriesUsed > 0
            ? `after ${retriesUsed} ${retriesUsed === 1 ? 'retry' : 'retries'}`
            : `(not retryable${lastError?.message ? `: ${lastError.message}` : ''})`;
        console.error(LOG_PREFIX, `Summarization failed ${failedHow}:`, lastError);
        const timedOut = lastError instanceof SummarizerTimeout ? ` ${lastError.message}` : '';
        toastr.error(
            `Summarization failed ${lastError instanceof SummarizerTimeout && retriesUsed === 0 ? '(timed out)' : failedHow}${status ? ` (${status})` : ''}. Batch skipped — will retry on next trigger.${timedOut}`,
            TOAST_TITLE,
            { timeOut: TUNING.toastError }
        );
        trace('<<< EXITING callSummarizer WITH FAILURE');
        return '';

    } finally {
        currentAbortController = null;
        if (isDefaultMode && snapshot) {
            restorePromptToggles(snapshot);
        }
    }
}

// ─── Token-Aware Pacing (#25) ────────────────────────────────────────
//
// Besides "every N turns", summarizing can wait until it's needed:
//   contextFull        — when SillyTavern would start dropping turns, summarize down to Verbatim Turns
//   contextFullTokens  — same trigger, summarize down to Verbatim Tokens
//   tokens             — when unsummarized history passes Verbatim Tokens + Allowed Growth, summarize down to Verbatim Tokens
// "Would drop" is predicted from the real prompt of the last generation,
// counted with SillyTavern's tokenizer, against Context Size minus Response
// Length, so it follows whatever the user sets in SillyTavern.

const TRIGGER_MODES = Object.values(TRIGGER);
let promptMeasure = null;    // { chatId, type, tokens, chatLen, nonSystem, dropped, stale }
let measurePending = null;   // set by GENERATION_STARTED for the user's own generations
let drainTarget = null;      // { chatId, keep } while summarizing down after a trigger
let contextFullWarnedFor = null;
const tokenCache = new Map();
let promptGrowth = { chatId: null, recent: [] };   // unexplained growth between consecutive prompts, newest last

function currentChatId() {
    try { return SillyTavern.getContext().getCurrentChatId?.() ?? null; } catch { return null; }
}

function triggerMode() {
    const m = getSettings().triggerMode;
    return TRIGGER_MODES.includes(m) ? m : TRIGGER.TURNS;
}

/** Summarized messages leave the prompt either way (hidden, or dropped by the interceptor with hiding off). */
function effectiveTriggerMode() {
    return triggerMode();
}

/** In the prompt SillyTavern builds: not hidden and not summarized. */
function inPrompt(m) {
    return !!m && !m.is_system && !m.extra?.sc_ghosted;
}

async function countTokens(text) {
    const str = String(text ?? '');
    if (!str) return 0;
    const key = `${str.length}:${hashText(str)}`;
    if (tokenCache.has(key)) return tokenCache.get(key);
    let n;
    try {
        const ctx = SillyTavern.getContext();
        n = typeof ctx.getTokenCountAsync === 'function' ? await ctx.getTokenCountAsync(str) : Math.ceil(str.length / TUNING.charsPerTokenEstimate);
    } catch {
        n = Math.ceil(str.length / TUNING.charsPerTokenEstimate);
    }
    if (tokenCache.size > TUNING.tokenCacheMaxEntries) tokenCache.clear();
    tokenCache.set(key, n);
    return n;
}

/**
 * Count a chat-completion prompt the way SillyTavern budgets it: each message
 * ({role, content, name}) through its tokenizer endpoint for the current
 * model, less the 2 tokens it takes off every non-Claude count (empty
 * messages count 0, as in SillyTavern). Returns null
 * when that isn't available, so the caller can fall back to an estimate.
 */
async function countChatCompletionPrompt(messages) {
    const ctx = SillyTavern.getContext();
    const model = typeof ctx.getTokenizerModel === 'function' ? ctx.getTokenizerModel() : null;
    if (!model || typeof ctx.getRequestHeaders !== 'function') return null;
    const url = `/api/tokenizers/openai/count?model=${encodeURIComponent(model)}`;
    const one = async (msg) => {
        const content = typeof msg?.content === 'string'
            ? msg.content
            : Array.isArray(msg?.content) ? msg.content.map(p => p?.text ?? '').join('\n') : '';
        const body = { role: String(msg?.role ?? ''), content };
        if (typeof msg?.name === 'string' && msg.name) body.name = msg.name;
        if (!content && !body.name) return 0;   // SillyTavern doesn't count empty messages
        const json = JSON.stringify([body]);
        const key = `cc:${model}:${json.length}:${hashText(json)}`;
        if (tokenCache.has(key)) return tokenCache.get(key);
        // SillyTavern counts each message without the endpoint's padding (2 tokens), except for Claude
        const padding = model === 'claude' ? 0 : 2;
        const res = await fetch(url, { method: 'POST', headers: ctx.getRequestHeaders(), body: json });
        if (!res.ok) throw new Error(`tokenizer HTTP ${res.status}`);
        const n = Number((await res.json())?.token_count) - padding;
        if (!Number.isFinite(n)) throw new Error('tokenizer returned no count');
        if (tokenCache.size > TUNING.tokenCacheMaxEntries) tokenCache.clear();
        tokenCache.set(key, n);
        return n;
    };
    try {
        let total = 0;
        for (let i = 0; i < messages.length; i += TUNING.promptCountConcurrency) {
            const counts = await Promise.all(messages.slice(i, i + TUNING.promptCountConcurrency).map(one));
            for (const n of counts) total += n;
        }
        return total;
    } catch (err) {
        log('Exact prompt count unavailable, estimating:', err?.message || err);
        return null;
    }
}

function messageTokens(m) {
    return countTokens(`${m?.name ?? ''}: ${m?.mes ?? ''}`);
}

/** Context Size minus Response Length, as SillyTavern trims to. */
function getPromptBudget() {
    const ctx = SillyTavern.getContext();
    let max, response;
    if (ctx.mainApi === ST_CHAT_COMPLETION_API) {
        const o = ctx.chatCompletionSettings || {};
        max = Number(o.openai_max_context) || Number($('#openai_max_context').val());
        response = Number(o.openai_max_tokens) || Number($('#openai_max_tokens').val()) || 0;
    } else {
        max = Number(ctx.maxContext) || Number($('#max_context').val());
        response = Number($('#amount_gen').val()) || 0;
    }
    if (!max || max <= 0) return null;
    return { max, response, budget: Math.max(0, max - response) };
}

/** Messages in the prompt that summarizing can take out: shown, not pinned, not ours. */
function isTailMessage(chat, i) {
    const m = chat[i];
    return !!m && !m.is_system && !m.extra?.sc_ghosted && !isPinned(m);
}

async function tailTokens(chat) {
    let n = 0;
    for (let i = 0; i < chat.length; i++) if (isTailMessage(chat, i)) n += await messageTokens(chat[i]);
    return n;
}

/**
 * How many of the newest visible assistant turns fit in `limit` tokens
 * (each turn with the messages before it; anything after the last reply
 * counts too). Always at least one.
 */
async function turnsToKeepForTokens(chat, visibleTurns, limit) {
    let running = 0;
    const lastIdx = visibleTurns.length ? visibleTurns[visibleTurns.length - 1].index : -1;
    for (let i = lastIdx + 1; i < chat.length; i++) if (isTailMessage(chat, i)) running += await messageTokens(chat[i]);
    let keep = 0;
    for (let k = visibleTurns.length - 1; k >= 0; k--) {
        const from = k > 0 ? visibleTurns[k - 1].index + 1 : 0;
        let t = 0;
        for (let i = from; i <= visibleTurns[k].index; i++) if (isTailMessage(chat, i)) t += await messageTokens(chat[i]);
        if (keep >= 1 && running + t > limit) break;
        running += t;
        keep++;
    }
    return { keep, tokens: running };
}

function onGenerationStartedMeasure(type, _params, dryRun) {
    if (dryRun) return;   // SillyTavern runs dry builds inside real generations; leave the pending one alone
    measurePending = type === 'quiet' ? null : { type, chatId: currentChatId() };
}

/**
 * Measure the prompt just built. `count` resolves to its size in tokens.
 * Also records how much it grew beyond what the previous measurement plus
 * the new messages explain (World Info, author's note, vector results...),
 * which predictContext keeps as extra headroom.
 */
async function recordPromptMeasure(count) {
    const pending = measurePending;
    measurePending = null;
    if (!pending || pending.chatId !== currentChatId()) return;
    const { chat } = SillyTavern.getContext();
    const chatLen = chat.length;
    const nonSystem = chat.filter(inPrompt).length;
    // SillyTavern records how many chat messages fit right after this event.
    setTimeout(() => {
        if (!promptMeasure || promptMeasure.chatLen !== chatLen) return;
        const id = Number(SillyTavern.getContext().chatMetadata?.lastInContextMessageId);
        if (Number.isFinite(id)) promptMeasure.dropped = Math.max(0, nonSystem - (chatLen - id));
    }, 0);
    const prev = promptMeasure;
    promptMeasure = { chatId: pending.chatId, type: pending.type, tokens: 0, chatLen, nonSystem, dropped: 0, stale: false, counted: false, partialTokens: 0 };
    const measure = promptMeasure;
    measure.ready = (async () => {
        // A continue's prompt already holds the start of the message being continued.
        if (measure.type === 'continue' && chat[chatLen - 1] && inPrompt(chat[chatLen - 1])) measure.partialTokens = await messageTokens(chat[chatLen - 1]);
        measure.tokens = await count();
        measure.counted = true;
        await recordPromptGrowth(prev, measure, chat);
    })().catch(err => {
        measure.stale = true;   // no usable size: predict nothing rather than predict from 0
        log('Prompt measurement failed:', err?.message || err);
    });
    await measure.ready;
    updateContextReadout();
}

function onChatCompletionPromptReady(data) {
    if (!measurePending || data?.dryRun || !Array.isArray(data?.chat)) return;
    if (SillyTavern.getContext().mainApi !== ST_CHAT_COMPLETION_API) return;
    const messages = data.chat.slice();
    recordPromptMeasure(async () => {
        const exact = await countChatCompletionPrompt(messages);
        if (exact !== null) return exact;
        const text = messages.map(m => typeof m?.content === 'string'
            ? m.content
            : Array.isArray(m?.content) ? m.content.map(p => p?.text ?? '').join('\n') : '').join('\n');
        return await countTokens(text) + messages.length * TUNING.tokensPerPromptMessage;
    });
}

function onTextPromptReady(data) {
    if (!measurePending || data?.dryRun || typeof data?.prompt !== 'string') return;
    if (SillyTavern.getContext().mainApi === ST_CHAT_COMPLETION_API) return;   // also fired, with an empty prompt, for chat completion
    const prompt = data.prompt;
    recordPromptMeasure(() => countTokens(prompt));
}

/**
 * Will the next turn still fit? Last prompt + messages added since + the
 * largest recent user message + 1% slack, against the budget.
 */
/**
 * Tokens of the messages that entered the prompt after measurement `m`, up to
 * `endLen`. A swipe or continue rewrites the last message, so it is counted
 * again (less what a continue's prompt already held).
 */
async function addedSinceMeasure(m, chat, endLen) {
    const rewritten = m.type === 'swipe' || m.type === 'continue';
    const from = rewritten ? m.chatLen - 1 : m.chatLen;
    let added = 0;
    for (let i = Math.max(0, from); i < endLen && i < chat.length; i++) if (inPrompt(chat[i])) added += await messageTokens(chat[i]);
    return Math.max(0, added - (m.type === 'continue' ? m.partialTokens : 0));
}

/** Unexplained growth from `prev` to `measure`, both full sends in the same chat with nothing dropped or summarized between. */
async function recordPromptGrowth(prev, measure, chat) {
    if (promptGrowth.chatId !== measure.chatId) promptGrowth = { chatId: measure.chatId, recent: [] };
    if (!prev || !prev.counted || prev.stale || prev.chatId !== measure.chatId) return;
    if (measure.type !== 'normal' || prev.dropped > 0 || measure.dropped > 0) return;
    if (prev.type === 'impersonate' || measure.chatLen <= prev.chatLen - 1) return;
    const added = await addedSinceMeasure(prev, chat, measure.chatLen);
    const growth = Math.max(0, measure.tokens - (prev.tokens + added));
    promptGrowth.recent.push(growth);
    if (promptGrowth.recent.length > TUNING.growthHistoryLength) promptGrowth.recent.shift();
    if (growth > 0) log(`Prompt grew ${growth} tokens beyond the new messages (World Info, author's note, ...)`);
}

async function predictContext(chat) {
    const budget = getPromptBudget();
    const m = promptMeasure;
    if (!budget || !m || m.chatId !== currentChatId() || m.stale) return null;
    if (!m.counted) await m.ready;   // a reply can arrive while its prompt is still being counted
    const added = await addedSinceMeasure(m, chat, chat.length);
    let userEst = 0, seen = 0;
    for (let i = chat.length - 1; i >= 0 && seen < TUNING.recentUserMessages; i--) {
        if (chat[i]?.is_user && inPrompt(chat[i])) { userEst = Math.max(userEst, await messageTokens(chat[i])); seen++; }
    }
    userEst = Math.max(userEst, TUNING.minUserMessageTokens);
    const slack = Math.ceil(budget.budget * TUNING.contextSlackRatio);
    const growth = promptGrowth.chatId === m.chatId && promptGrowth.recent.length ? Math.max(...promptGrowth.recent) : 0;
    const next = m.tokens + added + userEst + slack + growth;
    return { ...budget, last: m.tokens, next, growth, free: budget.budget - m.tokens, willOverflow: next > budget.budget || m.dropped > 0, dropped: m.dropped };
}

/** Summarizing changed the prompt, so the last measurement no longer predicts the next one. */
function markPromptMeasureStale() {
    if (promptMeasure) promptMeasure.stale = true;
}

/**
 * Decide whether to summarize now and how many visible assistant turns to
 * keep. `burst` means summarize all the way down in one go.
 */
async function evaluatePacing(chat, visibleTurns) {
    const s = getSettings();
    const mode = effectiveTriggerMode();
    if (mode === TRIGGER.TURNS) return { mode, due: visibleTurns.length > s.verbatimTurns, keep: s.verbatimTurns };

    const chatId = currentChatId();
    if (drainTarget?.chatId === chatId && visibleTurns.length > drainTarget.keep) {
        return { mode, due: true, keep: drainTarget.keep, burst: true, backlog: false };
    }
    drainTarget = null;

    let fire = false, dropped = 0, ctxInfo = null;
    if (mode === TRIGGER.TOKENS) {
        fire = (await tailTokens(chat)) > (Number(s.verbatimTokens) || 0) + (Number(s.tokenAllowance) || 0);
    } else {
        ctxInfo = await predictContext(chat);
        if (ctxInfo) { fire = ctxInfo.willOverflow; dropped = ctxInfo.dropped; }
    }
    if (!fire) return { mode, due: false, keep: visibleTurns.length };

    const keep = mode === TRIGGER.CONTEXT_FULL
        ? s.verbatimTurns
        : (await turnsToKeepForTokens(chat, visibleTurns, Number(s.verbatimTokens) || 0)).keep;
    if (visibleTurns.length <= keep) {
        if (ctxInfo && contextFullWarnedFor !== chatId) {
            contextFullWarnedFor = chatId;
            routineToast('warning',
                `The prompt is nearly full (${ctxInfo.last.toLocaleString()} of ${ctxInfo.budget.toLocaleString()} tokens) even with only your verbatim turns left, so SillyTavern will start dropping turns. Keep fewer verbatim ${mode === TRIGGER.CONTEXT_FULL ? 'turns' : 'tokens'}, or raise Context Size.`,
                TOAST_TITLE, { timeOut: TUNING.toastExtended });
        }
        return { mode, due: false, keep };
    }
    drainTarget = { chatId, keep };
    const backlogMessages = TUNING.messagesPerTurn * s.turnsPerSummary * TUNING.backlogMultiplier;
    return { mode, due: true, keep, burst: true, backlog: dropped > backlogMessages };
}

/** Turns to keep for Force Summarize: the mode's own target, whether or not it's due. */
async function forceKeepTarget(chat, visibleTurns) {
    const s = getSettings();
    const mode = effectiveTriggerMode();
    if (mode === TRIGGER.CONTEXT_FULL_TOKENS || mode === TRIGGER.TOKENS) {
        return (await turnsToKeepForTokens(chat, visibleTurns, Number(s.verbatimTokens) || 0)).keep;
    }
    return s.verbatimTurns;
}

/** Summarize down to `keep` visible turns, stopping if SillyTavern starts generating. */
async function drainTo(keep) {
    const { chat } = SillyTavern.getContext();
    let visible = getAssistantTurns(chat).filter(t => isLiveTurn(chat, t.index));
    const total = visible.length - keep;
    if (total <= 0) { drainTarget = null; return; }
    const why = effectiveTriggerMode() === TRIGGER.TOKENS ? 'Unsummarized history passed your limit' : 'Context nearly full';
    routineToast('info', `${why} — summarizing ${total} turn${total === 1 ? '' : 's'}…`, TOAST_TITLE, { timeOut: TUNING.toastLong, progressBar: true });
    const stopAtStart = stopCount;
    while (visible.length > keep) {
        if (stopCount !== stopAtStart) { drainTarget = null; return; }
        if (isGenerationBusy()) { log('Generation started; pausing until the next reply.'); return; }
        const ok = await summarizeOneBatch(visible, { silent: true, maxTurns: visible.length - keep });
        if (!ok) return;
        markPromptMeasureStale();
        visible = getAssistantTurns(chat).filter(t => isLiveTurn(chat, t.index));
    }
    drainTarget = null;
    log(`Summarized down to ${visible.length} verbatim turns.`);
}

/** One line describing pacing for the Pacing section and the summary-input preview. */
async function pacingStatus() {
    const s = getSettings();
    const mode = effectiveTriggerMode();
    const { chat } = SillyTavern.getContext();
    if (!chat?.length) return '';
    if (mode === TRIGGER.TURNS) return '';
    if (mode === TRIGGER.TOKENS) {
        const tail = await tailTokens(chat);
        const at = (Number(s.verbatimTokens) || 0) + (Number(s.tokenAllowance) || 0);
        return `Unsummarized history: ~${tail.toLocaleString()} tokens · summarizes past ${at.toLocaleString()}, down to ${Number(s.verbatimTokens).toLocaleString()}`;
    }
    const budget = getPromptBudget();
    const m = promptMeasure;
    if (!budget) return 'Context size unknown.';
    if (!m || m.chatId !== currentChatId()) return `Budget ${budget.budget.toLocaleString()} tokens (Context Size ${budget.max.toLocaleString()} − Response ${budget.response.toLocaleString()}) · measured on the next reply`;
    if (!m.counted) return 'Measuring the last prompt…';
    const pct = Math.round((m.tokens / Math.max(1, budget.budget)) * 100);
    const growth = promptGrowth.chatId === m.chatId && promptGrowth.recent.length ? Math.max(...promptGrowth.recent) : 0;
    return `Last prompt: ~${m.tokens.toLocaleString()} / ${budget.budget.toLocaleString()} tokens (${pct}%)${m.stale ? ', before the last summary' : ''}`
        + ` · summarizes when the next turn wouldn't fit${growth > budget.budget * TUNING.contextSlackRatio ? ` (keeping ~${growth.toLocaleString()} free for prompt growth outside the chat)` : ''}${m.dropped ? ` · SillyTavern dropped ${m.dropped} message${m.dropped === 1 ? '' : 's'}` : ''}`;
}

function updateContextReadout() {
    pacingStatus().then(t => {
        $('#sc_context_readout').text(t).toggle(!!t);
    }).catch(() => {});
}

function refreshPacingModeUI() {
    const m = triggerMode();
    $('#sc_trigger_mode').val(m);
    $('#sc_row_verbatim_turns').toggle(m === TRIGGER.TURNS || m === TRIGGER.CONTEXT_FULL);
    $('#sc_row_verbatim_tokens').toggle(m === TRIGGER.CONTEXT_FULL_TOKENS || m === TRIGGER.TOKENS);
    $('#sc_row_token_allowance').toggle(m === TRIGGER.TOKENS);
    updateContextReadout();
}

// ─── Core: Summarize Oldest Verbatim Turns ──────────────────────────

async function maybeSummarizeTurns() {
    const s = getSettings();
    if (!s.enabled) return;
    if (s.pauseSummarization) return;
    if (isSummarizing) return;

    const { chat } = SillyTavern.getContext();
    const store = getChatStore();

    const allAssistantTurns = getAssistantTurns(chat);
    const visibleTurns = allAssistantTurns.filter(t => isLiveTurn(chat, t.index));

    const pace = await evaluatePacing(chat, visibleTurns);
    const keep = pace.keep;
    log(`Visible assistant turns: ${visibleTurns.length}, keep: ${keep} (${pace.mode}${pace.due ? ', due' : ''})`);

    if (!pace.due || visibleTurns.length <= keep) return;

    const overflow = visibleTurns.length - keep;

    // ─── Backlog detection ───────────────────────────────────────
    // Token modes summarize in bursts by design; only ask when the chat
    // already had turns falling out of the prompt (an old backlog).
    const backlogThreshold = s.turnsPerSummary * TUNING.backlogMultiplier;
    const askAboutBacklog = pace.burst ? pace.backlog : overflow > backlogThreshold;

    if (askAboutBacklog && !catchupDismissed) {
        log(`Large backlog detected: ${overflow} turns over limit`);

        const batchesNeeded = Math.ceil(overflow / s.turnsPerSummary);
        const choice = await showCatchupDialog(overflow, batchesNeeded);

        if (choice === 'skip') {
            const cutoff = visibleTurns[visibleTurns.length - keep - 1];
            if (cutoff) {
                store.summarizedUpTo = cutoff.index;
                log(`Skipped backlog. summarizedUpTo set to ${store.summarizedUpTo}`);
            }
            catchupDismissed = true;
            drainTarget = null;
            await saveChatStore();
            return;
        } else if (choice === 'catchup') {
            await runCatchup(visibleTurns, overflow, keep);
            if (pace.burst) { drainTarget = null; markPromptMeasureStale(); }
            return;
        } else if (choice === 'partial') {
            await summarizeOneBatch(visibleTurns);
            return;
        }
        return;
    }

    if (pace.burst) {
        await drainTo(keep);
        return;
    }

    // ─── Normal operation: single batch ──────────────────────────
    const success = await summarizeOneBatch(visibleTurns);

    if (!success) {
        log('Batch failed, stopping summarization cycle to avoid retry loop.');
        return;
    }

    const remaining = getAssistantTurns(chat).filter(t => isLiveTurn(chat, t.index));
    if (remaining.length > keep && remaining.length - keep <= backlogThreshold) {
        await maybeSummarizeTurns();
    }
}

// ─── Core: Single Batch Summarization ────────────────────────────────

async function summarizeOneBatch(visibleTurns, { silent = false, maxTurns = Infinity } = {}) {
    trace('>>> ENTERING summarizeOneBatch');
    trace('  visibleTurns:', visibleTurns?.length ?? 'UNDEFINED');

    const s = getSettings();
    const { chat } = SillyTavern.getContext();
    const store = getChatStore();

    // ─── FIX: Filter out turns that are at or before summarizedUpTo ───
    const eligibleTurns = visibleTurns.filter(t => t.index > store.summarizedUpTo);
    trace('  eligibleTurns after filtering:', eligibleTurns.length);

    if (eligibleTurns.length === 0) {
        log('All visible turns are already summarized — repairing ghosting...');
        const turnsToGhost = visibleTurns.filter(t => t.index <= store.summarizedUpTo);
        for (const t of turnsToGhost) {
            await ghostMessage(t.index);
        }
        await saveChatStore();
        trace('<<< EXITING summarizeOneBatch - REPAIRED GHOSTING');
        return false;
    }

    const batchSize = Math.min(s.turnsPerSummary, eligibleTurns.length, Math.max(1, maxTurns));
    const batch = eligibleTurns.slice(0, batchSize);

    if (batch.length === 0) {
        trace('<<< EXITING summarizeOneBatch - EMPTY BATCH');
        return false;
    }

    isSummarizing = true;

    try {
        const startIdx = batch[0].index;
        const endIdx = batch[batch.length - 1].index;
        trace('  startIdx:', startIdx, 'endIdx:', endIdx);
        trace('  store.summarizedUpTo:', store.summarizedUpTo);

        log(`Summarizing ${batch.length} assistant turns (indices ${startIdx}–${endIdx})`);

        if (!store.layers[0]) store.layers[0] = [];
        const passageStart = store.summarizedUpTo < 0 ? 0 : store.summarizedUpTo + 1;

        // ─── SANITY CHECK ───
        if (passageStart > endIdx) {
            log(`ERROR: passageStart (${passageStart}) > endIdx (${endIdx}). Batch already summarized?`);
            trace('<<< EXITING summarizeOneBatch - PASSAGE START GREATER THAN END');
            return false;
        }

        const storyTxt = buildPassageFromRange(chat, passageStart, endIdx);
        trace('  storyTxt length:', storyTxt?.length ?? 'UNDEFINED');
        if (!storyTxt.trim()) {
            trace('<<< EXITING summarizeOneBatch - EMPTY PASSAGE');
            // --- FIX: Advance pointer and save so it doesn't try this empty batch again next turn ---
            store.summarizedUpTo = Math.max(store.summarizedUpTo, endIdx);
            await saveChatStore();
            return true; // Return true so it doesn't think the cycle crashed
        }

        const contextStr = withPinnedContext(buildFullContext(0), chat, endIdx);

        if (!silent) routineToast('info', `Summarizing ${batch.length} turn${batch.length > 1 ? 's' : ''}…`, TOAST_TITLE, {
            timeOut: TUNING.toastMedium,
            progressBar: true,
        });

        const summary = await callSummarizer(storyTxt, contextStr);
        trace('  summary length:', summary?.length ?? 'UNDEFINED');

        if (!summary) {
            log('Summarization failed for batch, leaving turns intact for next attempt.');
            trace('<<< EXITING summarizeOneBatch - EMPTY SUMMARY');
            return false;
        }

        store.layers[0].push({
            id: newSnippetId(),
            text: summary,
            turnRange: [passageStart, endIdx],
            span: [passageStart, endIdx],
            sourceHash: rangeFingerprint(chat, passageStart, endIdx),
            timestamp: Date.now(),
        });

        store.summarizedUpTo = Math.max(store.summarizedUpTo, endIdx);
        await ghostMessagesUpTo(endIdx, passageStart);

        log(`Layer 0 now has ${store.layers[0].length} snippets`);

        await maybePromoteLayer(0);
        await saveChatStore();

        try {
            const ctx = SillyTavern.getContext();
            if (ctx.saveChat) await ctx.saveChat();
        } catch (e) {
            log('Could not save chat:', e);
        }

        routineToast('success', `Summary saved (Layer 0: ${store.layers[0].length} snippets)`, TOAST_TITLE, { timeOut: TUNING.toastDefault });
        trace('<<< EXITING summarizeOneBatch - SUCCESS');
        return true;

    } finally {
        isSummarizing = false;
    }
}

// ─── Core: Inner Batch for Catchup ───────────────────────────────────

async function summarizeOneBatchFromTurns(visibleTurns, maxTurns = Infinity) {
    trace('>>> ENTERING summarizeOneBatchFromTurns');
    trace('  visibleTurns:', visibleTurns?.length ?? 'UNDEFINED');

    const s = getSettings();
    const { chat } = SillyTavern.getContext();
    const store = getChatStore();

    // ─── FIX: Filter out turns that are at or before summarizedUpTo ───
    const eligibleTurns = visibleTurns.filter(t => t.index > store.summarizedUpTo);
    trace('  eligibleTurns after filtering:', eligibleTurns.length);

    if (eligibleTurns.length === 0) {
        log('All visible turns are already summarized — repairing ghosting...');
        const turnsToGhost = visibleTurns.filter(t => t.index <= store.summarizedUpTo);
        for (const t of turnsToGhost) {
            await ghostMessage(t.index);
        }
        await saveChatStore();
        trace('<<< EXITING summarizeOneBatchFromTurns - REPAIRED GHOSTING');
        return false;
    }

    const batchSize = Math.min(s.turnsPerSummary, eligibleTurns.length, Math.max(1, maxTurns));
    const batch = eligibleTurns.slice(0, batchSize);

    trace('  batchSize:', batchSize);
    trace('  batch prepared:', batch.length);

    if (batch.length === 0) {
        trace('<<< EXITING summarizeOneBatchFromTurns - EMPTY BATCH');
        return false;
    }

    const startIdx = batch[0].index;
    const endIdx = batch[batch.length - 1].index;

    trace('  startIdx:', startIdx, 'endIdx:', endIdx);
    trace('  store.summarizedUpTo:', store.summarizedUpTo);

    if (!store.layers[0]) store.layers[0] = [];

    // ─── Start from the message AFTER the last summarized one ───
    const passageStart = store.summarizedUpTo < 0 ? 0 : store.summarizedUpTo + 1;

    trace('  passageStart:', passageStart, 'endIdx:', endIdx);

    // ─── SANITY CHECK: passageStart should always be <= endIdx ───
    if (passageStart > endIdx) {
        trace('  CRITICAL: passageStart > endIdx! This should never happen.');
        trace('  This likely means the batch was already summarized.');
        trace('<<< EXITING - passageStart > endIdx');
        return BATCH_EMPTY_SKIP;
    }

    trace('  About to call buildPassageFromRange...');

    try {
        const storyTxt = buildPassageFromRange(chat, passageStart, endIdx);
        trace('  buildPassageFromRange returned, length:', storyTxt?.length ?? 'UNDEFINED');

        if (!storyTxt.trim()) {
            trace('  <<< EXITING - storyTxt is empty after trim');
            trace('  This suggests all messages in range [' + passageStart + ', ' + endIdx + '] are hidden or empty');

            // --- FIX: Advance pointer so we don't get stuck on these empty indexes ---
            store.summarizedUpTo = Math.max(store.summarizedUpTo, endIdx);
            await saveChatStore();

            return BATCH_EMPTY_SKIP;
        }

        trace('  About to call buildFullContext...');
        const contextStr = withPinnedContext(buildFullContext(0), chat, endIdx);
        trace('  buildFullContext returned, length:', contextStr?.length ?? 'UNDEFINED');

        trace('  About to call callSummarizer...');
        const summary = await callSummarizer(storyTxt, contextStr);
        trace('  callSummarizer returned, length:', summary?.length ?? 'UNDEFINED');

        if (!summary) {
            log('Summarization failed for batch, leaving turns intact for next attempt.');
            trace('  <<< EXITING - summary is empty');
            return false;
        }

        store.layers[0].push({
            id: newSnippetId(),
            text: summary,
            turnRange: [passageStart, endIdx],
            span: [passageStart, endIdx],
            sourceHash: rangeFingerprint(chat, passageStart, endIdx),
            timestamp: Date.now(),
        });

        store.summarizedUpTo = Math.max(store.summarizedUpTo, endIdx);
        trace('  Updated store.summarizedUpTo to:', store.summarizedUpTo);

        await saveChatStore();
        await ghostMessagesUpTo(endIdx, passageStart);
        await maybePromoteLayer(0);
        await saveChatStore();

        try {
            const ctx = SillyTavern.getContext();
            if (ctx.saveChat) await ctx.saveChat();
        } catch (e) {
            log('Could not save chat:', e);
        }

        trace('<<< EXITING summarizeOneBatchFromTurns - SUCCESS');
        return true;

    } catch (err) {
        trace('  CAUGHT EXCEPTION:', {
            name: err?.name,
            message: err?.message,
            stack: err?.stack?.substring?.(0, 200),
        });
        console.error(LOG_PREFIX, 'summarizeOneBatchFromTurns exception:', err);
        trace('<<< EXITING summarizeOneBatchFromTurns - EXCEPTION');
        return false;
    }
}

// ─── Core: Catchup Processing ────────────────────────────────────────

async function runCatchup(visibleTurns, overflow, keep = getSettings().verbatimTurns) {

    trace('>>> ENTERING runCatchup');
    trace('  visibleTurns:', visibleTurns?.length ?? 'UNDEFINED');
    trace('  overflow:', overflow);

    const s = getSettings();
    const totalBatches = Math.ceil(overflow / s.turnsPerSummary);
    let completed = 0;
    let failed = 0;
    let cancelled = false;

    trace('  totalBatches calculated:', totalBatches);

    const progressToast = toastr.info(
        `Processing backlog: 0 / ${totalBatches} batches (0%)`,
        'Summaryception Catch-Up',
        {
            timeOut: 0,
            extendedTimeOut: 0,
            tapToDismiss: false,
            closeButton: true,
            onCloseClick: () => {
                cancelled = true;
                abortSummarization();
            },
        }
    );

    isSummarizing = true;

    try {
        let consecutiveFailures = 0;

        const stopAtStart = stopCount;
        while (!cancelled) {
            trace(`  Loop iteration - completed: ${completed}, failed: ${failed}`);
            if (stopCount !== stopAtStart) { cancelled = true; break; }

            const { chat } = SillyTavern.getContext();
            const allAssistantTurns = getAssistantTurns(chat);
            const currentVisible = allAssistantTurns.filter(t => isLiveTurn(chat, t.index));

            trace(`  currentVisible turns: ${currentVisible.length}, verbatimTurns limit: ${s.verbatimTurns}`);

            if (currentVisible.length <= keep) {
                trace('  Visible turns now within limit, breaking');
                break;
            }

            trace('  About to call summarizeOneBatchFromTurns...');
            const result = await summarizeOneBatchFromTurns(currentVisible, currentVisible.length - keep);

            if (result === true) {
                trace('  >>> summarizeOneBatchFromTurns returned SUCCESS');
                completed++;
                consecutiveFailures = 0;
            } else if (result === BATCH_EMPTY_SKIP) {
                trace('  >>> summarizeOneBatchFromTurns returned EMPTY_SKIP (skipping empty system/hidden cards)');
                consecutiveFailures = 0;
            } else {
                trace('  >>> summarizeOneBatchFromTurns returned FAILURE');
                failed++;
                consecutiveFailures++;

                // A timed-out Default/Ollama request may still be running; another batch would queue behind it.
                if (lastSummarizerFailure instanceof SummarizerTimeout && !lastSummarizerFailure.retryable) {
                    trace('  Uncancellable timeout, stopping catch-up');
                    break;
                }

                if (consecutiveFailures >= TUNING.consecutiveFailureLimit) {
                    toastr.error(
                        `${TUNING.consecutiveFailureLimit} consecutive failures — API may be down. Pausing catch-up. Progress saved; will resume on next message.`,
                        TOAST_TITLE,
                        { timeOut: TUNING.toastError }
                    );
                    trace(`  ${TUNING.consecutiveFailureLimit} consecutive failures, breaking`);
                    break;
                }
            }

            const pct = Math.round((completed / totalBatches) * 100);
            const failStr = failed > 0 ? ` | ${failed} failed` : '';
            $(progressToast).find('.toast-message').text(
                `Processing: ${completed} / ${totalBatches} batches (${pct}%)${failStr}\nClick ✕ to pause`
            );

            await new Promise(r => setTimeout(r, TUNING.catchupInterBatchDelay));
        }

        toastr.clear(progressToast);

        if (cancelled) {
            toastr.warning(
                `Catch-up paused at ${completed}/${totalBatches}. Progress saved — will continue on next message.`,
                TOAST_TITLE,
                { timeOut: TUNING.toastLonger }
            );
        } else if (failed === 0) {
            toastr.success(
                `Catch-up complete! ${completed} batches processed.`,
                TOAST_TITLE,
                { timeOut: TUNING.toastLong }
            );
        } else {
            toastr.warning(
                `Catch-up finished. ${completed} succeeded, ${failed} failed (will retry on next trigger).`,
                TOAST_TITLE,
                { timeOut: TUNING.toastExtended }
            );
        }

        updateUI();

    } finally {
        isSummarizing = false;
    }
}

// ─── Catch-Up Dialog ─────────────────────────────────────────────────

async function showCatchupDialog(overflowCount, estimatedCalls) {
    return new Promise((resolve) => {
        const s = getSettings();

        const overlay = document.createElement('div');
        overlay.className = 'sc-catchup-overlay';
        overlay.innerHTML = `
        <div class="sc-catchup-modal">
        <h3>🧠 Summaryception — Backlog Detected</h3>
        <div class="sc-catchup-dialog">
        <p>Summaryception detected <strong>${overflowCount} unsummarized turns</strong>
        in this chat (beyond your ${s.verbatimTurns} verbatim limit).</p>
        <p>This will require approximately <strong>${estimatedCalls} summarizer calls</strong> to process.</p>
        <hr>
        <div class="sc-catchup-options">
        <button id="sc_catchup_full" class="menu_button">
        <i class="fa-solid fa-forward-fast"></i>
        <div class="sc-btn-text">
        <span class="sc-btn-label">Process Entire Backlog</span>
        <span class="sc-btn-desc">Summarize all ${overflowCount} turns — cancelable at any time</span>
        </div>
        </button>
        <button id="sc_catchup_skip" class="menu_button">
        <i class="fa-solid fa-forward-step"></i>
        <div class="sc-btn-text">
        <span class="sc-btn-label">Skip Backlog</span>
        <span class="sc-btn-desc">Ignore old turns, only summarize new ones going forward</span>
        </div>
        </button>
        <button id="sc_catchup_partial" class="menu_button">
        <i class="fa-solid fa-play"></i>
        <div class="sc-btn-text">
        <span class="sc-btn-label">Just One Batch</span>
        <span class="sc-btn-desc">Summarize ${s.turnsPerSummary} turns now, deal with the rest later</span>
        </div>
        </button>
        </div>
        </div>
        </div>
        `;
        document.body.appendChild(overlay);

        overlay.querySelector('#sc_catchup_full').addEventListener('click', () => {
            overlay.remove();
            resolve('catchup');
        });
        overlay.querySelector('#sc_catchup_skip').addEventListener('click', () => {
            overlay.remove();
            resolve('skip');
        });
        overlay.querySelector('#sc_catchup_partial').addEventListener('click', () => {
            overlay.remove();
            resolve('partial');
        });
    });
}

// ─── Core: Layer Promotion ("ception") ──────────────────────────────

async function maybePromoteLayer(layerIndex) {
    const s = getSettings();
    const store = getChatStore();

    if (layerIndex >= s.maxLayers - 1) {
        log(`Max layer depth (${s.maxLayers}) reached.`);
        return;
    }

    const layer = store.layers[layerIndex];
    if (!layer || layer.length <= s.snippetsPerLayer) return;

    log(`Layer ${layerIndex}: ${layer.length} snippets > limit ${s.snippetsPerLayer} → promoting`);

    if (!store.layers[layerIndex + 1]) store.layers[layerIndex + 1] = [];
    const destLayer = store.layers[layerIndex + 1];

    if (destLayer.length === 0) {
        const seed = layer.shift();
        if (!seed.id) seed.id = newSnippetId();
        seed.promoted = true;
        seed.seedFromLayer = layerIndex;
        destLayer.push(seed);

        log(`Seeded Layer ${layerIndex + 1} with oldest snippet from Layer ${layerIndex} (no LLM call)`);

        routineToast('info',
            `Seeded Layer ${layerIndex + 1} from Layer ${layerIndex} (free promotion)`,
            TOAST_TITLE,
            { timeOut: TUNING.toastDefault }
        );

        if (layer.length > s.snippetsPerLayer) {
            await maybePromoteLayer(layerIndex);
        }
        if (destLayer.length > s.snippetsPerLayer) {
            await maybePromoteLayer(layerIndex + 1);
        }
        return;
    }

    const toMerge = layer.splice(0, s.snippetsPerPromotion);
    const storyTxt = toMerge.map(sn => sn.text).join(' ');
    const contextStr = buildFullContext(layerIndex + 1);

    routineToast('info',
        `Promoting ${toMerge.length} snippets: Layer ${layerIndex} → Layer ${layerIndex + 1}`,
        TOAST_TITLE,
        { timeOut: TUNING.toastMedium, progressBar: true }
    );

    const metaSummary = await callSummarizer(storyTxt, contextStr, layerPromptFor(layerIndex + 1));
    if (!metaSummary) {
        layer.unshift(...toMerge);
        return;
    }

    // Keep the merged snippets in the archive so this one can be regenerated
    // from them, or deleted with them put back.
    const sources = [];
    let lo = Infinity, hi = -Infinity;
    for (const child of toMerge) {
        if (!child.id) child.id = newSnippetId();
        child.layer = layerIndex;
        store.archive[child.id] = child;
        sources.push(child.id);
        const sp = spanOf(child);
        if (sp) { lo = Math.min(lo, sp[0]); hi = Math.max(hi, sp[1]); }
    }

    destLayer.push({
        id: newSnippetId(),
        text: metaSummary,
        fromLayer: layerIndex,
        mergedCount: toMerge.length,
        sources,
        span: lo <= hi ? [lo, hi] : null,
        timestamp: Date.now(),
    });

    log(`Layer ${layerIndex + 1} now has ${destLayer.length} snippets`);

    if (layer.length > s.snippetsPerLayer) {
        await maybePromoteLayer(layerIndex);
    }
    if (destLayer.length > s.snippetsPerLayer) {
        await maybePromoteLayer(layerIndex + 1);
    }
}

// ─── Core: Assemble Full Summary Block ──────────────────────────────

function assembleSummaryBlock() {
    const s = getSettings();
    const store = getChatStore();

    if (!store.layers || store.layers.every(l => !l || l.length === 0)) return '';

    // Deepest (oldest) first, as before; ordered by coverage so snippets put
    // back by un-merging still read chronologically.
    const snippets = orderedActiveSnippets(store).map(sn => sn.text);

    if (snippets.length === 0) return '';

    return s.injectionTemplate.replace('{{summary}}', snippets.map((text, i) => `  ${i + 1}. ${text}`).join('\n'));
}

// ─── Injection via setExtensionPrompt ────────────────────────────────

// SillyTavern's extension_prompt_types / extension_prompt_roles values.
const INJECTION_POSITIONS = Object.freeze({
    after_main:  0,   // IN_PROMPT — after the main prompt / story string
    in_chat:     1,   // IN_CHAT — inside the chat history at a depth
    chat_top:    1,   // IN_CHAT at TUNING.injectionTopDepth — before the oldest message sent
    before_main: 2,   // BEFORE_PROMPT — before the main prompt
});

const INJECTION_ROLES = Object.freeze({
    system:    0,
    user:      1,
    assistant: 2,
});

/** Resolve the user's placement settings into setExtensionPrompt arguments. */
function getInjectionPlacement() {
    const s = getSettings();
    const position = INJECTION_POSITIONS[s.injectionPosition] ?? INJECTION_POSITIONS[defaultSettings.injectionPosition];
    const rawDepth = parseInt(s.injectionDepth, 10);
    const depth = s.injectionPosition === 'chat_top'
        ? TUNING.injectionTopDepth
        : Number.isFinite(rawDepth)
            ? Math.min(Math.max(rawDepth, 0), TUNING.injectionDepthMax)
            : defaultSettings.injectionDepth;
    const role = INJECTION_ROLES[s.injectionRole] ?? INJECTION_ROLES[defaultSettings.injectionRole];
    const scan = !!s.injectionScan;
    return { position, depth, role, scan };
}

let _lastInjected = '';
let _lastPlacementKey = '';

function updateInjection() {
    try {
        const { setExtensionPrompt } = SillyTavern.getContext();
        const s = getSettings();
        const { position, depth, role, scan } = getInjectionPlacement();
        const placementKey = `${position}|${depth}|${role}|${scan}`;

        if (!s.enabled) {
            if (_lastInjected !== '') {
                setExtensionPrompt(MODULE_NAME, '', position, depth, scan, role);
                _lastInjected = '';
            }
            return;
        }

        // In a message instead (the interceptor puts it there): leave the regular slot empty.
        const inMessage = memoryPlacedInMessage();
        const summaryBlock = inMessage ? '' : (assembleSummaryBlock() || '');
        const key = `${placementKey}|${inMessage || ''}`;
        if (summaryBlock === _lastInjected && key === _lastPlacementKey) return;

        setExtensionPrompt(MODULE_NAME, summaryBlock, position, depth, scan, role);
        _lastInjected = summaryBlock;
        _lastPlacementKey = key;

        log(inMessage
            ? `Injection: memory placed ${inMessage === 'macro' ? `at ${MEMORY_MACRO} in the chat` : 'after pinned messages'}`
            : `Injection updated: ${summaryBlock.length} chars (position=${s.injectionPosition}, depth=${depth}, role=${s.injectionRole}, scan=${scan})`);
    } catch (e) {
        log('updateInjection error:', e);
    }
}

// ─── Generation Interceptor ──────────────────────────────────────────

/**
 * Whether the memory goes into a chat message rather than SillyTavern's
 * injection slot: 'macro' when a visible message holds {{summaryception}},
 * 'afterPinned' for Top of chat history with Place After Pinned Messages,
 * else null.
 */
function memoryPlacedInMessage() {
    const s = getSettings();
    if (!s.enabled) return null;
    if (memoryMacroInChat(SillyTavern.getContext().chat)) return 'macro';
    if (s.injectionPosition === 'chat_top' && s.memoryAfterPinned) return 'afterPinned';
    return null;
}

/**
 * Map each prompt message (SillyTavern's shallow copies, in chat order, some
 * left out) back to its index in the chat, by speaker and send time.
 */
function promptIndices(promptChat, chat) {
    const out = [];
    let j = 0;
    for (const p of promptChat) {
        while (j < chat.length && !(chat[j].send_date === p.send_date && !!chat[j].is_user === !!p.is_user && chat[j].name === p.name)) j++;
        out.push(j < chat.length ? j++ : -1);
    }
    return out;
}

/** Fill {{summaryception}} in the first prompt message holding it; drop it from any others. */
function fillMemoryMacro(promptChat, block) {
    let placed = false;
    for (let i = 0; i < promptChat.length; i++) {
        const m = promptChat[i];
        if (!hasMemoryMacro(m)) continue;
        const text = placed ? stripMemoryMacro(m.mes) : m.mes.replace(MEMORY_MACRO_RE, () => block.trim()).replace(MEMORY_MACRO_RE_ALL, '');
        placed = true;
        if (text.trim()) promptChat[i] = { ...m, mes: text };
        else { promptChat.splice(i, 1); i--; }   // the macro alone, and no memory yet
    }
}

/**
 * Put the memory right before the first unsummarized message, i.e. after the
 * summarized range's pinned messages: pinned turns, then the summary of what
 * surrounded them, then the recent turns. Its place only moves when more is
 * summarized, so prompt caching keeps working. Sent as a narrator message
 * (a system message in Chat Completion, no name prefix in Text Completion).
 */
function insertMemoryAfterPinned(promptChat, block) {
    const { chat } = SillyTavern.getContext();
    const upTo = getChatStore().summarizedUpTo;
    if (!block || upTo < 0 || !promptChat.length) return;
    const idx = promptIndices(promptChat, chat);
    let at = idx.findIndex(i => i > upTo);
    if (at < 0) at = promptChat.length;
    at = Math.min(at, promptChat.length - 1);   // never last: a Continue would continue it
    promptChat.splice(Math.max(0, at), 0, {
        name: TOAST_TITLE,
        is_user: false,
        is_system: false,
        send_date: '',
        mes: block.trim(),
        extra: { type: 'narrator', sc_memory: true },
    });
}

/**
 * Registered in manifest.json as `generate_interceptor`. SillyTavern calls it with
 * the chat array it is about to build the prompt from (shallow copies; hidden
 * messages already removed), for real generations only, not dry runs. With
 * Disable Message Hiding on, summarized messages are not hidden, so drop them
 * here: the summary block already stands in for them. It also places the
 * memory in a message ({{summaryception}}, or after pinned messages).
 * Changing this array does not change the chat itself.
 *
 * @param {object[]} chat - Messages for this generation; modified in place
 */
globalThis.summaryceptionGenerateInterceptor = function (chat) {
    const s = getSettings();
    if (!s.enabled) return;

    if (s.disableGhosting) {
        let removed = 0;
        for (let i = chat.length - 1; i >= 0; i--) {
            if (chat[i]?.extra?.sc_ghosted) {
                chat.splice(i, 1);
                removed++;
            }
        }
        if (removed > 0) log(`Interceptor: left ${removed} summarized messages out of the prompt (hiding disabled)`);
    }

    try {
        const where = memoryPlacedInMessage();
        if (!where) return;
        updateInjection();   // keep the regular slot empty for this generation
        const block = assembleSummaryBlock() || '';
        if (where === 'macro') fillMemoryMacro(chat, block);
        else insertMemoryAfterPinned(chat, block);
    } catch (e) {
        log('Interceptor: placing the memory failed:', e);
    }
};

// ─── Event Handlers ──────────────────────────────────────────────────

/**
 * True while SillyTavern is generating: its Stop button is shown for every
 * normal, continue, swipe and group generation, and a stream may still be open.
 * (MESSAGE_RECEIVED also fires mid-generation: before tool-call follow-ups,
 * before auto-continue, and between group members.)
 */
function isGenerationBusy() {
    const ctx = SillyTavern.getContext();
    if (ctx.streamingProcessor && !ctx.streamingProcessor.isFinished) return true;
    const stop = document.getElementById('mes_stop');
    return !!stop && getComputedStyle(stop).display !== 'none';
}

let summarizeTimer = null;

/**
 * Run a summarization pass once the user's delay has passed and SillyTavern
 * has been idle for a moment, so it never competes with a reply (#37).
 * Repeated calls restart the wait.
 */
function scheduleSummarization() {
    clearTimeout(summarizeTimer);
    const delayMs = Math.max(TUNING.messageReceivedDelay, (Number(getSettings().summarizeDelaySeconds) || 0) * 1000);
    let idleSince = null;

    const tick = async () => {
        summarizeTimer = null;
        if (!getSettings().enabled) return;
        if (isGenerationBusy()) {
            idleSince = null;
            summarizeTimer = setTimeout(tick, TUNING.generationIdlePoll);
            return;
        }
        idleSince = idleSince ?? Date.now();
        const settleLeft = TUNING.generationIdleSettle - (Date.now() - idleSince);
        if (settleLeft > 0) {
            summarizeTimer = setTimeout(tick, settleLeft);
            return;
        }
        await onChatMutated();   // catch any deletion we missed before summarizing
        await maybeSummarizeTurns();
        await resummarizeStaleSnippets();   // any left over from an earlier deletion
        snapshotChat();
        updateInjection();
        updateUI();
    };

    if (delayMs > TUNING.messageReceivedDelay) log(`Summarization check in ${delayMs / 1000}s`);
    summarizeTimer = setTimeout(tick, delayMs);
}

function onMessageReceived(messageIndex) {
    if (!getSettings().enabled) return;
    try {
        const { chat } = SillyTavern.getContext();
        const msg = chat[messageIndex];
        if (msg && !msg.is_user && !msg.is_system) {
            log('New assistant message at index', messageIndex);
            scheduleSummarization();
        }
    } catch (e) {
        log('onMessageReceived error:', e);
    }
}

function onChatChanged() {
    log('Chat changed.');
    catchupDismissed = false;
    setTimeout(async () => {
        await onChatMutated();   // same chat reloaded after an edit → remap; otherwise just snapshots
        await repairIfBranched();
        await onMessageEdited();   // edits made while away (or before 6.4: baseline only)
        refreshPinButtons();
        updateInjection();
        updateUI();
    }, TUNING.chatChangedDelay);
}

function onGenerationStarted() {
    updateInjection();
}

// ─── Slash Commands ──────────────────────────────────────────────────

function registerSlashCommands() {
    try {
        const ctx = SillyTavern.getContext();

        if (!ctx.SlashCommandParser?.addCommandObject || !ctx.SlashCommand) {
            log('SlashCommandParser not available, skipping command registration.');
            return;
        }

        const { SlashCommandParser, SlashCommand } = ctx;

        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'sc-status',
            callback: () => {
                const store = getChatStore();
                const lines = ['**Summaryception Status**'];
                lines.push(`Summarized up to index: ${store.summarizedUpTo}`);
                if (store.layers) {
                    for (let i = 0; i < store.layers.length; i++) {
                        const l = store.layers[i];
                        if (l && l.length > 0) {
                            lines.push(`Layer ${i}: ${l.length} snippets`);
                        }
                    }
                }
                return lines.join('\n');
            },
            helpString: 'Show Summaryception layer status',
        }));

        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'sc-clear',
            callback: async () => {
                await unghostAllMessages();

                const store = getChatStore();
                store.layers.length = 0;
                store.archive = {};
                store.summarizedUpTo = -1;
                store.ghostedIndices = [];

                const { chatMetadata } = SillyTavern.getContext();
                chatMetadata[MODULE_NAME] = store;

                await saveChatStore();
                try {
                    const ctx2 = SillyTavern.getContext();
                    if (ctx2.saveChat) await ctx2.saveChat();
                } catch (e) {
                    log('Could not save chat:', e);
                }
                updateInjection();
                updateUI();
                return 'Summaryception memory cleared and messages unghosted.';
            },
            helpString: 'Clear all Summaryception memory and unghost messages for this chat',
        }));

        const indexArg = ctx.SlashCommandArgument?.fromProps
            ? [ctx.SlashCommandArgument.fromProps({ description: 'message index (default: last message)', typeList: ['number'], isRequired: false })]
            : undefined;
        for (const [name, pinned] of [['sc-pin', true], ['sc-unpin', false]]) {
            SlashCommandParser.addCommandObject(SlashCommand.fromProps({
                name,
                callback: async (_args, value) => {
                    const { chat } = SillyTavern.getContext();
                    const idx = String(value ?? '').trim() === '' ? chat.length - 1 : Number(value);
                    if (!Number.isInteger(idx) || !chat[idx]) return `No message at index ${value}.`;
                    await setMessagePinned(idx, pinned);
                    return `Message ${idx} ${pinned ? 'pinned' : 'unpinned'}.`;
                },
                unnamedArgumentList: indexArg,
                helpString: pinned
                    ? 'Pin a message so Summaryception never hides it (it is still summarized with its neighbours)'
                    : 'Unpin a message; if it has already been summarized it is hidden again',
            }));
        }

        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'sc-preview',
            callback: () => {
                return assembleSummaryBlock() || '(No summaries yet)';
            },
            helpString: 'Preview the summary block that would be injected',
        }));
    } catch (e) {
        log('Could not register slash commands:', e);
    }
}

// ─── Settings UI ─────────────────────────────────────────────────────

function updateUI() {
    try {
        const s = getSettings();
        const store = getChatStore();

        $('#sc_enabled').prop('checked', s.enabled);
        $('#sc_pause_summarization').prop('checked', s.pauseSummarization);
        $('#sc_quiet_notifications').prop('checked', s.quietNotifications);
        $('#sc_disable_ghosting').prop('checked', s.disableGhosting);
        $('#sc_use_speaker_names').prop('checked', s.useSpeakerNames !== false);
        $('#sc_apply_regex').prop('checked', s.applyRegexToPassage !== false);
        refreshLayerPromptUI();
        $('#sc_verbatim_tokens').val(s.verbatimTokens);
        $('#sc_verbatim_tokens_val').text(Number(s.verbatimTokens).toLocaleString());
        $('#sc_token_allowance').val(s.tokenAllowance);
        $('#sc_token_allowance_val').text(Number(s.tokenAllowance).toLocaleString());
        refreshPacingModeUI();
        $('#sc_verbatim_turns').val(s.verbatimTurns);
        $('#sc_verbatim_turns_val').text(s.verbatimTurns);
        $('#sc_turns_per_summary').val(s.turnsPerSummary);
        $('#sc_summarize_delay').val(s.summarizeDelaySeconds);
        $('#sc_summarize_delay_val').text(formatDelay(s.summarizeDelaySeconds));
        $('#sc_turns_per_summary_val').text(s.turnsPerSummary);
        $('#sc_snippets_per_layer').val(s.snippetsPerLayer);
        $('#sc_snippets_per_layer_val').text(s.snippetsPerLayer);
        $('#sc_snippets_per_promotion').val(s.snippetsPerPromotion);
        $('#sc_snippets_per_promotion_val').text(s.snippetsPerPromotion);
        $('#sc_max_layers').val(s.maxLayers);
        $('#sc_max_layers_val').text(s.maxLayers);
        $('#sc_injection_template').val(s.injectionTemplate);
        $('#sc_summarizer_system_prompt').val(s.summarizerSystemPrompt);
        $('#sc_summarizer_user_prompt').val(s.summarizerUserPrompt);
        // ── Prompt preset sync: the dropdown shows Custom unless the text is a preset ──
        if (!(s.summarizerUserPrompt || '').trim()) {
            s.summarizerUserPrompt = defaultSettings.summarizerUserPrompt;
            $('#sc_summarizer_user_prompt').val(s.summarizerUserPrompt);
        }
        const shownPreset = presetForPrompt(s.summarizerUserPrompt, s.promptPreset);
        if (shownPreset !== s.promptPreset) {
            log(`Prompt preset: showing ${shownPreset} (saved as ${s.promptPreset}, text didn't match)`);
            s.promptPreset = shownPreset;
            if (shownPreset === 'custom') s.lastCustomPrompt = s.summarizerUserPrompt;
            saveSettings();
        }

        $('#sc_prompt_preset').val(s.promptPreset);
        $('#sc_debug_mode').prop('checked', s.debugMode);
        $('#sc_trace_mode').prop('checked', s.traceMode);
        $('#sc_injection_position').val(s.injectionPosition);
        $('#sc_injection_depth').val(s.injectionDepth);
        $('#sc_injection_role').val(s.injectionRole);
        $('#sc_injection_scan').prop('checked', s.injectionScan);
        $('#sc_memory_after_pinned').prop('checked', !!s.memoryAfterPinned);
        $('#sc_skip_pinned').prop('checked', !!s.skipPinnedInSummaries);
        updateInjectionPlacementUI();
        updateTraceAvailability();
        $('#sc_strip_patterns').val((s.stripPatterns || []).join('\n'));
        $('#sc_summarizer_response_length').val(s.summarizerResponseLength || 0);
        $('#sc_request_timeout').val(s.requestTimeoutSeconds ?? defaultSettings.requestTimeoutSeconds);
        $('#sc_request_timeout_val').text(formatDelay(s.requestTimeoutSeconds ?? defaultSettings.requestTimeoutSeconds));

        let ghostedCount = 0;
        try {
            const { chat } = SillyTavern.getContext();
            ghostedCount = chat.filter(m => m.extra?.sc_ghosted).length;
        } catch (e) { /* no chat loaded */ }

        let statsHtml = '';
        if (s.disableGhosting) {
            statsHtml += `<div class="sc-layer-stat">👻 <strong>${ghostedCount}</strong> messages ghosted (metadata only — not visually hidden)</div>`;
        } else {
            statsHtml += `<div class="sc-layer-stat">👻 <strong>${ghostedCount}</strong> messages ghosted (hidden from LLM, visible to you)</div>`;
        }
        if (store.layers) {
            for (let i = store.layers.length - 1; i >= 0; i--) {
                const layer = store.layers[i];
                if (layer && layer.length > 0) {
                    const label = i === 0 ? 'Layer 0 (turn summaries)' : `Layer ${i} (depth ${i} meta)`;
                    statsHtml += `<div class="sc-layer-stat">
                    <span class="sc-layer-label">${label}:</span>
                    <strong>${layer.length}</strong> / ${s.snippetsPerLayer} snippets
                    </div>`;
                }
            }
        }
        statsHtml += `<div class="sc-layer-stat sc-muted">Summarized up to chat index: ${store.summarizedUpTo ?? -1}</div>`;
        if (!store.layers?.length || store.layers.every(l => !l || l.length === 0)) {
            statsHtml = '<div class="sc-layer-stat sc-muted">No summaries yet for this chat.</div>';
        }

        $('#sc_layer_stats').html(statsHtml);

        const preview = assembleSummaryBlock();
        $('#sc_preview').val(preview || '(empty — no summaries yet)');
        updatePassagePreview();

        updateSnippetBrowser();
        updateCustomPromptSlots();
    } catch (e) {
        log('updateUI error:', e);
    }
}

function updateCustomPromptSlots() {
    const s = getSettings();
    const select = $('#sc_custom_prompt_slot');
    select.empty().append('<option value="">-- Load a saved prompt --</option>');

    const prompts = s.savedCustomPrompts || {};
    const names = Object.keys(prompts).sort();

    for (const name of names) {
        const preview = prompts[name].substring(0, 60).replace(/\n/g, ' ');
        select.append(
            $('<option></option>')
            .val(name)
            .text(`${name}`)
            .attr('title', preview)
        );
    }

    // Show/hide the prompt manager based on current preset
    if (s.promptPreset === 'custom') {
        $('#sc_custom_prompt_manager').show();
    } else {
        $('#sc_custom_prompt_manager').hide();
    }
}

/** Flags shown next to a snippet in the browser and its source tree. */
function snippetFlags(sn) {
    return (sn.promoted ? ' 🌱' : '')
        + (sn.edited ? ' ✎ edited by hand' : '')
        + (sn.gone ? ' 🗑 its turns were deleted' : '')
        + (sn.stale ? ' ⚠️ its turns changed, needs regenerating' : '')
        + (sn.sourcesChanged ? ' ⚠️ built from changed turns, regenerate to refresh' : '');
}

/** Read-only tree of the archived snippets a merged snippet was made from. */
function renderSourceTree(store, sn, depth = 0) {
    if (!isMerged(sn) || depth > TUNING.sourceTreeMaxDepth) return '';
    const kids = sn.sources.map(id => store.archive[id]).filter(Boolean);
    if (!kids.length) return '';
    let html = `<details class="sc-tree"><summary>Made from ${kids.length} snippet${kids.length === 1 ? '' : 's'}</summary>`;
    for (const c of kids) {
        const span = spanOf(c);
        const meta = [`L${c.layer ?? '?'}`];
        if (span) meta.push(`turns ${span[0]}–${span[1]}`);
        html += `<div class="sc-tree-node${c.gone ? ' sc-tree-gone' : ''}">
            <div class="sc-tree-text">${escapeHtml(c.text || '')}</div>
            <div class="sc-snippet-meta">${meta.join(' · ')}${snippetFlags(c)}</div>
            ${renderSourceTree(store, c, depth + 1)}
        </div>`;
    }
    return html + '</details>';
}

function updateSnippetBrowser() {
    const store = getChatStore();
    let html = '';

    if (!store.layers || store.layers.every(l => !l || l.length === 0)) {
        html = '<div class="sc-muted">No snippets to display.</div>';
    } else {
        for (let i = store.layers.length - 1; i >= 0; i--) {
            const layer = store.layers[i];
            if (!layer || layer.length === 0) continue;
            const label = i === 0 ? 'Layer 0 (Turn Summaries)' : `Layer ${i} (Meta-Summary)`;
            html += `<div class="sc-browser-layer"><div class="sc-browser-layer-title">${label}</div>`;
            for (let j = 0; j < layer.length; j++) {
                const sn = layer[j];
                const span = spanOf(sn);
                const parts = [];
                if (span) parts.push(`turns ${span[0]}–${span[1]}`);
                if (isMerged(sn)) parts.push(`from ${sn.sources.length} L${sn.fromLayer ?? i - 1} snippet${sn.sources.length === 1 ? '' : 's'}`);
                if (sn.imported) parts.push('imported');
                if (sn.legacy) parts.push(`older merge${sn.mergedCount ? ` of ${sn.mergedCount}` : ''}, can't be rebuilt`);
                const rangeStr = parts.join(' · ');
                const seedStr = snippetFlags(sn);
                const canRedo = isLeaf(sn) || (isMerged(sn) && sn.sources.some(id => store.archive[id] && !store.archive[id].gone));
                const redoBtn = canRedo
                    ? `<button class="sc-snippet-redo menu_button fa-solid fa-rotate-right" title="${isMerged(sn) ? 'Regenerate from the snippets it was made from' : 'Regenerate from its chat messages'}"></button>`
                    : '';

                html += `<div class="sc-snippet" data-layer="${i}" data-idx="${j}">
                <span class="sc-snippet-text" data-layer="${i}" data-idx="${j}" title="Click to edit">${escapeHtml(sn.text)}</span>
                <span class="sc-snippet-meta">${rangeStr}${seedStr}</span>
                ${redoBtn}
                <button class="sc-snippet-delete menu_button fa-solid fa-xmark" title="Delete this snippet"></button>
                ${renderSourceTree(store, sn)}
                </div>`;
            }
            html += '</div>';
        }
    }

    $('#sc_snippet_browser').html(html);

    // Edit snippet on click
    $('.sc-snippet-text').off('click').on('click', function () {
        const layerIdx = parseInt($(this).data('layer'));
        const snippetIdx = parseInt($(this).data('idx'));
        const layer = store.layers[layerIdx];
        if (!layer || !layer[snippetIdx]) return;

        const sn = layer[snippetIdx];
        const textEl = $(this);

        const textarea = $('<textarea class="sc-snippet-edit"></textarea>')
            .val(sn.text)
            .on('keydown', async function (e) {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    const newText = $(this).val().trim();
                    if (newText && newText !== sn.text) {
                        sn.text = newText;
                        sn.edited = true;
                        await saveChatStore();
                        updateInjection();
                        toastr.success('Snippet updated', TOAST_TITLE, { timeOut: TUNING.toastShort });
                    }
                    updateSnippetBrowser();
                } else if (e.key === 'Escape') {
                    updateSnippetBrowser();
                }
            })
            .on('blur', async function () {
                const newText = $(this).val().trim();
                if (newText && newText !== sn.text) {
                    sn.text = newText;
                    sn.edited = true;
                    await saveChatStore();
                    updateInjection();
                    toastr.success('Snippet updated', TOAST_TITLE, { timeOut: TUNING.toastShort });
                }
                updateSnippetBrowser();
            });

        textEl.replaceWith(textarea);

        // Auto-size to fit content
        textarea[0].style.height = 'auto';
        textarea[0].style.height = textarea[0].scrollHeight + 'px';

        textarea.focus().select();
    });

    // Redo snippet
    $('.sc-snippet-redo').off('click').on('click', async function () {
        const layerIdx = parseInt($(this).closest('.sc-snippet').data('layer'));
        const snippetIdx = parseInt($(this).closest('.sc-snippet').data('idx'));
        const store = getChatStore();
        const sn = store.layers[layerIdx]?.[snippetIdx];
        if (!sn) return;

        if (isSummarizing) {
            toastr.warning('Already summarizing. Please wait.', TOAST_TITLE);
            return;
        }

        const span = spanOf(sn);
        const what = span ? `turns ${span[0]}–${span[1]}` : 'this snippet';
        const how = isMerged(sn)
            ? `from the ${sn.sources.length} snippets it was made from${sn.sourcesChanged ? ' (changed ones underneath are rebuilt first)' : ''}`
            : 'from its chat messages';
        const editedBelow = isMerged(sn) ? countEditedToRebuild(store, sn) : 0;
        const warn = (sn.edited ? '\n\nYou edited this snippet by hand; your edit will be replaced.' : '')
            + (editedBelow ? `\n\n${editedBelow} hand-edited snippet${editedBelow > 1 ? 's' : ''} underneath will be rebuilt too, replacing ${editedBelow > 1 ? 'those edits' : 'that edit'}.` : '');
        if (!confirm(`Regenerate the summary of ${what} ${how}?${warn}`)) return;

        const btn = $(this);
        btn.prop('disabled', true).removeClass('fa-rotate-right').addClass('fa-spinner fa-spin');
        toastr.info(`Regenerating ${what}…`, TOAST_TITLE, { timeOut: TUNING.toastMedium, progressBar: true });

        try {
            const ok = await regenerateSnippet(store, sn, layerIdx);
            await saveChatStore();
            updateInjection();
            updateUI();
            if (ok) toastr.success(`Snippet regenerated (${what})`, TOAST_TITLE, { timeOut: TUNING.toastMedium });
            else toastr.error('Regeneration failed — original snippet kept.', TOAST_TITLE);
        } finally {
            btn.prop('disabled', false).removeClass('fa-spinner fa-spin').addClass('fa-rotate-right');
        }
    });

    // Delete snippet
    $('.sc-snippet-delete').off('click').on('click', async function () {
        const layerIdx = parseInt($(this).closest('.sc-snippet').data('layer'));
        const snippetIdx = parseInt($(this).closest('.sc-snippet').data('idx'));
        const layer = store.layers[layerIdx];
        const target = layer?.[snippetIdx];
        if (target && isMerged(target) && layerIdx > 0) {
            const available = target.sources.filter(id => store.archive[id] && !store.archive[id].gone).length;
            const span = spanOf(target);
            const choice = await showChoiceDialog('🧠 Summaryception — Delete Snippet',
                `<p>This Layer ${layerIdx} snippet${span ? ` covers <strong>turns ${span[0]}–${span[1]}</strong> and` : ''} was made from <strong>${available} Layer ${layerIdx - 1} snippet${available === 1 ? '' : 's'}</strong>.</p>`, [
                    { id: 'unmerge', icon: 'fa-arrow-turn-down', label: 'Delete and Put Back Its Sources',
                        desc: `The ${available} snippet${available === 1 ? '' : 's'} it was made from return to Layer ${layerIdx - 1} and get merged again later. Nothing drops out of memory.` },
                    { id: 'delete', icon: 'fa-trash', label: 'Delete Permanently',
                        desc: 'Those turns drop out of memory. Clear Memory and re-summarize to get them back.' },
                    { id: 'cancel', icon: 'fa-xmark', label: 'Cancel', desc: 'Keep it.' },
                ]);
            if (!choice) return;
            if (choice === 'unmerge') {
                const n = unmergeSnippet(store, layerIdx, snippetIdx);
                await saveChatStore();
                updateInjection();
                updateUI();
                toastr.info(`Snippet removed; ${n} source snippet${n === 1 ? '' : 's'} put back in Layer ${layerIdx - 1}.`, TOAST_TITLE);
                return;
            }
        } else if (target?.legacy) {
            if (!confirm('This snippet was merged before Summaryception kept track of sources, so it can\'t be taken apart or rebuilt. Its turns will drop out of memory. Delete it?')) return;
        }
        if (layer) {
            const [sn] = layer.splice(snippetIdx, 1);
            pruneArchive(store);

            // Deleting the newest turn snippet re-opens its turns, so the next
            // pass summarizes them again. Other deletions don't move progress
            // (they used to reset it to the start when Layer 0 was empty).
            if (sn?.turnRange && sn.turnRange[1] >= store.summarizedUpTo) {
                store.summarizedUpTo = Math.max(lastLayer0TurnEnd(store), sn.turnRange[0] - 1);
            }

            await saveChatStore();
            updateInjection();
            updateUI();
            toastr.info(`Snippet removed from Layer ${layerIdx}`, TOAST_TITLE);
        }
    });
}

/** Fill the layer selector (1 … maxLayers-1) and, if asked, the textarea for the chosen layer. */
function refreshLayerPromptUI(loadText = true) {
    const s = getSettings();
    const sel = $('#sc_layer_prompt_layer');
    if (!sel.length) return;
    const max = Math.max(2, s.maxLayers || 2);
    const current = Number(sel.val()) || 1;
    sel.empty();
    for (let l = 1; l < max; l++) {
        const custom = !!layerPromptFor(l);
        sel.append($('<option></option>').val(l).text(`Layer ${l - 1} → Layer ${l}${custom ? ' (custom)' : ''}`));
    }
    sel.val(Math.min(current, max - 1));
    const layer = Number(sel.val());
    if (loadText) $('#sc_layer_prompt').val(s.layerPrompts?.[layer] ?? '');
    const custom = !!layerPromptFor(layer);
    $('#sc_layer_prompt_status').text(custom
        ? `Merges into Layer ${layer} use this prompt.`
        : `Empty: merges into Layer ${layer} use the User Prompt above.`);
}

function formatDelay(seconds) {
    const s = Number(seconds) || 0;
    if (s <= 0) return 'Off';
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ''}`;
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function bindUIEvents() {
    $(document).on('change', '#sc_enabled', function () {
        getSettings().enabled = $(this).prop('checked');
        saveSettings();
        updateInjection();
    });

    $(document).on('change', '#sc_quiet_notifications', function () {
        getSettings().quietNotifications = $(this).prop('checked');
        saveSettings();
    });

    $(document).on('change', '#sc_pause_summarization', function () {
        const s = getSettings();
        s.pauseSummarization = $(this).prop('checked');
        saveSettings();

        if (s.pauseSummarization) {
            toastr.info(
                'Summarization paused. Existing summaries will continue to be injected. Use Force Summarize or unpause to catch up.',
                TOAST_TITLE,
                { timeOut: TUNING.toastLonger }
            );
        } else {
            toastr.info(
                'Summarization resumed. Will process new turns automatically.',
                TOAST_TITLE,
                { timeOut: TUNING.toastMedium }
            );
        }
    });

    $(document).on('change', '#sc_use_speaker_names', function () {
        getSettings().useSpeakerNames = $(this).prop('checked');
        saveSettings();
        updatePassagePreview();
    });

    $(document).on('change', '#sc_apply_regex', function () {
        getSettings().applyRegexToPassage = $(this).prop('checked');
        saveSettings();
        updatePassagePreview();
    });

    $(document).on('click', '#sc_refresh_passage_preview', () => updatePassagePreview());

    // Pacing mode (#25)
    $(document).on('change', '#sc_trigger_mode', function () {
        getSettings().triggerMode = String($(this).val());
        drainTarget = null;
        saveSettings();
        refreshPacingModeUI();
        updatePassagePreview();
    });
    for (const [id, key] of [['#sc_verbatim_tokens', 'verbatimTokens'], ['#sc_token_allowance', 'tokenAllowance']]) {
        $(document).on('input', id, function () {
            const v = parseInt($(this).val(), 10);
            getSettings()[key] = v;
            $(`${id}_val`).text(v.toLocaleString());
            saveSettings();
            updateContextReadout();
        });
    }

    // Per-layer merge prompts
    $(document).on('change', '#sc_layer_prompt_layer', () => refreshLayerPromptUI(true));
    $(document).on('input', '#sc_layer_prompt', function () {
        const s = getSettings();
        const layer = Number($('#sc_layer_prompt_layer').val());
        s.layerPrompts = s.layerPrompts || {};
        const text = String($(this).val() ?? '');
        if (text.trim()) s.layerPrompts[layer] = text; else delete s.layerPrompts[layer];
        saveSettings();
        refreshLayerPromptUI(false);
    });
    $(document).on('click', '#sc_layer_prompt_copy', () => {
        const s = getSettings();
        const layer = Number($('#sc_layer_prompt_layer').val());
        s.layerPrompts = s.layerPrompts || {};
        s.layerPrompts[layer] = s.summarizerUserPrompt || '';
        saveSettings();
        refreshLayerPromptUI(true);
    });
    $(document).on('click', '#sc_layer_prompt_clear', () => {
        const s = getSettings();
        const layer = Number($('#sc_layer_prompt_layer').val());
        if (s.layerPrompts) delete s.layerPrompts[layer];
        saveSettings();
        refreshLayerPromptUI(true);
    });

    $(document).on('change', '#sc_disable_ghosting', function () {
        getSettings().disableGhosting = $(this).prop('checked');
        saveSettings();

        if ($(this).prop('checked')) {
            toastr.info(
                'Message hiding disabled. Newly summarized messages will stay visible in the chat but are still left out of the prompt. Messages already hidden stay hidden.',
                TOAST_TITLE,
                { timeOut: TUNING.toastLonger }
            );
        }
    });

    $(document).on('input', '#sc_summarizer_response_length', function () {
        getSettings().summarizerResponseLength = parseInt($(this).val(), 10) || 0;
        saveSettings();
    });

    $(document).on('change', '#sc_strip_patterns', function () {
        const lines = $(this).val().split('\n').map(l => l.trim()).filter(l => l.length > 0);
        getSettings().stripPatterns = lines;
        saveSettings();
    });

    const sliders = [
        { id: '#sc_verbatim_turns', key: 'verbatimTurns', display: '#sc_verbatim_turns_val' },
        { id: '#sc_turns_per_summary', key: 'turnsPerSummary', display: '#sc_turns_per_summary_val' },
        { id: '#sc_snippets_per_layer', key: 'snippetsPerLayer', display: '#sc_snippets_per_layer_val' },
        { id: '#sc_snippets_per_promotion', key: 'snippetsPerPromotion', display: '#sc_snippets_per_promotion_val' },
        { id: '#sc_max_layers', key: 'maxLayers', display: '#sc_max_layers_val' },
    ];

    $(document).on('input', '#sc_request_timeout', function () {
        const val = parseInt($(this).val(), 10) || 0;
        getSettings().requestTimeoutSeconds = val;
        $('#sc_request_timeout_val').text(formatDelay(val));
        saveSettings();
    });

    $(document).on('input', '#sc_summarize_delay', function () {
        const val = parseInt($(this).val(), 10) || 0;
        getSettings().summarizeDelaySeconds = val;
        $('#sc_summarize_delay_val').text(formatDelay(val));
        saveSettings();
    });

    for (const sl of sliders) {
        $(document).on('input', sl.id, function () {
            const val = parseInt($(this).val(), 10);
            getSettings()[sl.key] = val;
            $(sl.display).text(val);
            saveSettings();
            updateInjection();
            if (sl.key === 'maxLayers') refreshLayerPromptUI(true);
        });
    }

    const textareas = [
        { id: '#sc_injection_template', key: 'injectionTemplate' },
        { id: '#sc_summarizer_system_prompt', key: 'summarizerSystemPrompt' },
    ];

    for (const ta of textareas) {
        $(document).on('change', ta.id, function () {
            getSettings()[ta.key] = $(this).val();
            saveSettings();
        });
    }

    $(document).on('change', '#sc_debug_mode', function () {
        getSettings().debugMode = $(this).prop('checked');
        saveSettings();
        updateTraceAvailability();
    });

    $(document).on('change', '#sc_trace_mode', function () {
        getSettings().traceMode = $(this).prop('checked');
        saveSettings();
    });

    // ── Injection placement ──
    $(document).on('change', '#sc_injection_position', function () {
        getSettings().injectionPosition = $(this).val();
        saveSettings();
        updateInjectionPlacementUI();
        updateInjection();
    });

    $(document).on('change', '#sc_injection_depth', function () {
        const raw = parseInt($(this).val(), 10);
        const depth = Number.isFinite(raw)
            ? Math.min(Math.max(raw, 0), TUNING.injectionDepthMax)
            : defaultSettings.injectionDepth;
        $(this).val(depth);
        getSettings().injectionDepth = depth;
        saveSettings();
        updateInjection();
    });

    $(document).on('change', '#sc_injection_role', function () {
        getSettings().injectionRole = $(this).val();
        saveSettings();
        updateInjection();
    });

    $(document).on('change', '#sc_injection_scan', function () {
        getSettings().injectionScan = $(this).prop('checked');
        saveSettings();
        updateInjection();
    });

    $(document).on('change', '#sc_memory_after_pinned', function () {
        getSettings().memoryAfterPinned = $(this).prop('checked');
        saveSettings();
        updateInjectionPlacementUI();
        updateInjection();
    });

    $(document).on('change', '#sc_skip_pinned', function () {
        getSettings().skipPinnedInSummaries = $(this).prop('checked');
        saveSettings();
        updatePassagePreview();
    });

    $(document).on('click', '#sc_injection_restore', function () {
        const s = getSettings();
        s.injectionPosition = defaultSettings.injectionPosition;
        s.injectionDepth = defaultSettings.injectionDepth;
        s.injectionRole = defaultSettings.injectionRole;
        s.injectionScan = defaultSettings.injectionScan;
        s.memoryAfterPinned = defaultSettings.memoryAfterPinned;
        saveSettings();
        updateInjection();
        updateUI();
        toastr.success('Injection placement restored to the recommended default.', TOAST_TITLE, { timeOut: TUNING.toastMedium });
    });

    $(document).on('click', '#sc_repair', async function () {
        const { chat } = SillyTavern.getContext();

        // An orphan is a message Summaryception hid whose sc_ghosted marker was lost
        // (e.g. an older version, or an interrupted Clear Memory). It looks exactly like
        // a message the user hid by hand, so ask before unhiding. Messages that are
        // hidden by design are never candidates: /comment and other typed system
        // messages, and tool-invocation records.
        const candidates = [];
        for (let i = 0; i < chat.length; i++) {
            const m = chat[i];
            const isHiddenByDesign = !!m.extra?.type || Array.isArray(m.extra?.tool_invocations) || !!m.extra?.isSmallSys;
            if (m.is_system
                && !m.is_user
                && !m.extra?.sc_ghosted
                && !isHiddenByDesign
                && m.mes
                && m.mes.trim().length > 0) {
                candidates.push(i);
            }
        }

        if (candidates.length === 0) {
            toastr.info('No orphaned messages found.', TOAST_TITLE, { timeOut: TUNING.toastMedium });
            return;
        }

        const preview = candidates.slice(0, 10).map(i => `#${i}`).join(', ') + (candidates.length > 10 ? ', …' : '');
        if (!confirm(
            `Found ${candidates.length} hidden assistant message(s) that Summaryception has not marked as summarized: ${preview}.\n\n` +
            'These may be left over from an older version or an interrupted run, but messages you hid yourself look the same.\n\n' +
            'Unhide all of them?'
        )) return;

        let repaired = 0;
        const progressToast = toastr.info(
            'Unhiding orphaned messages...',
            'Summaryception — Repair',
            { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false }
        );

        for (const i of candidates) {
            try {
                await SillyTavern.getContext().executeSlashCommandsWithOptions(`/unhide ${i}`, { showOutput: false });
            } catch (e) {
                log(`Repair: failed to unhide ${i}:`, e);
            }
            chat[i].is_system = false;
            repaired++;

            if (repaired % TUNING.repairProgressInterval === 0) {
                $(progressToast).find('.toast-message').text(
                    `Repairing: unhid ${repaired} of ${candidates.length} messages...`
                );
            }
        }

        toastr.clear(progressToast);

        try {
            const ctx = SillyTavern.getContext();
            if (ctx.saveChat) await ctx.saveChat();
        } catch (e) {
            log('Could not save chat:', e);
        }
        updateUI();
        toastr.success(
            `Unhid ${repaired} orphaned message${repaired === 1 ? '' : 's'}. They are visible to the summarizer again.`,
            TOAST_TITLE,
            { timeOut: TUNING.toastLonger }
        );
    });

    $(document).on('click', '#sc_clear_memory', async function () {
        if (!confirm('Clear ALL Summaryception memory for this chat and unghost all messages?')) return;

        try {
            await unghostAllMessages();
        } catch (e) {
            console.error(LOG_PREFIX, 'Error during unghost (continuing with clear):', e);
            toastr.warning('Some messages could not be unghosted, but memory will still be cleared.', TOAST_TITLE);
        }

        const store = getChatStore();
        store.layers.length = 0;
        store.archive = {};
        store.summarizedUpTo = -1;
        store.ghostedIndices = [];

        const { chatMetadata } = SillyTavern.getContext();
        chatMetadata[MODULE_NAME] = store;

        await saveChatStore();
        try {
            const ctx = SillyTavern.getContext();
            if (ctx.saveChat) await ctx.saveChat();
        } catch (e) {
            log('Could not save chat:', e);
        }
        updateInjection();
        updateUI();
        toastr.success('Memory cleared & messages unghosted', TOAST_TITLE);
    });

    $(document).on('click', '#sc_force_summarize', async function () {
        const s = getSettings();
        if (!s.enabled) {
            toastr.warning('Enable Summaryception first.');
            return;
        }
        if (isSummarizing) {
            toastr.warning('Already summarizing. Please wait.');
            return;
        }
        if (s.pauseSummarization) {
            log('Force Summarize overrides pause mode.');
        }
        $(this).prop('disabled', true).text(' Working…');
        try {
            catchupDismissed = false;

            const { chat } = SillyTavern.getContext();
            const allAssistantTurns = getAssistantTurns(chat);
            const visibleTurns = allAssistantTurns.filter(t => isLiveTurn(chat, t.index));

            const keep = await forceKeepTarget(chat, visibleTurns);
            if (visibleTurns.length <= keep) {
                toastr.info('Nothing to summarize — visible turns are within the verbatim limit.', TOAST_TITLE);
                return;
            }

            const overflow = visibleTurns.length - keep;
            toastr.info(`${overflow} turns to process. Starting...`, TOAST_TITLE, { timeOut: TUNING.toastDefault });

            await runCatchup(visibleTurns, overflow, keep);
            drainTarget = null;
            markPromptMeasureStale();
            updateInjection();
        } finally {
            $(this).prop('disabled', false).html('<i class="fa-solid fa-bolt"></i> Force Summarize Now');
            updateUI();
        }
    });

    $(document).on('click', '#sc_stop_summarize', function () {
        if (!isSummarizing && !currentAbortController) {
            toastr.info('Nothing is running.', TOAST_TITLE);
            return;
        }
        abortSummarization();
        toastr.warning('Summarization stopped. Progress has been saved.', TOAST_TITLE, { timeOut: TUNING.toastLong });
        $(this).prop('disabled', true);
        setTimeout(() => $(this).prop('disabled', false), TUNING.stopButtonCooldown);
        updateUI();
    });

    $(document).on('click', '#sc_refresh_preview', () => updateUI());

    $(document).on('click', '#sc_export', function () {
        const store = getChatStore();
        const { chat } = SillyTavern.getContext();
        const data = { ...store, sc_export: buildExportMeta(chat, store) };
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `summaryception_${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(url);
        toastr.success('Memory exported', TOAST_TITLE);
    });

    $(document).on('click', '#sc_import', function () {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json';
        input.onchange = async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            try {
                const text = await file.text();
                const data = JSON.parse(text);
                if (!data.layers || !Array.isArray(data.layers)) {
                    toastr.error('Invalid file format.');
                    return;
                }
                await importMemory(data);
            } catch (err) {
                console.error(LOG_PREFIX, err);
                toastr.error('Import failed — check console.');
            }
        };
        input.click();
    });

    // ── Prompt Preset dropdown ──
    $(document).on('change', '#sc_prompt_preset', function () {
        const selected = $(this).val();
        const s = getSettings();
        const previousPreset = s.promptPreset;

        // Auto-save custom prompt before switching away
        if (previousPreset === 'custom') {
            s.lastCustomPrompt = s.summarizerUserPrompt || '';
            log('Auto-saved custom prompt before switching to', selected);
        }

        s.promptPreset = selected;

        if (selected === 'custom') {
            // Restore the last custom prompt if we have one
            if (s.lastCustomPrompt) {
                $('#sc_summarizer_user_prompt').val(s.lastCustomPrompt);
                s.summarizerUserPrompt = s.lastCustomPrompt;
                log('Restored auto-saved custom prompt');
            }
            $('#sc_custom_prompt_manager').show();
        } else {
            const presetText = PROMPT_PRESETS[selected];
            $('#sc_summarizer_user_prompt').val(presetText);
            s.summarizerUserPrompt = presetText;
            $('#sc_custom_prompt_manager').hide();
        }

        saveSettings();
        updateCustomPromptSlots();
    });

    // Auto-switch to 'custom' when user manually edits the prompt textarea
    $(document).on('input', '#sc_summarizer_user_prompt', function () {
        const currentText = $(this).val();
        const s = getSettings();

        s.summarizerUserPrompt = currentText;

        if (s.promptPreset !== 'custom') {
            const presetText = PROMPT_PRESETS[s.promptPreset];
            if ((currentText || '').trim() !== (presetText || '').trim()) {
                s.promptPreset = 'custom';
                s.lastCustomPrompt = currentText;
                $('#sc_prompt_preset').val('custom');
                $('#sc_custom_prompt_manager').show();
                updateCustomPromptSlots();
            }
        } else {
            s.lastCustomPrompt = currentText;
        }

        saveSettings();
    });

    // ── Custom Prompt: Save to named slot ──
    $(document).on('click', '#sc_custom_prompt_save', function () {
        const name = $('#sc_custom_prompt_name').val().trim();
        if (!name) {
            toastr.warning('Enter a name for the prompt.', TOAST_TITLE);
            return;
        }

        const s = getSettings();
        if (!s.savedCustomPrompts) s.savedCustomPrompts = {};

        const promptText = $('#sc_summarizer_user_prompt').val();
        if (!promptText.trim()) {
            toastr.warning('Prompt is empty — nothing to save.', TOAST_TITLE);
            return;
        }

        const isOverwrite = s.savedCustomPrompts[name];
        s.savedCustomPrompts[name] = promptText;
        saveSettings();

        $('#sc_custom_prompt_name').val('');
        updateCustomPromptSlots();

        toastr.success(
            `Prompt "${name}" ${isOverwrite ? 'updated' : 'saved'}.`,
            TOAST_TITLE,
            { timeOut: TUNING.toastDefault }
        );
    });

    // ── Custom Prompt: Load from named slot ──
    $(document).on('click', '#sc_custom_prompt_load', function () {
        const name = $('#sc_custom_prompt_slot').val();
        if (!name) {
            toastr.warning('Select a saved prompt to load.', TOAST_TITLE);
            return;
        }

        const s = getSettings();
        const promptText = s.savedCustomPrompts?.[name];
        if (!promptText) {
            toastr.error(`Prompt "${name}" not found.`, TOAST_TITLE);
            return;
        }

        $('#sc_summarizer_user_prompt').val(promptText);
        s.summarizerUserPrompt = promptText;
        s.lastCustomPrompt = promptText;
        s.promptPreset = 'custom';
        $('#sc_prompt_preset').val('custom');
        saveSettings();

        toastr.success(`Loaded prompt "${name}".`, TOAST_TITLE, { timeOut: TUNING.toastDefault });
    });

    // ── Custom Prompt: Delete named slot ──
    $(document).on('click', '#sc_custom_prompt_delete_slot', function () {
        const name = $('#sc_custom_prompt_slot').val();
        if (!name) {
            toastr.warning('Select a saved prompt to delete.', TOAST_TITLE);
            return;
        }

        if (!confirm(`Delete saved prompt "${name}"?`)) return;

        const s = getSettings();
        if (s.savedCustomPrompts) {
            delete s.savedCustomPrompts[name];
            saveSettings();
        }

        updateCustomPromptSlots();
        toastr.info(`Prompt "${name}" deleted.`, TOAST_TITLE, { timeOut: TUNING.toastDefault });
    });

    // ── Custom Prompt: Export as .txt ──
    $(document).on('click', '#sc_custom_prompt_export', function () {
        const promptText = $('#sc_summarizer_user_prompt').val();
        if (!promptText.trim()) {
            toastr.warning('Prompt is empty — nothing to export.', TOAST_TITLE);
            return;
        }

        const blob = new Blob([promptText], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `summaryception_prompt_${Date.now()}.txt`;
        a.click();
        URL.revokeObjectURL(url);
        toastr.success('Prompt exported.', TOAST_TITLE, { timeOut: TUNING.toastDefault });
    });

    // ── Custom Prompt: Import from .txt ──
    $(document).on('click', '#sc_custom_prompt_import', function () {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.txt,.text';
        input.onchange = async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            try {
                const text = await file.text();
                if (!text.trim()) {
                    toastr.warning('File is empty.', TOAST_TITLE);
                    return;
                }

                const s = getSettings();
                $('#sc_summarizer_user_prompt').val(text);
                s.summarizerUserPrompt = text;
                s.lastCustomPrompt = text;
                s.promptPreset = 'custom';
                $('#sc_prompt_preset').val('custom');
                $('#sc_custom_prompt_manager').show();
                saveSettings();
                updateCustomPromptSlots();

                toastr.success(
                    `Prompt imported from "${file.name}".`,
                    TOAST_TITLE,
                    { timeOut: TUNING.toastMedium }
                );
            } catch (err) {
                console.error(LOG_PREFIX, err);
                toastr.error('Import failed — check console.', TOAST_TITLE);
            }
        };
        input.click();
    });

    $(document).on('click', '#sc_reset_defaults', function () {
        if (!confirm(
            'Reset settings to defaults?\n\n' +
            'This will reset pacing, prompts (including merge prompts by layer, speaker names and regex), injection placement and template, strip patterns, response length, request timeout and debug logging.\n' +
            'It will NOT clear your summary memory, saved custom prompts or connection settings.'
        )) return;

        const s = getSettings();

        // Reset sliders
        s.verbatimTurns = defaultSettings.verbatimTurns;
        s.triggerMode = defaultSettings.triggerMode;
        s.verbatimTokens = defaultSettings.verbatimTokens;
        s.tokenAllowance = defaultSettings.tokenAllowance;
        s.summarizeDelaySeconds = defaultSettings.summarizeDelaySeconds;
        s.turnsPerSummary = defaultSettings.turnsPerSummary;
        s.snippetsPerLayer = defaultSettings.snippetsPerLayer;
        s.snippetsPerPromotion = defaultSettings.snippetsPerPromotion;
        s.maxLayers = defaultSettings.maxLayers;

        // Reset prompts
        s.summarizerSystemPrompt = defaultSettings.summarizerSystemPrompt;
        s.summarizerUserPrompt = defaultSettings.summarizerUserPrompt;
        s.promptPreset = defaultSettings.promptPreset;
        s.layerPrompts = {};
        s.useSpeakerNames = defaultSettings.useSpeakerNames;
        s.applyRegexToPassage = defaultSettings.applyRegexToPassage;
        s.injectionTemplate = defaultSettings.injectionTemplate;

        // Reset injection placement
        s.injectionPosition = defaultSettings.injectionPosition;
        s.injectionDepth = defaultSettings.injectionDepth;
        s.injectionRole = defaultSettings.injectionRole;
        s.injectionScan = defaultSettings.injectionScan;
        s.memoryAfterPinned = defaultSettings.memoryAfterPinned;
        s.skipPinnedInSummaries = defaultSettings.skipPinnedInSummaries;

        s.stripPatterns = [...defaultSettings.stripPatterns];
        s.summarizerResponseLength = defaultSettings.summarizerResponseLength;
        s.requestTimeoutSeconds = defaultSettings.requestTimeoutSeconds;

        // Reset debug
        s.debugMode = defaultSettings.debugMode;
        s.traceMode = defaultSettings.traceMode;

        saveSettings();
        updateInjection();
        updateUI();

        toastr.success(
            'Settings reset to defaults. Connection settings and summary memory were preserved.',
            TOAST_TITLE,
            { timeOut: TUNING.toastLong }
        );
    });
}

// ─── Connection Settings UI ──────────────────────────────────────────

function initConnectionUI() {
    const s = () => getSettings();
    const save = () => saveSettings();

    // ── Source dropdown ──
    const sourceSelect = document.getElementById('summaryception_connection_source');
    if (sourceSelect) {
        sourceSelect.value = s().connectionSource || SOURCE.DEFAULT;
        sourceSelect.addEventListener('change', () => {
            s().connectionSource = sourceSelect.value;
            save();
            updateConnectionSubPanels(sourceSelect.value);
        });
    }

    // ── Connection Profile dropdown ──
    const profileSelect = document.getElementById('summaryception_connection_profile');
    if (profileSelect) {
        const populated = populateProfileDropdown(profileSelect, s().connectionProfileId);
        if (!populated) {
            fetchProfilesFallback(profileSelect, s().connectionProfileId);
        }
        profileSelect.addEventListener('change', () => {
            s().connectionProfileId = profileSelect.value;
            save();
        });
    }

    // ── Ollama URL ──
    const ollamaUrl = document.getElementById('summaryception_ollama_url');
    if (ollamaUrl) {
        ollamaUrl.value = s().ollamaUrl || 'http://localhost:11434';
        ollamaUrl.addEventListener('input', () => {
            s().ollamaUrl = ollamaUrl.value.trim();
            save();
        });
    }

    // ── Ollama Model dropdown ──
    const ollamaModel = document.getElementById('summaryception_ollama_model');
    if (ollamaModel) {
        populateOllamaModelDropdown(ollamaModel, s().ollamaModelsCache || [], s().ollamaModel);
        ollamaModel.addEventListener('change', () => {
            s().ollamaModel = ollamaModel.value;
            save();
        });
    }

    // ── Ollama Refresh button ──
    const ollamaRefresh = document.getElementById('summaryception_ollama_refresh');
    if (ollamaRefresh) {
        ollamaRefresh.addEventListener('click', async () => {
            await refreshOllamaModels();
        });
    }

    // ── OpenAI URL ──
    const openaiUrl = document.getElementById('summaryception_openai_url');
    if (openaiUrl) {
        openaiUrl.value = s().openaiUrl || '';
        openaiUrl.addEventListener('input', () => {
            s().openaiUrl = openaiUrl.value.trim();
            save();
        });
    }

    // ── OpenAI Key ──
    const openaiKey = document.getElementById('summaryception_openai_key');
    if (openaiKey) {
        openaiKey.value = s().openaiKey || '';
        openaiKey.addEventListener('input', () => {
            s().openaiKey = openaiKey.value.trim();
            save();
        });
    }

    // ── OpenAI Model ──
    const openaiModel = document.getElementById('summaryception_openai_model');
    if (openaiModel) {
        openaiModel.value = s().openaiModel || '';
        openaiModel.addEventListener('input', () => {
            s().openaiModel = openaiModel.value.trim();
            save();
        });
    }

    // ── OpenAI Max Tokens ──
    const openaiMaxTokens = document.getElementById('summaryception_openai_max_tokens');
    if (openaiMaxTokens) {
        openaiMaxTokens.value = s().openaiMaxTokens || 0;
        openaiMaxTokens.addEventListener('input', () => {
            s().openaiMaxTokens = parseInt(openaiMaxTokens.value, 10) || 0;
            save();
        });
    }

    // ── OpenAI Test button ──
    const openaiTest = document.getElementById('summaryception_openai_test');
    if (openaiTest) {
        openaiTest.addEventListener('click', async () => {
            await testOpenAIConnectionHandler();
        });
    }

    // Set initial visibility
    updateConnectionSubPanels(s().connectionSource || SOURCE.DEFAULT);
}

function updateConnectionSubPanels(source) {
    const panels = {
        profile: document.getElementById('summaryception_profile_settings'),
        ollama: document.getElementById('summaryception_ollama_settings'),
        openai: document.getElementById('summaryception_openai_settings'),
    };

    Object.values(panels).forEach(panel => {
        if (panel) panel.style.display = 'none';
    });

    if (panels[source]) {
        panels[source].style.display = 'block';
    }

    // Response length applies to the Default and Connection Profile sources (see sendSummarizerRequest)
    const responseLengthRow = document.getElementById('sc_response_length_row');
    if (responseLengthRow) {
        responseLengthRow.style.display = (source === SOURCE.DEFAULT || source === SOURCE.PROFILE) ? '' : 'none';
    }
}

function updateInjectionPlacementUI() {
    const position = $('#sc_injection_position').val();
    const afterPinned = position === 'chat_top' && $('#sc_memory_after_pinned').prop('checked');
    // Role applies to both chat-history positions (not after pinned: that's a narrator message); depth only to in-chat.
    $('#sc_injection_after_pinned_row').toggle(position === 'chat_top');
    $('#sc_injection_in_chat_options').toggle(position === 'in_chat' || (position === 'chat_top' && !afterPinned));
    $('#sc_injection_depth_row').toggle(position === 'in_chat');
    $('#sc_injection_role_row').toggle(!afterPinned);
}

function updateTraceAvailability() {
    const debugOn = $('#sc_debug_mode').prop('checked');
    $('#sc_trace_mode').prop('disabled', !debugOn);
    $('#sc_trace_row').toggleClass('sc-disabled', !debugOn);
}

function populateOllamaModelDropdown(selectElement, models, currentValue) {
    selectElement.innerHTML = '<option value="">-- Select Model --</option>';

    if (models && models.length > 0) {
        for (const model of models) {
            const opt = document.createElement('option');
            opt.value = model.name || model;
            opt.textContent = model.name || model;
            selectElement.appendChild(opt);
        }
    }

    if (currentValue) {
        selectElement.value = currentValue;
    }
}

async function refreshOllamaModels() {
    const s = getSettings();
    const ollamaUrl = s.ollamaUrl || 'http://localhost:11434';
    const modelSelect = document.getElementById('summaryception_ollama_model');

    showConnectionStatus('loading', 'Fetching Ollama models...');

    try {
        const models = await fetchOllamaModels(ollamaUrl);
        s.ollamaModelsCache = models.map(m => ({ name: m.name }));
        saveSettings();

        if (modelSelect) {
            populateOllamaModelDropdown(modelSelect, models, s.ollamaModel);
        }

        showConnectionStatus('success', `Found ${models.length} model(s)`);
        toastr.success(`Found ${models.length} Ollama model(s)`, TOAST_TITLE);
    } catch (error) {
        console.error('[Summaryception] Failed to fetch Ollama models:', error);
        showConnectionStatus('error', `Failed: ${error.message}`);
        toastr.error(`Failed to fetch Ollama models: ${error.message}`, TOAST_TITLE);
    }
}

async function testOpenAIConnectionHandler() {
    const s = getSettings();

    if (!s.openaiUrl) {
        toastr.warning('Please enter an endpoint URL first.', TOAST_TITLE);
        return;
    }
    if (!s.openaiModel) {
        toastr.warning('Please enter a model name first.', TOAST_TITLE);
        return;
    }

    showConnectionStatus('loading', 'Testing connection...');

    const result = await testOpenAIConnection(s.openaiUrl, s.openaiKey, s.openaiModel);

    if (result.success) {
        showConnectionStatus('success', result.message);
        toastr.success(result.message, TOAST_TITLE);
    } else {
        showConnectionStatus('error', result.message);
        toastr.error(result.message, TOAST_TITLE);
    }
}

function showConnectionStatus(type, message) {
    const container = document.getElementById('summaryception_connection_status');
    const icon = document.getElementById('summaryception_connection_status_icon');
    const text = document.getElementById('summaryception_connection_status_text');

    if (!container || !icon || !text) return;

    container.style.display = 'flex';
    container.className = 'sc-connection-status ' + type;

    const icons = {
        success: 'fa-solid fa-circle-check',
        error: 'fa-solid fa-circle-xmark',
        loading: 'fa-solid fa-spinner fa-spin',
    };

    icon.className = icons[type] || 'fa-solid fa-circle';
    text.textContent = message;

    if (type !== 'loading') {
        setTimeout(() => {
            if (container) container.style.display = 'none';
        }, TUNING.connectionStatusTimeout);
    }
}

async function fetchProfilesFallback(selectElement, currentValue) {
    try {
        const response = await fetch('/api/connection-manager/profiles', {
            method: 'GET',
            headers: SillyTavern.getContext().getRequestHeaders?.() || {
                'Content-Type': 'application/json',
            },
        });

        if (!response.ok) {
            console.warn('[Summaryception] Could not fetch connection profiles from API');
            return;
        }

        const profiles = await response.json();

        selectElement.innerHTML = '<option value="">-- Select a Profile --</option>';

        if (Array.isArray(profiles)) {
            for (const profile of profiles) {
                const opt = document.createElement('option');
                opt.value = profile.id || profile.name;
                opt.textContent = profile.name || profile.id;
                selectElement.appendChild(opt);
            }
        } else if (typeof profiles === 'object') {
            for (const [id, profile] of Object.entries(profiles)) {
                const opt = document.createElement('option');
                opt.value = id;
                opt.textContent = profile.name || id;
                selectElement.appendChild(opt);
            }
        }

        if (currentValue) {
            selectElement.value = currentValue;
        }
    } catch (error) {
        console.warn('[Summaryception] Could not fetch connection profiles:', error);
    }
}

// ─── Initialization ──────────────────────────────────────────────────

(async function init() {
    const {
        eventSource,
        event_types,
        renderExtensionTemplateAsync,
    } = SillyTavern.getContext();

    getSettings();

    const html = await renderExtensionTemplateAsync(
        'third-party/Extension-Summaryception',
        'settings',
        {}
    );
    $('#extensions_settings2').append(html);

    bindUIEvents();
    initConnectionUI();

    eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
    eventSource.on(event_types.MESSAGE_DELETED, onChatMutated);
    eventSource.on(event_types.MESSAGE_SENT, onChatMutated);   // also catches inserted messages
    for (const ev of [event_types.MESSAGE_EDITED, event_types.MESSAGE_UPDATED, event_types.MESSAGE_SWIPED]) {
        if (ev) eventSource.on(ev, () => setTimeout(onMessageEdited, 0));
    }
    for (const ev of [event_types.CHARACTER_MESSAGE_RENDERED, event_types.USER_MESSAGE_RENDERED]) {
        if (ev) eventSource.on(ev, () => refreshPinButtons());
    }
    eventSource.on(event_types.GENERATION_STARTED, onGenerationStarted);
    eventSource.on(event_types.GENERATION_STARTED, onGenerationStartedMeasure);
    if (event_types.CHAT_COMPLETION_PROMPT_READY) eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, onChatCompletionPromptReady);
    if (event_types.GENERATE_AFTER_COMBINE_PROMPTS) eventSource.on(event_types.GENERATE_AFTER_COMBINE_PROMPTS, onTextPromptReady);

    registerSlashCommands();

    eventSource.on(event_types.APP_READY, () => {
        installPinButton();
        snapshotChat();
        updateInjection();
        updateUI();
        console.log(LOG_PREFIX, 'v6.7.0 loaded. Connection Settings available');
    });
})();
