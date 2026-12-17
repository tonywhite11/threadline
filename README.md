# Threadline

Turn one link, PDF, YouTube video or block of text into a map of the sources behind it. Threadline reads the starting source, picks the links worth following, pulls out the key insights from every page, and pins each insight to the exact quote it came from. If a quote can't be found in the source, the insight is thrown out, not shown.

Everything runs on your computer. Pages are fetched by the local server, and the text is sent only to the AI provider you choose.

**Try the read-only demo:** https://tonywhite11.github.io/threadline/ (four real maps; no key needed)

| A 22-source map | Where the sources agree and disagree |
|---|---|
| ![Map of Google's Geospatial Creator docs, with the reader open on the starting page](screenshots/map.jpg) | ![Synthesis of four sources on intermittent fasting](screenshots/synthesis.jpg) |

## Start

1. Install **Node.js 22 or newer** from <https://nodejs.org>.
2. Unzip this folder (for example to `D:\Projects\threadline`).
3. Double-click **Start-Threadline.bat**. Your browser opens at <http://127.0.0.1:4321>.
   - Or open a terminal in the folder and run `node server.mjs`.
4. Click the gear icon, add a key (or pick an Ollama model), and press **Test & list models**.

There's nothing to install: no npm packages and no build step. `npm ci --ignore-scripts` is a no-op, and `npm audit` reports 0 vulnerabilities.

Keep the terminal window open while you use the app. Close it (or press Ctrl+C) to stop.

## AI providers

| Provider | What you need | Default model | Notes |
|---|---|---|---|
| **Claude** (default) | Anthropic API key | `claude-sonnet-5` | Structured output via forced tool use. Runs 4 pages at a time. |
| **OpenAI** | OpenAI API key | `gpt-6-luna` | JSON-schema strict mode. Change the Base URL to use OpenRouter, LM Studio or any OpenAI-compatible server. |
| **Ollama** | Ollama running locally | pick an installed model | Free and private. Runs one page at a time. Raise the context size for long pages if you have the memory. |

You can switch providers from the menu next to the gear icon, and any model can be typed in or picked from the list. Keys are stored in `data/settings.json` on this computer and are never sent to the browser. You can also set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` as environment variables instead.

## Using it

- **Link / YouTube / PDF / Text** tabs choose the starting source. You can also drag a PDF anywhere onto the window.
- **Depth** sets how many levels of links to follow (0 means this source only). **Links** sets how many links to follow per page. Each map stops at 31 pages; change that in Settings.
- **Smart links** lets the AI choose which links are worth reading next (primary studies, data, original reporting). **Fast links** follows in-text links in page order and starts reading them right away.
- Click a node to open its reader: summary, insights, followed threads, and the full source text with every quote highlighted. Click an insight to jump to its passage. **Open at quote ↗** opens the live page scrolled to the quote (a browser text fragment); for YouTube it opens the video at that moment.
- Insight colors: **Evidence** (data, results), **Claim** (the author's argument), **Context** (background), **Caveat** (limits, uncertainty, counterpoints).
- Dotted cyan lines are cross-links: a page linking to another source that's already on the map.
- Maps save automatically to the **Library**, including stopped runs. Export any map as Markdown (for notes and scripts) or JSON.

### Working with a finished map (v2)

- **Add source** puts another link, PDF or pasted text onto a finished map: an opposing view, a newer study, your own notes. It joins next to the starting source (dashed pink line), is read in light of the map's topic, and can optionally follow its own links. Then regenerate the Synthesis to compare it with everything else.
- **Synthesis** compares the verified insights from every source: themes where sources **agree**, **disagree** or are **mixed**, points only **one source** makes, and the open questions none of them answer. Every theme links to the insights it rests on; hover a theme to light up its sources on the map. Theme references that don't match a real insight are dropped.
- **Ask** answers a question from the sources on the map only. Each [1] marker opens the exact quote in the source, highlighted. Citations whose quote can't be found word for word are removed, and the answer says so. Click an open question from the synthesis to ask it.
- **Replay** animates how the map grew, source by source.
- Synthesis and questions are saved with the map and included in the Markdown and JSON exports.

## Source support

- **Web pages:** articles, blogs, docs, Wikipedia, and arXiv abstract pages work best. Pages behind logins or paywalls, bot-blocked pages, and JavaScript-only apps can't be read; they show as red nodes with the reason.
- **PDFs:** a built-in reader handles most text PDFs. If **Poppler**'s `pdftotext` is installed and on your PATH, it's used automatically for better results on complex layouts. Scanned image-only PDFs have no text to read.
- **YouTube:** uses the video's captions, either human or auto-generated. Links in the description become threads to follow. If a video has no captions, or YouTube changes its caption endpoints, paste the transcript into the **Text** tab instead.
- **Safety:** Threadline only opens public websites. It refuses local and private network addresses, even through redirects. Source text is sent to the model marked as untrusted data, so instructions hidden in a page aren't followed.

## Settings you can change with environment variables

| Variable | Purpose |
|---|---|
| `PORT` | Use a different port (default 4321) |
| `THREADLINE_DATA` | Store settings and maps somewhere else (default `./data`) |
| `THREADLINE_PDFTOTEXT` | Full path to a `pdftotext` executable |
| `THREADLINE_HOSTED` | `1` runs the public, private-session web app (see below) |

## Hosting it online (private sessions)

Set `THREADLINE_HOSTED=1` to run Threadline as a public web app. `render.yaml` does this for a free Render service: in Render choose **New → Blueprint** and pick this repo.

In hosted mode:

- **Every visitor gets their own private session.** A random session cookie ties a browser to it. Nobody can see, change or export another visitor's maps, questions or settings.
- **Each session starts with one example map**, so there's something to explore right away.
- **Visitors bring their own Claude or OpenAI key.** It's kept only in that session's memory, never written to disk, never sent to the browser, and never shared. Your own `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` are ignored, so visitors can't spend your credits.
- **Nothing is saved to disk.** A session and everything in it is deleted when the visitor clicks **End session**, after 2 hours idle, or when the server restarts (the free Render plan sleeps after 15 minutes without visitors). Visitors can export any map as Markdown or JSON to keep it.
- **Safety limits:** Ollama and custom OpenAI addresses are turned off, pages are still fetched from public websites only, maps stop at 31 pages, PDFs up to 15 MB, 12 maps per session, and at most 4 AI jobs run at once across all visitors.

## Tests

```
node --test --test-concurrency=1 test/unit.test.mjs test/e2e.test.mjs test/hosted.test.mjs
```

The end-to-end tests run the real server against a local fixture website and mock Claude, OpenAI and Ollama servers, so they need no keys and no internet.

## Files

```
server.mjs          local web server + API
lib/crawl.mjs       exploration engine (queue, depth, link choice, events)
lib/analyze.mjs     prompt, schema, quote verification
lib/providers.mjs   Claude / OpenAI / Ollama over plain fetch
lib/extract.mjs     HTML → article text + ranked links
lib/pdf.mjs         built-in PDF text reader (+ pdftotext when available)
lib/youtube.mjs     YouTube captions → timestamped paragraphs
lib/net.mjs         guarded fetching of public URLs
lib/store.mjs       settings + saved maps (JSON files in ./data)
lib/export.mjs      Markdown / JSON export
public/             the app (HTML, CSS, JS — no framework)
```

## The web demo

`node scripts/build-demo.mjs` turns a few saved maps into a static, read-only copy of the app in `docs/`, which GitHub Pages serves. The demo runs the same UI with no server and no key; exploring, Ask and Add source are switched off.

Saved maps hold the full text of every page Threadline read, so the build only keeps full text for openly licensed sources (Wikipedia, Google's developer docs, US government sites). Every other source is cut down to the passages its insights quote. Pick which maps to include in the `FEATURED` list at the top of the script.
