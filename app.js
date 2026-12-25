/* Codebase Time Machine – browser logic. Talks only to api.github.com. */
"use strict";

const FIX_RE = /\b(fix|bug|regress|hotfix|revert|crash|patch)\w*/i;
const FEAT_RE = /\b(add|introduce|implement|support|feat)\w*/i;
const REFACTOR_RE = /\b(refactor|cleanup|clean up|rename|simplify|move)\w*/i;
const PR_RE = /#(\d+)/g;
const MAX_COMMITS = 40; // detail/content fetches are capped to stay within rate limits

// ---------- pure logic (also used by node tests) ----------
function classify(message) {
  if (FIX_RE.test(message)) return "fix";
  if (REFACTOR_RE.test(message)) return "refactor";
  if (FEAT_RE.test(message)) return "feature";
  return "change";
}

function riskRating(kinds) {
  const fixes = kinds.filter((k) => k === "fix").length;
  const risk = fixes >= 3 || (kinds.length && fixes / kinds.length > 0.5) ? "HIGH" : fixes ? "MEDIUM" : "LOW";
  return { fixes, risk };
}

function findPRRefs(message) {
  return [...new Set([...message.matchAll(PR_RE)].map((m) => m[1]))];
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseTarget(t) {
  t = (t || "").trim();
  if (!t) return null;
  const m = t.match(/^(\d+)\s*[,:-]\s*(\d+)$/);
  if (m) return { type: "range", start: +m[1], end: +m[2] };
  if (/^\d+$/.test(t)) return { type: "range", start: +t, end: +t };
  return { type: "symbol", name: t };
}

function extractSymbol(text, name) {
  const n = escapeRe(name);
  const def = new RegExp(
    `\\b(def|function|class|func|fn|const|let|var|interface|type|struct|enum)\\s+\\*?${n}\\b|^\\s*(async\\s+|static\\s+|pub\\s+)*${n}\\s*\\(|\\b${n}\\s*[:=]\\s*(async\\s*)?(function|\\()`
  );
  const lines = text.split("\n");
  const i = lines.findIndex((l) => def.test(l));
  if (i < 0) return null;
  const indent = (l) => l.match(/^\s*/)[0].length;
  if (/:\s*(#.*)?$/.test(lines[i]) && !/[{;]\s*$/.test(lines[i])) {
    let j = i + 1;
    while (j < lines.length && (lines[j].trim() === "" || indent(lines[j]) > indent(lines[i]))) j++;
    return lines.slice(i, j).join("\n").trimEnd();
  }
  let depth = 0, seen = false;
  for (let j = i; j < lines.length; j++) {
    for (const ch of lines[j]) {
      if (ch === "{") { depth++; seen = true; }
      else if (ch === "}") depth--;
    }
    if (seen && depth <= 0) return lines.slice(i, j + 1).join("\n");
    if (!seen && j - i >= 30) break;
  }
  return lines.slice(i, i + 30).join("\n");
}

function extractRange(text, start, end) {
  return text.split("\n").slice(start - 1, end).join("\n");
}

function extractTarget(text, target) {
  if (!target) return text;
  return target.type === "range" ? extractRange(text, target.start, target.end) : extractSymbol(text, target.name);
}

// ---------- GitHub API ----------
class ApiError extends Error {
  constructor(msg, status, resetAt) { super(msg); this.status = status; this.resetAt = resetAt; }
}

function makeClient(token, fetchImpl) {
  const f = fetchImpl || ((...a) => fetch(...a));
  const base = "https://api.github.com";
  return async function api(path, accept) {
    const headers = { Accept: accept || "application/vnd.github+json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await f(base + path, { headers });
    } catch (e) {
      throw new ApiError("Network error – check your connection.", 0);
    }
    if (res.ok) return accept ? res.text() : res.json();
    const remaining = res.headers.get("x-ratelimit-remaining");
    const reset = res.headers.get("x-ratelimit-reset");
    if ((res.status === 403 || res.status === 429) && remaining === "0") {
      const at = reset ? new Date(+reset * 1000) : null;
      throw new ApiError(
        `GitHub API rate limit reached${at ? `; resets at ${at.toLocaleTimeString()}` : ""}. ` +
          (token ? "" : "Add a personal access token to raise the limit from 60 to 5000 requests/hour."),
        res.status, at);
    }
    if (res.status === 401) throw new ApiError("Bad credentials – the token was rejected.", 401);
    if (res.status === 404) throw new ApiError("Not found (404). Check the repo, path, or token access for private repos.", 404);
    throw new ApiError(`GitHub API error ${res.status}.`, res.status);
  };
}

async function analyze({ repo, path, target, token, onStatus, fetchImpl }) {
  const say = onStatus || (() => {});
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new ApiError("Repository must look like owner/repo.", 0);
  path = path.replace(/^\/+/, "");
  const api = makeClient(token, fetchImpl);
  const warnings = [];
  const enc = path.split("/").map(encodeURIComponent).join("/");

  say("Listing commits…");
  let list = await api(`/repos/${repo}/commits?path=${encodeURIComponent(path)}&per_page=100`);
  if (!list.length) throw new ApiError("No commits found for that path.", 404);
  if (list.length > MAX_COMMITS) {
    warnings.push(`Showing the ${MAX_COMMITS} most recent of ${list.length}+ commits touching this file.`);
    list = list.slice(0, MAX_COMMITS);
  }

  // Narrow to commits that changed the symbol/range by comparing its text across versions.
  if (target) {
    const texts = [];
    for (let i = 0; i < list.length; i++) {
      say(`Inspecting ${target.type === "symbol" ? target.name : "lines"} at commit ${i + 1}/${list.length}…`);
      try {
        texts.push(await api(`/repos/${repo}/contents/${enc}?ref=${list[i].sha}`, "application/vnd.github.raw"));
      } catch (e) {
        if (e.status === 404) texts.push(null); else throw e;
      }
    }
    const blocks = texts.map((t) => (t == null ? null : extractTarget(t, target)));
    if (blocks[0] == null) throw new ApiError(
      target.type === "symbol" ? `Symbol "${target.name}" not found in the latest version of the file.` : "Line range is outside the file.", 404);
    // list is newest-first; keep a commit when its block differs from the previous (older) one.
    const kept = list.filter((_, i) => i === list.length - 1 || blocks[i] == null || blocks[i + 1] == null || blocks[i] !== blocks[i + 1]);
    if (kept.length < list.length) say(`${kept.length} of ${list.length} commits touched the target.`);
    warnings.push(target.type === "range"
      ? "Line ranges are approximate: the same line numbers are compared across versions (the CLI uses git log -L for exact tracking)."
      : "Symbol history is detected heuristically by diffing the symbol's source in each version.");
    list = kept;
  }

  const commits = [];
  for (let i = 0; i < list.length; i++) {
    say(`Fetching commit details ${i + 1}/${list.length}…`);
    const d = await api(`/repos/${repo}/commits/${list[i].sha}`);
    const message = d.commit.message;
    const [subject, ...rest] = message.split("\n");
    commits.push({
      sha: d.sha, short: d.sha.slice(0, 7), url: d.html_url,
      author: (d.commit.author && d.commit.author.name) || "unknown",
      date: ((d.commit.author && d.commit.author.date) || "").slice(0, 10),
      subject, body: rest.join("\n").trim(), kind: classify(message),
      files: (d.files || []).filter((x) => x.filename === path).map((x) => `+${x.additions} −${x.deletions}`)[0] || "",
      prs: findPRRefs(message),
    });
  }

  const prNums = [...new Set(commits.flatMap((c) => c.prs))].slice(0, 25);
  const prs = {};
  for (let i = 0; i < prNums.length; i++) {
    say(`Fetching pull request #${prNums[i]} (${i + 1}/${prNums.length})…`);
    try {
      const p = await api(`/repos/${repo}/pulls/${prNums[i]}`);
      prs[prNums[i]] = { title: p.title, url: p.html_url, body: (p.body || "").trim().split("\n").slice(0, 3).join("\n"), state: p.merged_at ? "merged" : p.state };
    } catch (e) {
      if (e.status === 404) continue; // "#123" may be an issue or something else
      if (e.resetAt !== undefined) { warnings.push(e.message + " Some PR details are missing."); break; }
      throw e;
    }
  }

  const { fixes, risk } = riskRating(commits.map((c) => c.kind));
  return {
    commits, prs, fixes, risk, warnings,
    origin: commits[commits.length - 1],
    authors: new Set(commits.map((c) => c.author)).size,
  };
}

// ---------- UI ----------
function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "class") e.className = v; else if (k === "text") e.textContent = v; else e.setAttribute(k, v);
  }
  for (const k of kids) if (k) e.append(k);
  return e;
}

