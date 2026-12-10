/**
 * Summaryception Connection Utility
 *
 * Routes summarization requests through one of four backends:
 *   - default:  SillyTavern's generateRaw() (active connection)
 *   - profile:  ST Connection Profile via ConnectionManagerRequestService
 *   - ollama:   Ollama instance (not streamed)
 *   - openai:   OpenAI-compatible endpoint (streamed)
 *
 * CORS Note: Ollama and OpenAI modes go through ST's /proxy/ endpoint
 * (enableCorsProxy: true in config.yaml) and fall back to a direct request,
 * which needs the target server to allow browser requests (CORS).
 *
 * Requests accept an AbortSignal (except default: generateRaw can't be
 * cancelled); the caller applies the Request Timeout (index.js).
 *
 * AGPL-3.0
 */

const MODULE_NAME = '[Summaryception][Connection]';

// ═══════════════════════════════════════════════════════════════════════
//  LLM_DEFAULTS — Centralised connection-side constants.
//  Tweak sampling parameters and limits here instead of inside functions.
// ═══════════════════════════════════════════════════════════════════════

const LLM_DEFAULTS = Object.freeze({
    ollamaTemperature:    0.3,    // Lower = more deterministic summaries
    openaiTemperature:    0.8,    // Slightly creative for narrative flow
    testMaxTokens:        100,    // Small ceiling for the "Test Connection" probe
    testPreviewLength:    100,    // Characters of response shown in test result toast
    logPreviewLength:     500,    // Characters of an unexpected response logged to the console
    profileMaxTokens:     4096,   // Connection Profile response limit when Summarizer Response Length is 0.
                                  // Requests are not streamed, and some providers reject non-streamed
                                  // requests with max_tokens > 4096 (see issue #6).
});

// ─── Custom Error Class ──────────────────────────────────────────────

/**
 * Error class for connection errors with explicit retryable flag.
 * The retry logic in callSummarizer checks for this to avoid
 * burning through retries on errors that will never succeed
 * (e.g. missing config, auth failures, deleted profiles).
 */
class ConnectionError extends Error {
    constructor(message, { retryable = false, status = null } = {}) {
        super(message);
        this.name = 'ConnectionError';
        this.retryable = retryable;
        this.status = status;
    }
}

export { ConnectionError };

// ─── CORS Proxy Helper ───────────────────────────────────────────────

/**
 * Wrap a URL through SillyTavern's CORS proxy if needed.
 * @param {string} url - The target URL
 * @param {boolean} useProxy - Whether to attempt proxying
 * @returns {string} - The (possibly proxied) URL
 */
function proxiedUrl(url, useProxy = true) {
    if (!useProxy) return url;
    return `/proxy/${url}`;
}

/** Text SillyTavern sends (HTTP 404) when enableCorsProxy is false. */
const PROXY_DISABLED_MARKER = 'CORS proxy is disabled';

/**
 * Error from fetchWithProxyFallback when neither route worked.
 * `proxyDisabled` means retrying cannot help until the user changes config.yaml
 * or the endpoint starts allowing browser requests (CORS).
 */
class ProxyFallbackError extends Error {
    constructor(message, { proxyDisabled = false } = {}) {
        super(message);
        this.name = 'ProxyFallbackError';
        this.proxyDisabled = proxyDisabled;
    }
}

/**
 * Fetch through SillyTavern's CORS proxy, falling back to a direct request.
 *
 * Falls back when the proxied request throws, and also when SillyTavern answers
 * that its proxy is disabled: that comes back as a 404 *response*, not an
 * exception, so a plain try/catch never reached the direct request.
 * Other responses, errors included, are returned as they are.
 *
 * @param {string} targetUrl - The real endpoint URL
 * @param {RequestInit} init - Request options; proxy headers are added for the proxied attempt only
 * @returns {Promise<Response>}
 */
async function fetchWithProxyFallback(targetUrl, init = {}) {
    let proxyProblem;
    let proxyDisabled = false;

    try {
        const response = await fetch(proxiedUrl(targetUrl), {
            ...init,
            headers: { ...getProxyHeaders(), ...(init.headers || {}) },
        });
        if (response.status !== 404) return response;

        const text = await response.clone().text().catch(() => '');
        if (!text.includes(PROXY_DISABLED_MARKER)) return response;

        proxyDisabled = true;
        proxyProblem = 'the CORS proxy is disabled (enableCorsProxy: false in config.yaml)';
    } catch (proxyError) {
        if (proxyError?.name === 'AbortError') throw proxyError;
        proxyProblem = proxyError.message;
    }

    console.warn(`${MODULE_NAME} CORS proxy unavailable (${proxyProblem}), trying a direct request.`);

    try {
        return await fetch(targetUrl, init);
    } catch (directError) {
        if (directError?.name === 'AbortError') throw directError;
        throw new ProxyFallbackError(
            `Proxy: ${proxyProblem}. Direct request: ${directError.message}`,
            { proxyDisabled },
        );
    }
}

