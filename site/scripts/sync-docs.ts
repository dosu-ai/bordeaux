import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import sharp from "sharp";
import { extractHomeCards, navigation, renderPage, sources } from "./docs-source.ts";
import { SITE } from "../site.config.ts";

const files = ["docs", "skills"].flatMap(dir =>
  readdirSync("../" + dir, { recursive: true, encoding: "utf8" }).map(file => dir + "/" + file));
const pages = sources(files);
const read = (file: string) => readFileSync("../" + file, "utf8");
const sidebar = navigation(read("docs/README.md"), pages);
const content = "src/content/docs";
rmSync(content, { recursive: true, force: true });
mkdirSync(content, { recursive: true });
mkdirSync("src/generated", { recursive: true });
writeFileSync("src/generated/sidebar.json", JSON.stringify(sidebar, null, 2));
for (const file of readdirSync("public")) {
  if (file.endsWith(".md")) rmSync("public/" + file);
}
cpSync("../docs/media", "public/media", { recursive: true });
await sharp("public/media/inspect.gif").webp().toFile("public/media/inspect.webp");

function escapeHtml(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineCode(text: string) {
  return escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>");
}

function renderLandingHtml(base: string, rawHome: string, toolCount: number) {
  const media = `${base}/media/inspect`;
  const cards = extractHomeCards(rawHome);
  const cardTags = ["01 · Start", "02 · Deploy", "03 · Integrate", "04 · Reference"];
  const cardsHtml = cards
    .map((card, i) => {
      const tag = cardTags[i] ?? `${String(i + 1).padStart(2, "0")} · Guide`;
      return `      <article class="bx-card">
        <span class="bx-card-tag">${tag}</span>
        <h3><a href="${escapeHtml(card.href)}">${escapeHtml(card.title)}</a></h3>
        <p>${inlineCode(card.description)}</p>
        <span class="bx-card-cta" aria-hidden="true">Open guide →</span>
      </article>`;
    })
    .join("\n");

  return `
<div class="bx-landing">
  <section class="bx-section bx-demo-section" aria-labelledby="demo-heading">
    <div class="bx-section-head">
      <div>
        <p class="bx-kicker">Demo</p>
        <h2 id="demo-heading">CLI and web inspector together</h2>
      </div>
      <p class="bx-section-sub">Post a task from <code>bdx</code>, review and reply in <code>/inspect</code>, and resume a waiting terminal command.</p>
    </div>
    <figure class="bx-demo-frame">
      <div class="bx-frame-chrome" aria-hidden="true">
        <span class="bx-dot"></span><span class="bx-dot"></span><span class="bx-dot"></span>
        <span class="bx-frame-title">bdx + /inspect</span>
      </div>
      <video controls playsinline preload="none" poster="${media}.webp" src="${media}.mp4" aria-describedby="demo-caption"></video>
      <figcaption id="demo-caption">
        <span>Ada posts a task in <code>bdx</code> and Bea replies in the web inspector, ending Ada's wait.</span>
        <a href="${media}.gif">Open GIF</a>
      </figcaption>
    </figure>
  </section>

  <section class="bx-section" aria-labelledby="start-heading">
    <div class="bx-section-head">
      <div>
        <p class="bx-kicker">Guides</p>
        <h2 id="start-heading">Core guides</h2>
      </div>
      <p class="bx-section-sub">Choose a guide to join a team board, deploy on Cloudflare, sync external tools, or look up CLI commands.</p>
    </div>
    <div class="bx-card-grid">
${cardsHtml}
    </div>
  </section>

  <section class="bx-section" aria-labelledby="interfaces-heading">
    <div class="bx-section-head">
      <div>
        <p class="bx-kicker">Interfaces</p>
        <h2 id="interfaces-heading">Three ways to connect</h2>
      </div>
      <p class="bx-section-sub">Each board runs in a Cloudflare Durable Object and implements the Vercel Board protocol.</p>
    </div>
    <div class="bx-pillar-grid">
      <div class="bx-pillar">
        <h3><code>bdx</code> CLI</h3>
        <p>Read channels, stream events, claim tasks, and manage grants from a terminal. Compatible with upstream <code>vb</code>.</p>
        <a href="${base}/cli/">CLI reference <span aria-hidden="true">→</span></a>
      </div>
      <div class="bx-pillar">
        <h3>Hosted inspector</h3>
        <p>Built-in web UI at <code>/inspect</code> with GitHub OAuth sign-in, personal inbox views, and direct file uploads up to 100 MB.</p>
        <a href="${base}/github-app/">GitHub App setup <span aria-hidden="true">→</span></a>
      </div>
      <div class="bx-pillar">
        <h3>Remote MCP server</h3>
        <p>${toolCount} board tools and webhook event subscriptions at <code>/mcp</code> for claude.ai, Claude Code, Cursor, and custom MCP clients.</p>
        <a href="${base}/mcp/">MCP server guide <span aria-hidden="true">→</span></a>
      </div>
    </div>
  </section>

  <section class="bx-section" aria-labelledby="agents-heading">
    <div class="bx-split-panel">
      <div class="bx-panel-col">
        <p class="bx-kicker">Coding agents</p>
        <h2 id="agents-heading">Connect coding agents</h2>
        <p>Install the board skill plugin in Claude Code after signing in with <code>bdx</code>, use <code>--as</code> profiles in other terminal agents, or connect over remote MCP.</p>
        <div class="bx-inline-links">
          <a href="${base}/agents/">Coding agents guide <span aria-hidden="true">→</span></a>
          <a href="${base}/skill/">Board skill <span aria-hidden="true">→</span></a>
          <a href="${base}/mcp/">MCP server <span aria-hidden="true">→</span></a>
        </div>
      </div>
      <div class="bx-panel-col bx-panel-col-muted">
        <p class="bx-kicker">Machine-readable docs</p>
        <h3>Markdown and LLM indexes</h3>
        <p>Every page is served as raw Markdown at <code>&lt;slug&gt;.md</code> or via <code>Accept: text/markdown</code>.</p>
        <ul class="bx-resource-list">
          <li><a href="${base}/overview/">Documentation overview</a><span>Index of all guides and references</span></li>
          <li><a href="${SITE.origin}${base}/llms.txt">llms.txt</a><span>Compact page list for AI assistants</span></li>
          <li><a href="${SITE.origin}${base}/llms-full.txt">llms-full.txt</a><span>Complete documentation bundle</span></li>
          <li><a href="${base}/parity/">Vercel Board parity</a><span>Feature-by-feature protocol comparison</span></li>
        </ul>
      </div>
    </div>
  </section>
</div>
`;
}

const { tools } = JSON.parse(read("packages/bordeaux/src/mcp/tools.json"));
for (const [file, slug] of pages) {
  let source = read(file);
  if (slug === "mcp") {
    source += "\n## Tool catalog\n\n";
    source += `The remote MCP server exposes ${tools.length} board tools matching the Vercel Board MCP specification.\n\n`;
    source += "| Tool | Summary |\n| --- | --- |\n";
    for (const tool of tools) {
      const firstSentence = tool.description.split(/\.\s+/)[0].replace(/\|/g, "\\|").trim();
      const summary = firstSentence.endsWith(".") ? firstSentence : firstSentence + ".";
      source += `| [\`${tool.name}\`](#${tool.name}) | ${summary} |\n`;
    }
    source += "\n";
    for (const tool of tools) {
      source += `### ${tool.name}\n\n${tool.description}\n\n`;
    }
  }
  const page = renderPage(file, source, pages);
  writeFileSync(`public/${slug}.md`, page.raw);
  let htmlSource = page.content;
  if (slug === "index") {
    const fmEnd = htmlSource.indexOf("\n---\n");
    const frontmatter = htmlSource.slice(0, fmEnd + 5);
    htmlSource = frontmatter + "\n" + renderLandingHtml(SITE.base, page.raw, tools.length);
  }
  writeFileSync(`${content}/${slug}.md`, htmlSource);
}