function safeUrl(u) {
  return /^https:\/\/github\.com\//.test(u) ? u : "#";
}

function render(r, repo, label) {
  const summary = document.getElementById("summary");
  const tl = document.getElementById("timeline");
  const first = r.commits[r.commits.length - 1], last = r.commits[0];
  summary.replaceChildren(
    el("h2", { text: label }),
    el("div", { class: "stats" },
      ...[[r.commits.length, "commits"], [r.authors, "authors"], [`${first.date} → ${last.date}`, "span"]].map(
        ([b, s]) => el("div", { class: "stat" }, el("b", { text: String(b) }), el("span", { text: s })))),
    el("p", {}, "Risk: ", el("span", { class: `badge ${r.risk}`, text: r.risk }),
      ` ${r.fixes} of ${r.commits.length} changes were fixes`),
    el("p", {}, "Origin: ", el("a", { href: safeUrl(r.origin.url), target: "_blank", rel: "noopener", text: r.origin.subject }),
      ` (${r.origin.author}, ${r.origin.date})`));
  summary.hidden = false;
  tl.replaceChildren(...[...r.commits].reverse().map((c, idx) => {
    const item = el("div", { class: `item ${c.kind}` },
      el("div", { class: "meta" },
        el("span", { class: `badge ${c.kind}`, text: c.kind }),
        idx === 0 ? el("span", { class: "origin", text: "★ ORIGIN" }) : null,
        el("span", { text: c.date }), el("span", { text: c.author }),
        el("a", { href: safeUrl(c.url), target: "_blank", rel: "noopener" }, el("code", { text: c.short })),
        c.files ? el("span", { text: c.files }) : null),
      el("h3", { text: c.subject }),
      c.body && !c.prs.length ? el("div", { class: "meta", text: c.body.split("\n")[0] }) : null);
    for (const n of c.prs) {
      const p = r.prs[n];
      if (!p) continue;
      item.append(el("div", { class: "pr" },
        el("a", { href: safeUrl(p.url), target: "_blank", rel: "noopener", text: `PR #${n}: ${p.title}` }),
        ` · ${p.state}`, p.body ? el("pre", { text: p.body }) : null));
    }
    return item;
  }));
}

function initUI() {
  const $ = (id) => document.getElementById(id);
  const status = $("status");
  const show = (msg, cls) => { status.textContent = msg; status.className = "status " + (cls || ""); status.hidden = !msg; };
  $("form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const repo = $("repo").value.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\/$/, "");
    const path = $("path").value.trim();
    const target = parseTarget($("target").value);
    $("go").disabled = true;
    $("summary").hidden = true; $("timeline").replaceChildren();
    try {
      const r = await analyze({ repo, path, target, token: $("token").value.trim(), onStatus: (m) => show(m) });
      render(r, repo, `${repo}:${path}${target ? " · " + (target.name || `${target.start},${target.end}`) : ""}`);
      show(r.warnings.join(" "), r.warnings.length ? "warn" : "");
    } catch (e) {
      show(e instanceof ApiError ? e.message : "Unexpected error: " + e.message, "error");
    } finally {
      $("go").disabled = false;
    }
  });
}

if (typeof document !== "undefined") initUI();
if (typeof module !== "undefined") module.exports = { classify, riskRating, findPRRefs, parseTarget, extractSymbol, extractRange, analyze, makeClient };