/**
 * Get standard request headers including ST's CSRF token if available.
 * Required when routing through ST's /cors/ proxy.
 * @returns {object}
 */
function getProxyHeaders() {
    try {
        const ctx = SillyTavern.getContext();
        if (typeof ctx.getRequestHeaders === 'function') {
            return ctx.getRequestHeaders();
        }
    } catch (e) { /* fallback */ }
    return { 'Content-Type': 'application/json' };
}

// ─── Main Entry Point ────────────────────────────────────────────────

/**
 * Send a summarization request using the configured connection.
 * @param {object} settings - The extension settings containing connection config
 * @param {string} systemPrompt - The system prompt
 * @param {string} userPrompt - The user prompt
 * @returns {Promise<string>} - The generated response text
 * @throws {ConnectionError|Error} - If the request fails
 */
/**
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal] - cancels the request where the source allows it (not Default)
 * @param {() => void} [opts.onActivity] - called whenever streamed data arrives (OpenAI Compatible)
 */
/** Summarizer connection sources (settings.connectionSource). */
export const SOURCE = Object.freeze({
    DEFAULT: 'default',   // SillyTavern's active connection (generateRaw)
    PROFILE: 'profile',   // a saved Connection Profile
    OLLAMA:  'ollama',
    OPENAI:  'openai',    // any OpenAI-compatible endpoint
});

export async function sendSummarizerRequest(settings, systemPrompt, userPrompt, { signal, onActivity } = {}) {
    const source = settings.connectionSource || SOURCE.DEFAULT;

    switch (source) {
        case SOURCE.PROFILE:
            return await sendViaProfile(settings.connectionProfileId, systemPrompt, userPrompt, settings.summarizerResponseLength, signal);
        case SOURCE.OLLAMA:
            return await sendViaOllama(settings.ollamaUrl, settings.ollamaModel, systemPrompt, userPrompt, signal);
        case SOURCE.OPENAI:
            return await sendViaOpenAI(settings.openaiUrl, settings.openaiKey, settings.openaiModel, systemPrompt, userPrompt, settings.openaiMaxTokens, signal, onActivity);
        case SOURCE.DEFAULT:
        default:
            return await sendViaDefault(systemPrompt, userPrompt, settings.summarizerResponseLength);
    }
}

// ─── Mode 1: Default (generateRaw) ──────────────────────────────────

/**
 * Uses ST's built-in generateRaw(), which routes through the active connection.
 */
async function sendViaDefault(systemPrompt, userPrompt, responseLength) {
    const { generateRaw } = SillyTavern.getContext();

    if (!generateRaw) {
        throw new ConnectionError(
            'generateRaw is not available in the current SillyTavern context.',
            { retryable: false }
        );
    }

    // ST refactored generateRaw from positional args to an object param
    // in PR #4277 (July 2025). We need to support both signatures.
    //
    // New (July 2025+): generateRaw({ prompt, systemPrompt, responseLength })
    // Old (pre-July 2025): generateRaw(prompt, systemPrompt)
    //
    // Detection: the new signature destructures an object, so if we check
    // the function's length (expected positional params), 0 or 1 means
    // object-style, 2+ means positional-style.

    let result;

    if (generateRaw.length <= 1) {
        // Modern ST: object-based params
        const options = {
            systemPrompt: systemPrompt,
            prompt: userPrompt,
        };

        if (responseLength && responseLength > 0) {
            options.responseLength = responseLength;
        }

        result = await generateRaw(options);
    } else {
        // Legacy ST: positional args — generateRaw(prompt, systemPrompt)
        // Note: legacy signature does not support responseLength override
        console.warn(
            '[Summaryception] Detected legacy generateRaw (positional args). ' +
            'Consider updating SillyTavern to July 2025+ for full feature support.'
        );
        result = await generateRaw(userPrompt, systemPrompt);
    }

    if (!result || typeof result !== 'string') {
        throw new ConnectionError(
            'generateRaw returned an empty or invalid response.',
            { retryable: true }
        );
    }

    return result;
}

// ─── Mode 2: Connection Profile ──────────────────────────────────────

