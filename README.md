# 🧠 Summaryception

### Layered Recursive Memory for SillyTavern

> Your AI remembers **thousands of turns** in under **20k tokens**. No context bloat. No lost plot threads. No compromises.

Summaryception is a non-destructive, context-aware memory system for [SillyTavern](https://github.com/SillyTavern/SillyTavern) that replaces brute-force context stuffing with intelligent layered summarization. It keeps your most recent turns verbatim while compressing older conversation into ultra-compact summary snippets — organized in recursive layers that scale indefinitely.

---

## 📥 Installation

### Requirements

- **SillyTavern 1.16.0+** (release or staging). Older versions use an incompatible `generateRaw` signature and will not work correctly.

### From SillyTavern UI
1. Open **Extensions** → **Install Extension**
2. Paste: `https://github.com/Lodactio/Extension-Summaryception`
3. Click Install
4. Find **🧠 Summaryception** in Extensions settings

### Manual
```bash
cd SillyTavern/data/default-user/extensions/third-party/
git clone https://github.com/Lodactio/Extension-Summaryception
```
Restart SillyTavern and enable the extension.

### That's it

The defaults work out of the box: Summaryception summarizes with your current SillyTavern connection, waits until the context fills, and places the memory where prompt caching keeps working. The only setting it follows is SillyTavern's own **Context Size** (and Response Length), set in the AI Response Configuration panel; with Chat Completion that's the preset sidebar. Everything else is optional tuning.

---

## 📑 Contents

- [The Problem](#-the-problem)
- [The Solution](#-the-solution)
- [How It Works](#-how-it-works)
  - [The "Ception" — Recursive Layer Promotion](#the-ception--recursive-layer-promotion)
  - [Snippets Remember Their Sources](#snippets-remember-their-sources)
- [The Math](#-the-math)
- [Non-Destructive Ghost Mode](#-non-destructive-ghost-mode)
- [Clean Prompt Isolation](#-clean-prompt-isolation)
- [Context-Aware Incremental Summaries](#-context-aware-incremental-summaries)
- [Resilient API Handling](#%EF%B8%8F-resilient-api-handling)
- [Backlog Detection](#-backlog-detection)
- [Configuration](#%EF%B8%8F-configuration)
  - [Summarization Pacing](#summarization-pacing)
  - [Other Controls](#other-controls)
  - [Injection Placement](#injection-placement)
  - [Prompt Presets](#prompt-presets)
- [Connection Settings](#-connection-settings)
- [Built-in Tools](#%EF%B8%8F-built-in-tools)
- [Why This Works Better](#-why-this-works-better)
- [Community Forks](#community-forks)
- [Credits](#-credits)
- [License](#-license)

---

## ✨ The Problem

Every roleplayer hits the same wall:

| Approach | What happens |
|---|---|
| **No summary** | Context fills up → hard truncation → everything before the cutoff is **gone forever** |
| **Basic summarization** | Lossy single summary → important details vanish → you compensate by keeping 20+ verbatim turns → context still bloats |
| **More verbatim turns** | 20 turns × 1,500 tokens = 30k tokens of mostly atmospheric prose the LLM has to process → attention degrades → coherence drops anyway |

The conventional wisdom — *"keep more raw turns"* — is a band-aid for bad compression.

## 💡 The Solution

Summaryception flips the approach: **compress aggressively, lose nothing.**

A context-aware summarizer prompt examines each batch of turns against what's *already been summarized*, outputting only the **narrative delta** — new plot points, state changes, character decisions. Nothing repeated, nothing lost.

**Real example** — 3 turns, ~5,200 raw tokens, compressed to:

> *Alina kisses Lodactio; he reciprocates; she grows to human size, straddling him; she squeezes his crotch and intends to undo his pants.*

**27 tokens. 125:1 compression. Every plot-relevant beat preserved.**

And because each snippet is written with knowledge of all previous snippets, they get *more efficient over time* — the summarizer doesn't re-establish characters, settings, or relationships that are already recorded. Early snippets might be 40 tokens. By snippet 10, you're seeing 15-token summaries.

---

## 🔄 How It Works

```
YOUR CHAT (e.g., 1,000 turns)
│
│  Turns 1-990: Ghosted (hidden from LLM, still readable by you)
│  Turns 991-1,000: Kept VERBATIM (10 most recent assistant turns)
│
│  The ghosted turns have been compressed into:
│
│  ┌──────────────────────────────────────────┐
│  │  LAYER 2+ (Deep Memory)                  │
│  │  Ultra-compressed summaries of the layer │
│  │  above. Each Layer 2 snippet covers ~27  │
│  │  turns, Layer 3 ~81, and so on           │
│  ├──────────────────────────────────────────┤
│  │  LAYER 1 (Meta-Summaries)                │
│  │  Compressed summaries of Layer 0         │
│  │  Each covers ~9 turns                    │
│  ├──────────────────────────────────────────┤
│  │  LAYER 0 (Turn Summaries)                │
│  │  Direct summaries of conversation turns  │
│  │  Each covers ~3 turns                    │
│  ├──────────────────────────────────────────┤
│  │  VERBATIM TURNS (most recent 10)         │
│  │  Sent word-for-word to the LLM           │
│  └──────────────────────────────────────────┘
│
│  Total context: ~11k tokens
│  Total narrative coverage: EVERYTHING
```

A **turn** here means one assistant reply together with the user message before it. The verbatim limit and batch size count assistant replies.

**When** the older turns get compressed is up to you. By default (**Cache Maximizer**), Summaryception lets the chat grow until the next turn would no longer fit in your SillyTavern **Context Size**, then compresses everything except the 10 most recent turns in one go. Your prompt stays the same between those moments, so prompt caching keeps working, and nothing ever falls out of the context. If you'd rather keep the prompt small at all times (for example for a small local model with a large context window), choose **Every N turns** or **Token limits** in Summarization Pacing, or lower Context Size (in SillyTavern's AI Response Configuration panel: for Chat Completion that's the preset sidebar).

### The "Ception" — Recursive Layer Promotion

When a layer goes over its limit (default: 20 snippets), the oldest snippets are promoted to the next deeper layer:

1. **Seed promotion** — The very first time a deeper layer opens, the oldest snippet is promoted **directly** as a seed, no LLM call, preserving maximum information as the foundation for that layer.
2. **Subsequent promotions** — Additional overflow snippets (default: 3 at a time) are summarized together against the destination layer's existing content (including the seed) as prior context.
3. **Cascade** — If the destination layer also fills up, the process repeats, creating Layer 2, Layer 3, etc.

Each layer multiplies the turn coverage per snippet while maintaining coherent narrative continuity. The deepest allowed layer (set by **Maximum Layer Depth**, default 5, so Layers 0–4) is never promoted further: it keeps growing past the per-layer limit.

### Snippets Remember Their Sources

Since 6.3, every snippet knows which chat turns it covers, and a merged snippet knows which snippets it was made from. Merged-away snippets aren't thrown away: they're kept in the chat's metadata (a 1,000-turn chat adds roughly 150 KB). That's what lets you:

- **Regenerate any snippet** — Layer 0 from its messages, deeper ones from their original input
- **Delete a deeper snippet without losing turns** — its sources go back to the layer below and are merged again later
- **Keep memory honest when the chat changes** — deleted messages, inserted messages, edited messages and branches are followed through every layer; deeper snippets built from changed turns are marked ⚠️ until you regenerate them
- **See the whole tree** — in the Snippet Browser, open *Made from N snippets* under any deeper snippet to see what it was built from, all the way down to the turns

Snippets merged before 6.3 didn't record their sources; they keep working but can't be rebuilt individually.

---

## 📊 The Math

*Using ~70 tokens per snippet as a working median, and ~700 tokens per verbatim assistant turn. Actual snippets range from ~30 tokens (late-layer, minimal delta) to ~100 tokens (early context establishment). Your results will vary based on narrative density.*

### Default Settings (10 verbatim turns, 20 snippets/layer, 3 turns/batch, 3 snippets/promotion, 5 layers)

Each promotion merges 3 snippets into 1, so each layer multiplies turn coverage by 3×.

| Layer | Snippets | Turns per Snippet | Total Turns Covered | ~Tokens |
|---|---|---|---|---|
| Verbatim | 10 turns | — | 10 | ~7,000 |
| Layer 0 | 20 | 3 | 60 | ~1,400 |
| Layer 1 | 20 | 9 | 180 | ~1,400 |
| Layer 2 | 20 | 27 | 540 | ~1,400 |
| Layer 3 | 20 | 81 | 1,620 | ~1,400 |
| Layer 4 | 20 | 243 | 4,860 | ~1,400 |
| **Total** | — | — | **~7,270 turns** | **~14,000 tokens** |

> **Over 7,000 turns of narrative history in ~14k tokens** — and Layer 4 keeps absorbing older history beyond that, at ~70 tokens per 243 turns.

### Conservative Estimate (smaller snippets at deeper layers)

In practice, deeper layers produce shorter snippets as they compress already-compressed material. A more realistic breakdown:

| Layer | Snippets | Turns per Snippet | ~Tokens/Snippet | ~Layer Tokens |
|---|---|---|---|---|
| Verbatim | 10 turns | — | — | ~7,000 |
| Layer 0 | 20 | 3 | ~80 | ~1,600 |
| Layer 1 | 20 | 9 | ~70 | ~1,400 |
| Layer 2 | 20 | 27 | ~60 | ~1,200 |
| Layer 3 | 20 | 81 | ~50 | ~1,000 |
| Layer 4 | 20 | 243 | ~40 | ~800 |
| **Total** | — | — | — | **~13,000 tokens** |

> **~7,000 turns in ~13k tokens.** The raw conversation? Roughly **10–17 million tokens.** That's a compression ratio approaching **1,000:1**.

For comparison, most roleplayers hit 17,500 tokens by **turn 10** with verbatim context. Summaryception uses less than that budget to remember **seven thousand**.

Raise **Max Snippets per Layer** to trade tokens for detail: at 30 per layer, the same five layers cover ~10,900 turns in ~17.5k tokens.

---

## 👻 Non-Destructive Ghost Mode

Summaryception never deletes your messages. Summarized turns are **ghosted** — hidden from the LLM context but fully visible and readable in your chat UI. Scroll up anytime to read the original prose.

- 👻 Ghosting uses SillyTavern's native `/hide`, so ghosted messages show the usual hidden-message ghost icon
- Messages you hid yourself, `/comment` notes and tool-call records are never marked as ghosted
- 📌 Pinned messages are never hidden (see **Pin Messages** under Built-in Tools)
- Clear Memory unhides only what Summaryception hid; everything else that was hidden stays hidden
- Your chat file is never modified destructively

Using another extension that also hides or manages messages (QVink, MemoryBooks, etc.)? Turn on **Disable Message Hiding**: newly summarized turns stay visible in the chat, and Summaryception leaves them out of the prompt as it is built, so the model sees the summary instead. Messages that were already hidden stay hidden.

---

## 🧹 Clean Prompt Isolation

With the **Default** connection source, the summarizer request is sent with SillyTavern's raw generation call, which contains only Summaryception's own system prompt and the passage to summarize — none of your preset's prompts, character instructions or scenario text. The **OpenAI Compatible** and **Ollama** sources send their own minimal request and never touch your preset. **Connection Profile** is not isolated (see [Connection Settings](#-connection-settings)).

This means:
- ✅ No 4k tokens of story-writing instructions competing with a 200-token summarization task
- ✅ Budget models perform like premium models on the focused extraction task
- ✅ Your preset and its prompt toggles are never changed

---

## 🔁 Context-Aware Incremental Summaries

This is the core innovation. The summarizer prompt receives:

| Variable | Contents |
|---|---|
| `{{player_name}}` | Your active persona name |
| `{{context_str}}` | **Everything already recorded** — for new turns, all existing snippets (deepest layer first); for a promotion, the destination layer and every deeper layer. With **Don't summarize pinned messages** on, new turns also get the pinned messages up to that point, in front |
| `{{story_txt}}` | The new passage to summarize. Each line starts with the speaker's name (e.g. `Seraphina:`), or `Player:` / `Assistant:` if **Label speakers by name** is off (Prompts section; on for new installs, off for installs updated from before 5.6). Regex extension scripts marked **Alter Outgoing Prompt** are applied to each message first, as in the main prompt; turn off **Apply regex scripts to summarizer input** to send the raw text |

The instruction: *"Summarize only necessary elements to coherently continue the Prior Context. Exclude anything already covered."*

This means:
- **Snippet 1** has to establish characters, setting, relationships (~80–100 tokens)
- **Snippet 5** only records new events — characters and setting are established (~50–70 tokens)
- **Snippet 10** is pure narrative delta — just what changed (~30–50 tokens)
- **Layer promotions** work the same way — each promotion summarizes against the destination layer and the layers below it

Every summary is a **minimal diff**, not a redundant recap.

---

## 🛡️ Resilient API Handling

- **Exponential backoff** with jitter for rate limits (429) and server errors (500/502/503/504)
- **Retry-After header** respected when the server provides one
- Retries up to 5 times with delays from 2s → 60s
- **Request Timeout** (Summarizer Connection, default 2 minutes, up to 30 minutes or Off). With OpenAI Compatible the wait restarts whenever the model sends anything, reasoning included, so a slow local model that's still thinking isn't cut off; other sources must finish within the time. A timed-out request is cancelled before the retry, so a local server isn't left working on duplicates. Default (SillyTavern's connection) can't be cancelled, and Ollama (not streamed) may keep running after a cancel through the proxy, so their timeouts aren't retried
- **Stop** cancels the running request and ends a catch-up
- **Failed batches are never ghosted** — turns stay visible for the next attempt
- Network errors, timeouts, and empty responses are all handled gracefully
- During a backlog catch-up, 3 failures in a row pause the run; progress is kept and it resumes on the next message. A timeout with Default or Ollama ends the run straight away
- **Strip Patterns** remove reasoning-model artifacts (`<thinking>`, `<output>`, channel tags) from the summarizer's output

---

## 📦 Backlog Detection

Opening an existing chat, or lowering the verbatim limit? When more than two batches' worth of turns (default: 6 assistant turns) are waiting past the verbatim limit (in the Cache Maximizer and Token limits modes: when the chat was already overflowing, see below), Summaryception offers you a choice:

| Option | What it does |
|---|---|
| **Process Entire Backlog** | Summarizes everything with a progress bar; **Stop** cancels |
| **Skip Backlog** | Ignores old turns, only tracks new ones going forward |
| **Just One Batch** | Processes a single batch now, handles the rest incrementally |

Progress is saved continuously — cancel anytime and pick up where you left off.

In the Cache Maximizer modes a large burst is expected, so the prompt only appears when the chat was already overflowing (SillyTavern had dropped turns from the prompt); otherwise they summarize down without asking. Token limits works the same way.

---

## ⚙️ Configuration

All settings are in the SillyTavern Extensions panel under **🧠 Summaryception**. The top of the panel holds the everyday controls (Enable, Pause, Force Summarize, Stop, Layer Stats); everything else is in collapsible sections:

| Section | Contents |
|---|---|
| 🗂️ **Memory** | Snippet Browser, Injection Preview, Next Turn Summary Input, Import / Export / Clear Memory |
| 🔌 **Summarizer Connection** | Connection source and its settings, response length, request timeout |
| 🔄 **Summarization Pacing** | Summarize When mode, verbatim turns or tokens, batch size, delay after reply, layer settings |
| 📍 **Injection** | Where the summary goes in the prompt, wrapper template |
| ✏️ **Prompts** | System prompt, prompt preset and saved custom prompts, user prompt, speaker names, regex scripts, pinned messages in summaries, merge prompts by layer, strip patterns |
| 🧰 **Compatibility & Maintenance** | Disable Message Hiding, Repair Orphans, Reset to Defaults, debug logging |

### Summarization Pacing

**Summarize When** picks what starts summarizing:

| Mode | Summarizes when… | …down to |
|---|---|---|
| **Cache Maximizer (keep turns)** (default) | the next turn wouldn't fit and SillyTavern would start dropping turns from the prompt | Verbatim Assistant Turns, in one go |
| **Cache Maximizer (keep tokens)** | same | Verbatim Tokens, in one go |
| **Token limits** | unsummarized history grows past Verbatim Tokens + Allowed Growth | Verbatim Tokens, in one go |
| **Every N turns** | you're past your verbatim turns, a batch at a time | Verbatim Assistant Turns |

Installs from before 6.6 keep Every N turns (and their injection placement) until you change it.

The Cache Maximizer modes measure the real prompt of each reply with SillyTavern's tokenizer and compare it to your **Context Size minus Response Length** (chat and text completion both), so the trigger follows whatever you set in SillyTavern: there's nothing to tune. Both sliders live in the AI Response Configuration panel (the left sidebar). With Chat Completion they're part of your preset (**Context Size** and **Max Response Length**); with Text Completion they're at the top of the same panel (**Context (tokens)** and **Response (tokens)**). Because the start of the chat history and the memory block only change when a burst runs, prompt caching keeps working for every turn in between (pair it with a cache-friendly [injection placement](#injection-placement) such as Top of chat history), and SillyTavern never has to trim turns one by one (which breaks the cache every turn). With Chat Completion each message is counted exactly as SillyTavern counts it for its own trimming (same tokenizer, same per-message overhead). The trigger also keeps room for the parts of the prompt outside the chat that grew over the last few turns, such as World Info entries activating, the Author's Note or vector results, and the line under the dropdown shows that room when it matters. A line under the dropdown shows the last prompt's size against the budget, or the unsummarized history in Token limits mode. The first reply after opening a chat is measured before the Cache Maximizer can act. If the prompt is full even with only your verbatim turns left (a huge character card, lots of World Info, a small context), it warns once instead of summarizing.

A chat that was already overflowing when you switch modes gets the usual catch-up prompt.

| Setting | Default | Description |
|---|---|---|
| Summarize When | Cache Maximizer (keep turns) | See above |
| Verbatim Tokens to Keep | 8,000 | Token modes: recent history kept word-for-word after summarizing (whole turns, at least one; pinned messages don't count) |
| Allowed Growth Before Summarizing | 4,000 | Token limits mode: how far unsummarized history may grow past Verbatim Tokens before it's summarized back down |
| Verbatim Assistant Turns to Keep | 10 | Recent assistant turns kept word-for-word |
| Turns per Summary Batch | 3 | Oldest turns summarized together into one snippet (all modes) |
| Delay After Reply | Off | Extra wait after a reply before summarizing (up to 5 minutes), e.g. so it runs while you write. Summarizing always waits until SillyTavern has finished generating, including continues, group replies and tool calls; a new reply restarts the wait |
| Max Snippets per Layer | 20 | Max snippets before promoting to next layer |
| Snippets per Promotion | 3 | How many snippets merge on promotion |
| Maximum Layer Depth | 5 | Number of layers (Layer 0 to Layer 4 by default) |

### Other Controls

| Setting | Default | Description |
|---|---|---|
| Pause Summarization | Off | Stops summarizing new turns but keeps injecting existing memory, so the prompt stays cache-friendly. Force Summarize still works while paused |
| Quiet Notifications | Off | Hides the routine pop-ups from automatic summarization (summarizing, saved, layer promotions, retries). Errors, and pop-ups that answer something you clicked, still show |
| Disable Message Hiding | Off | Summarize and exclude turns from context without hiding them in the chat (see [Ghost Mode](#-non-destructive-ghost-mode)) |
| Summarizer Response Length | 0 | Max response tokens for the Default and Connection Profile sources. 0 = your preset's value (Default) or 4096 (Connection Profile). OpenAI Compatible has its own Max Tokens field |
| Request Timeout | 2m | How long to wait for the summarizer (up to 30 minutes, or Off). See Resilient API Handling above |
| Debug Mode / Trace Mode | Off | Verbose browser-console logging; Trace needs Debug on |

**Reset to Defaults** restores pacing, injection placement, prompts (including merge prompts by layer, speaker names and regex), strip patterns, response length, request timeout and debug settings. It keeps your memory, saved custom prompts, connection settings, Quiet Notifications and Disable Message Hiding.

### Injection Placement

The **📍 Injection** section controls where the summary block is placed in the prompt:

| Setting | Default | Options |
|---|---|---|
| Position | Top of chat history | Top of chat history, In-chat @ depth, After main prompt, Before main prompt |
| Depth | 12 | Messages back from the newest one (in-chat only, 0–100) |
| Place after pinned messages | Off | Top of chat history only: pinned turns first, then the memory |
| Role | User | User, System, Assistant (in-chat and top of chat history) |
| World Info scan | Off | Let lorebook keywords in the summary trigger entries |

**How placement affects attention and prompt caching:**

- **Top of chat history (default)** puts the summary before the oldest message still sent, so the prompt stays unchanged between summary updates. This is the best choice for prompt caching (paid APIs, local KV cache), and pairs with the default Cache Maximizer pacing. If the context fills up, the oldest messages are dropped first, and this block with them; the Cache Maximizer [pacing modes](#summarization-pacing) summarize before that happens.
- **In-chat @ depth** (12 by default) keeps the summary close to the latest turns, where small models reliably use it without it crowding out those turns. The cost is caching: the block moves with every new turn, so the summary and the messages after it are processed again on most turns. Lower depths re-process fewer messages per turn but sit closer to the model's focus. Installs from before 6.6 keep this placement.
- **Before / After main prompt** keep the summary in the system area, outside the conversation, and are just as cache-friendly. In Text Completion mode they need `{{anchorBefore}}` / `{{anchorAfter}}` in your context template.
- **Place after pinned messages** (with Top of chat history) keeps your pinned turns ahead of the summary: pinned turns, then the memory, then the unsummarized turns. Useful to keep an opening scene word for word before everything that was summarized after it. It is just as cache-friendly, since the memory only moves when more is summarized, and the pinned turns before it stay cached even then. The memory is sent as a narrator message (a system message in Chat Completion, no name prefix in Text Completion), so Role doesn't apply.
- **`{{summaryception}}` in a message** places the memory exactly there, whatever the position setting says. Type it into any message, for example a pinned one or a `/sys` note: every prompt gets the current memory in its place, while the message itself keeps the macro. A message holding it is never hidden. If several messages hold it, the first one gets the memory. Remove the macro to go back to the chosen position.

In every position, a summary update re-processes the whole chat history, because the oldest turns are hidden at the same moment. Use **Restore Recommended Placement** to return to the default.

### Prompt Presets

| Preset | Best For | Focus |
|---|---|---|
| **Narrative Fact Extractor** (default) | Most chats | Interactions, dialogue tone, relationships, motivations, names, places, time, plot threads |
| **Narrative State** | Character RP, drama, thrillers, romance | Interactions, emotions, relationships, atmosphere, subtext |
| **Game State** | Roguelites, strategy, mechanical games | Plot points, quests, locations, interactables, state changes |
| **Custom** | Your own prompt | Whatever you write |

The preset sets the summarizer **user prompt**. Select one from the dropdown in Prompts, or edit the prompt directly — it auto-switches to Custom. The dropdown shows Custom whenever the prompt text doesn't match a preset, so it always tells you what's actually being sent. Custom prompts can be saved under a name, reloaded, deleted, and exported or imported as `.txt` files.

Plus fully customizable:
- 📝 Summarizer system prompt
- 📝 Summarizer user prompt (with `{{player_name}}`, `{{context_str}}`, `{{story_txt}}` variables)
- 📝 Merge prompts by layer — optionally give merges into a particular layer their own prompt (e.g. keep Layer 3 to major events only). Empty layers use the user prompt
- 📝 Injection wrapper template (in the Injection section; `{{summary}}` becomes a numbered list of snippets, deepest layer first)
- 📝 Strip patterns (one per line)

---

## 🔌 Connection Settings

Summaryception can use different backends for summarization, independent of your main chat connection:

| Source | Description |
|---|---|
| **Default** | Uses SillyTavern's active connection — simplest setup |
| **OpenAI Compatible** | Direct endpoint with URL, API key, model and max tokens — bypasses all ST formatting. Works with LM Studio, KoboldCPP, vLLM, text-generation-webui, OpenRouter, etc. Has a **Test Connection** button |
| **Ollama** | Local Ollama instance with model browser |
| **Connection Profile** | Uses an ST Connection Profile (⚠️ inherits preset formatting — may degrade summary quality) |

> 💡 **Recommended:** Use **Default** or **OpenAI Compatible** for cleanest results. Connection Profiles inject preset formatting into summary requests, which can cause the model to roleplay instead of summarize.

> 🌐 **OpenAI Compatible and Ollama** are called from your browser. Summaryception goes through SillyTavern's CORS proxy (`enableCorsProxy: true` in `config.yaml`) and falls back to a direct request, which only works if the server allows browser requests: enable CORS in LM Studio's server settings, or set `OLLAMA_ORIGINS=*` for Ollama.

---

## 🗂️ Built-in Tools

- **Layer Stats** — Always-visible overview of snippet counts per layer and ghosted message count
- **Injection Preview** — See exactly what gets sent to the LLM
- **Next Turn Summary Input** — The turns the next Layer 0 summary will be fed (`{{story_txt}}`), after regex scripts, with which turns they are, whether they're due yet, and how many messages your regex changed
- **Snippet Browser** — Browse, edit, regenerate, and delete individual snippets across all layers. Each snippet shows the turns it covers and, for deeper layers, how many snippets it was made from (🌱 marks a seed snippet, ✎ one you edited by hand). Deeper snippets can be expanded into a tree of the snippets they were made from. Every snippet can be regenerated: Layer 0 from its chat messages, deeper ones from the snippets they were made from. Deleting a deeper snippet offers to put those snippets back in the layer below, so nothing drops out of memory. ⚠️ marks a snippet built from turns that have since been deleted or edited; regenerating it rebuilds what changed underneath first
- **Export/Import** — Save the current chat's memory as JSON. Importing into the same chat restores it. Importing into a different chat (e.g. continuing a story in a fresh chat) offers to carry the snippets over as earlier history: they keep their layers, and the new chat's own messages stay visible and are summarized normally. Importing again replaces previously imported snippets instead of duplicating them; the Snippet Browser labels them *imported*. Exports include each snippet's sources, so imported deeper snippets can still be regenerated
- **Force Summarize** — Summarize down to your verbatim turns (or verbatim tokens, in the token modes) now, even while paused
- **Stop** — Cancel the running request and end a catch-up or burst; progress is saved
- **Repair Orphans** — Find assistant messages left hidden without a Summaryception marker (for example after an interrupted run) and, after you confirm, unhide them. Comments and tool-call records are never touched; messages you hid yourself look the same as orphans, so check the list it shows
- **Pin Messages** — The 📌 button on a message (or `/sc-pin [index]`) keeps it visible forever. A pinned message is still summarized with its neighbours, so memory stays complete, but it stays in the prompt word for word and doesn't count toward your verbatim turns. To avoid repeating pinned messages in the summaries, turn on **Don't summarize pinned messages** in Prompts: the summarizer then gets them as context, in front of `{{context_str}}`, instead of summarizing them. Unpinning (`/sc-unpin [index]`) hides it again if it's already been summarized
- **Deleting Messages** — Delete messages normally and Summaryception follows: snippets whose turns are all gone are removed, snippets that lost some of their turns are re-summarized in place, and everything after shifts to match. Deeper snippets built from deleted turns are marked ⚠️ for regenerating. Branching trims memory the same way: deeper snippets that reach past the branch point are taken apart into what they were made from. Snippets merged before 6.3 didn't record their sources, so they show as *older merge, can't be rebuilt*. Inserting messages mid-chat (e.g. `/sendas at=`) is handled too
- **Editing Messages** — Edit (or swipe) a message that's already been summarized and the snippet covering it is re-summarized; deeper snippets built from it are marked ⚠️. Edits made while Summaryception wasn't watching are caught next time the chat opens. Snippets you've edited by hand are never overwritten automatically: they're marked ⚠️ and left for you to regenerate
- **Slash Commands** — `/sc-status` (layer status), `/sc-preview` (the block that would be injected), `/sc-clear` (clear this chat's memory and unghost its messages), `/sc-pin` / `/sc-unpin` (pin or unpin a message; defaults to the last one)

---

## 🧠 Why This Works Better

| | Traditional Summary | Summaryception |
|---|---|---|
| **Compression** | ~10:1, lossy | ~125:1 per snippet, plot-relevant beats kept |
| **Context at turn 100** | 30k+ tokens or truncated | ~9k tokens |
| **Context at turn 1,000** | Impossible without truncation | ~11k tokens |
| **Context at turn 10,000** | Literally impossible | ~15k tokens |
| **Lost information** | Lots — hedged by keeping more raw turns | Minimal — the summarizer records every state change, not prose |
| **Coherence over time** | Degrades as context grows | Stable indefinitely |
| **Works with budget models** | Poorly — needs powerful summarizer | Excellently — prompt does the heavy lifting |

*Context figures are the size right after summarizing (always, with Every N turns). With the default Cache Maximizer, the prompt grows up to your Context Size between summaries and drops back to about these sizes each time.*

---

## Community Forks

These forks extend Summaryception with specialized features. They use the same internal module name, so **install only one at a time** — your existing settings and per-chat memory will carry over.

### [Per-Character Memory Banks](https://github.com/dogoo9/Extension-Summaryception) by dogoo9

Keeps separate summary memory for each character card in the same chat. Useful for group chats or stories where you switch between characters and don't want their memories bleeding together.

### [Lorebook Ingestion](https://github.com/jeromehbonaparte-star/Extension-Summaryception-Lorebook) by Romuromylus

Automatically extracts stable facts (character traits, locations, items) from summaries and proposes them as World Info entries. Summaries handle events and state changes; lorebook entries handle things that should never be forgotten across layers. Includes a review queue so nothing gets written without your approval.

### [Verdash's Summaryception](https://github.com/vadash/Extension-Summaryception) By Verdash

Highly Polished Summaryception with many requested features by the community and superior context management.

---

## 🤝 Credits

Built with frustration at context limits and love for long-form roleplay.

If this saves your 500-turn adventure from amnesia, consider starring the repo. ⭐

---

## 📄 License

AGPL-3.0