/**
 * Uses ST's ConnectionManagerRequestService to send a request via a saved profile.
 * Requires SillyTavern with PR #3603 merged (March 2025+).
 * Full API key support requires staging with Issue #5348 fix (March 30, 2026+).
 *
 * IMPORTANT: sendRequest() expects messages as an array of {role, content} objects,
 * NOT as a generateRaw()-style options object. Passing {systemPrompt, prompt} as
 * the second argument causes the entire object to be stuffed into the message
 * content field, resulting in "Invalid input" / validation errors from the API.
 */
async function sendViaProfile(profileId, systemPrompt, userPrompt, responseLength = 0, signal = null) {
    if (!profileId) {
        throw new ConnectionError(
            'No Connection Profile selected. Please select one in Summaryception settings.',
            { retryable: false }
        );
    }

    const context = SillyTavern.getContext();
    const service = context.ConnectionManagerRequestService;

    if (!service) {
        throw new ConnectionError(
            'ConnectionManagerRequestService is not available. ' +
            'Your SillyTavern version may be too old. Requires ST with PR #3603 (March 2025+).',
                                  { retryable: false }
        );
    }

    if (typeof service.sendRequest !== 'function') {
        throw new ConnectionError(
            'ConnectionManagerRequestService.sendRequest() is not available. ' +
            'Please update SillyTavern to the latest staging version.',
            { retryable: false }
        );
    }

    try {
        // Build messages as proper {role, content} objects.
        // ST signature: sendRequest(profileId, prompt, maxTokens, custom?, overridePayload?)
        // The third argument is the response token limit and is sent as max_tokens.
        // Passing an options object there sent `max_tokens: {...}`, which strict
        // backends (LM Studio, koboldcpp) reject (issues #31, #49).
        // `custom` is left at ST's defaults: the profile's preset supplies sampling
        // settings, and text-completion profiles need their instruct template.
        const messages = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
        ];

        const requested = parseInt(responseLength, 10);
        const maxTokens = Number.isFinite(requested) && requested > 0 ? requested : LLM_DEFAULTS.profileMaxTokens;

        // Only the signal is set; ST merges it with its default request params.
        const raw = await service.sendRequest(profileId, messages, maxTokens, signal ? { signal } : undefined);

        // Debug: log what we actually got back
        console.log(MODULE_NAME, 'Profile sendRequest returned:', typeof raw, raw);

        // Handle various possible return types
        let result;
        if (typeof raw === 'string') {
            result = raw;
        } else if (raw?.content) {
            result = raw.content;
        } else if (raw?.message?.content) {
            result = raw.message.content;
        } else if (raw?.choices?.[0]?.message?.content) {
            result = raw.choices[0].message.content;
        } else if (raw?.data) {
            result = typeof raw.data === 'string' ? raw.data : JSON.stringify(raw.data);
        } else if (raw && typeof raw === 'object') {
            const str = JSON.stringify(raw);
            console.warn(MODULE_NAME, 'Unexpected return type from sendRequest:', str.substring(0, LLM_DEFAULTS.logPreviewLength));
            throw new ConnectionError(
                `Connection Profile returned unexpected type: ${typeof raw}. ` +
                `Preview: ${str.substring(0, 200)}. ` +
                `Please report this on the Summaryception GitHub.`,
                { retryable: false }
            );
        } else {
            throw new ConnectionError(
                'Connection Profile returned an empty or invalid response.',
                { retryable: true }
            );
        }

        if (!result || !result.trim()) {
            throw new ConnectionError(
                'Connection Profile returned an empty response.',
                { retryable: true }
            );
        }

        return result;

    } catch (error) {
        if (error instanceof ConnectionError) throw error;

        const msg = error?.message || String(error);
        const status = error?.status || error?.response?.status;

        if (status === 401 || msg.includes('401') || msg.toLowerCase().includes('unauthorized')) {
            throw new ConnectionError(
                `Connection Profile auth failed (401). This is likely the API key switching bug ` +
                `(ST Issue #5348). Update SillyTavern to staging (March 30, 2026+) to fix this. ` +
                `Original error: ${msg}`,
                { retryable: false, status: 401 }
            );
        }

        if (msg.includes('not found') || msg.includes('profile')) {
            throw new ConnectionError(
                `Connection Profile "${profileId}" not found. It may have been deleted. ` +
                `Please re-select a profile in Summaryception settings.`,
                { retryable: false, status: 404 }
            );
        }

        throw new ConnectionError(
            `Connection Profile request failed: ${msg}`,
            { retryable: true, status: status }
        );
    }
}

// ─── Mode 3: Ollama (Local) ─────────────────────────────────────────

/**
 * Send a request to a local Ollama instance using /api/chat.
 * Routes through ST's CORS proxy to avoid browser CORS restrictions.
 */
async function sendViaOllama(url, model, systemPrompt, userPrompt, signal = null) {
    if (!url) {
        throw new ConnectionError(
            'Ollama URL is not configured. Please set it in Summaryception settings.',
            { retryable: false }
        );
    }
    if (!model) {
        throw new ConnectionError(
            'Ollama model is not selected. Please select one in Summaryception settings.',
            { retryable: false }
        );
    }

    const baseUrl = url.replace(/\/+$/, '');
    const targetUrl = `${baseUrl}/api/chat`;

    let response;
    try {
        response = await fetchWithProxyFallback(targetUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: signal || undefined,
            body: JSON.stringify({
                model: model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt },
                ],
                stream: false,
                options: { temperature: LLM_DEFAULTS.ollamaTemperature },
            }),
        });
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        throw new ConnectionError(
            `Failed to connect to Ollama at ${baseUrl}. ` +
            `Set enableCorsProxy: true in config.yaml, or OLLAMA_ORIGINS=* on your Ollama instance. ${error.message}`,
            { retryable: !error.proxyDisabled }
        );
    }

    if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error');
        throw new ConnectionError(
            `Ollama request failed (${response.status}): ${errorText}`,
                                  { retryable: response.status >= 500, status: response.status }
        );
    }

    const data = await response.json();

    if (!data?.message?.content) {
        throw new ConnectionError(
            'Ollama returned an empty or invalid response.',
            { retryable: true }
        );
    }

    return data.message.content;
}

/**
 * Fetch available models from an Ollama instance.
 * @param {string} url - The Ollama base URL
 * @returns {Promise<Array<{name: string, size: number, modified_at: string}>>}
 */
export async function fetchOllamaModels(url) {
    if (!url) {
        throw new Error('Ollama URL is not configured.');
    }

    const baseUrl = url.replace(/\/+$/, '');
    const targetUrl = `${baseUrl}/api/tags`;

    let response;
    try {
        response = await fetchWithProxyFallback(targetUrl, {
            method: 'GET',
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (error) {
        throw new Error(
            `Failed to connect to Ollama at ${baseUrl}. ` +
            `Set enableCorsProxy: true in config.yaml, or OLLAMA_ORIGINS=* on your Ollama instance. ${error.message}`
        );
    }

    if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error');
        throw new Error(`Failed to fetch Ollama models (${response.status}): ${errorText}`);
    }

    const data = await response.json();

    if (!data?.models || !Array.isArray(data.models)) {
        throw new Error('Unexpected response format from Ollama /api/tags.');
    }

    return data.models;
}

// ─── Mode 4: OpenAI Compatible (Streaming) ──────────────────────────

/**
 * Send a request to any OpenAI-compatible endpoint using streaming.
 * Streaming avoids the non-streaming token ceiling (4096 on many providers)
 * and allows reasoning models to complete their full thinking + output.
 *
 * Routes through ST's CORS proxy for local endpoints.
 * Cloud endpoints skip the proxy since they have CORS headers.
 */
async function sendViaOpenAI(url, apiKey, model, systemPrompt, userPrompt, maxTokens, signal = null, onActivity = null) {
    if (!url) {
        throw new ConnectionError(
            'OpenAI Compatible URL is not configured. Please set it in Summaryception settings.',
            { retryable: false }
        );
    }
    if (!model) {
        throw new ConnectionError(
            'OpenAI Compatible model name is not set. Please enter one in Summaryception settings.',
            { retryable: false }
        );
    }

    const baseUrl = url.replace(/\/+$/, '');

    // Build the endpoint URL
    let endpoint = baseUrl;
    if (!endpoint.endsWith('/chat/completions')) {
        if (endpoint.endsWith('/v1')) {
            endpoint += '/chat/completions';
        } else if (!endpoint.includes('/chat/completions')) {
            endpoint += '/v1/chat/completions';
        }
    }


    const headers = {
        'Content-Type': 'application/json',
    };
    if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
    }

    // Use maxTokens from settings, default to 0 (no limit / provider default)
    const tokenLimit = maxTokens && maxTokens > 0 ? maxTokens : undefined;

    const requestBody = {
        model: model,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
        ],
        temperature: LLM_DEFAULTS.openaiTemperature,
        stream: true,
    };

    // Only include max_tokens if explicitly set
    if (tokenLimit) {
        requestBody.max_tokens = tokenLimit;
    }

    const body = JSON.stringify(requestBody);

    // Always try ST's CORS proxy first, then a direct request. Remote providers
    // are the ones most likely to fail a browser CORS check, so they must not
    // skip the proxy (PR #35, accidentally reverted in 96db242).
    let response;
    try {
        response = await fetchWithProxyFallback(endpoint, {
            method: 'POST',
            headers: headers,
            body: body,
            signal: signal || undefined,
        });
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        throw new ConnectionError(
            `Failed to connect to ${baseUrl}. ` +
            `Set enableCorsProxy: true in config.yaml, unless the endpoint allows browser requests (CORS). ${error.message}`,
            { retryable: !error.proxyDisabled }
        );
    }

    if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error');
        if (response.status === 401) {
            throw new ConnectionError(
                'OpenAI Compatible endpoint returned 401 Unauthorized. Check your API key.',
                { retryable: false, status: 401 }
            );
        }
        if (response.status === 403) {
            throw new ConnectionError(
                `OpenAI Compatible endpoint returned 403 Forbidden: ${errorText}`,
                { retryable: false, status: 403 }
            );
        }
        throw new ConnectionError(
            `OpenAI Compatible request failed (${response.status}): ${errorText}`,
                                  { retryable: response.status >= 500 || response.status === 429, status: response.status }
        );
    }

    // ─── Stream reading ──────────────────────────────────────────
    // Read SSE chunks and assemble the full response content.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let fullContent = '';
    let buffer = '';

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            onActivity?.();   // any chunk, reasoning included, shows the model is still working

            buffer += decoder.decode(value, { stream: true });

            // Process complete SSE lines
            const lines = buffer.split('\n');
            // Keep the last potentially incomplete line in the buffer
            buffer = lines.pop() || '';

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || !trimmed.startsWith('data:')) continue;

                const data = trimmed.slice('data:'.length).trim();
                if (data === '[DONE]') continue;

                try {
                    const parsed = JSON.parse(data);
                    const delta = parsed.choices?.[0]?.delta?.content;
                    if (delta) {
                        fullContent += delta;
                    }
                } catch (e) {
                    // Skip unparseable chunks (comments, keep-alive, etc.)
                }
            }
        }
    } finally {
        reader.releaseLock();
    }

    if (!fullContent.trim()) {
        throw new ConnectionError(
            'OpenAI Compatible endpoint returned an empty response (streaming).',
                                  { retryable: true }
        );
    }

    return fullContent;
}

/**
 * Test the connection to an OpenAI-compatible endpoint.
 * @param {string} url
 * @param {string} apiKey
 * @param {string} model
 * @returns {Promise<{success: boolean, message: string}>}
 */
export async function testOpenAIConnection(url, apiKey, model) {
    try {
        const result = await sendViaOpenAI(
            url,
            apiKey,
            model || 'test',
            'You are a test assistant.',
            'Respond with exactly: CONNECTION_OK',
            LLM_DEFAULTS.testMaxTokens
        );
        return {
            success: true,
            message: `Connection successful! Response: "${result.substring(0, LLM_DEFAULTS.testPreviewLength)}"`,
        };
    } catch (error) {
        return {
            success: false,
            message: `Connection failed: ${error.message}`,
        };
    }
}

// ─── Helpers ─────────────────────────────────────────────────────────

/**
 * Populate a <select> element with connection profiles using ST's built-in handler.
 * @param {HTMLSelectElement} selectElement - The dropdown to populate
 * @param {string} currentValue - The currently selected profile ID
 * @returns {boolean} - Whether population succeeded
 */
export function populateProfileDropdown(selectElement, currentValue) {
    try {
        const context = SillyTavern.getContext();
        const service = context.ConnectionManagerRequestService;

        if (service && typeof service.handleDropdown === 'function') {
            service.handleDropdown(selectElement);
            if (currentValue) {
                selectElement.value = currentValue;
            }
            return true;
        }

        console.warn(`${MODULE_NAME} handleDropdown not available.`);
        return false;
    } catch (error) {
        console.error(`${MODULE_NAME} Error populating profile dropdown:`, error);
        return false;
    }
}

/**
 * Get a human-readable name for the current connection source.
 * @param {object} settings
 * @returns {string}
 */
export function getConnectionDisplayName(settings) {
    switch (settings.connectionSource) {
        case SOURCE.DEFAULT:
            return 'Default (Main API)';
        case SOURCE.PROFILE:
            return `Profile: ${settings.connectionProfileId || '(none)'}`;
        case SOURCE.OLLAMA:
            return `Ollama: ${settings.ollamaModel || '(no model)'}`;
        case SOURCE.OPENAI:
            return `OpenAI: ${settings.openaiModel || '(no model)'}`;
        default:
            return 'Default (Main API)';
    }
}