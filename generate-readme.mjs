#!/usr/bin/env node
/**
 * Generate a tmux / neofetch / space-shooter SVG GitHub Profile README.
 *
 * Usage:
 *   node generate-readme.mjs <github_username>
 *   node generate-readme.mjs <github_username> --repos org/repo1,user/repo2
 *   GITHUB_TOKEN=ghp_xxx node generate-readme.mjs <github_username>
 */

import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { parseArgs } from "node:util";

const FONT_STACK =
  "'JetBrains Mono', 'Fira Code', 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace";
const ACCENTS = ["#26d096", "#38bdf8", "#60a5fa", "#fbbf24"];
const CONTRIB_COLORS = ["#111821", "#0f3d2e", "#157352", "#1fc786", "#a7f3d0"];
const LEVEL_MAP = {
  NONE: 0,
  FIRST_QUARTILE: 1,
  SECOND_QUARTILE: 2,
  THIRD_QUARTILE: 3,
  FOURTH_QUARTILE: 4,
};

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function truncate(text, limit) {
  const cleaned = String(text ?? "").replace(/\s+/g, " ").trim();
  if (cleaned.length <= limit) return cleaned;
  return cleaned.slice(0, Math.max(0, limit - 1)).trimEnd() + "…";
}

function stripProto(url) {
  return String(url ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

function wrapText(text, width = 45) {
  const words = String(text ?? "").trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";

  for (const word of words) {
    const chunk = word.length > width ? truncate(word, width) : word;
    if (!current) {
      current = chunk;
    } else if (current.length + 1 + chunk.length <= width) {
      current += ` ${chunk}`;
    } else {
      lines.push(current);
      current = chunk;
    }
  }
  if (current) lines.push(current);
  return lines;
}

async function httpJson(url, { token, method = "GET", payload } = {}) {
  const headers = {
    "User-Agent": "tmux-github-readme-generator-js",
    Accept: "application/vnd.github+json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (payload !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(url, {
    method,
    headers,
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} (${url}): ${errText.slice(0, 140)}`);
  }
  return res.json();
}

async function fetchAvatarDataUri(avatarUrl) {
  if (!avatarUrl) return "";
  const sep = avatarUrl.includes("?") ? "&" : "?";
  const smallUrl = `${avatarUrl}${sep}s=40`;

  try {
    const res = await fetch(smallUrl, {
      headers: { "User-Agent": "tmux-github-readme-generator-js" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return "";

    let buffer = Buffer.from(await res.arrayBuffer());
    let mime = (res.headers.get("content-type") || "image/png").split(";")[0];

    // Optional crisp nearest-neighbor upscale if `sharp` is installed
    try {
      const { default: sharp } = await import("sharp");
      buffer = await sharp(buffer)
        .resize(32, 32, { fit: "cover" })
        .linear(1.15, -10)
        .resize(160, 160, { kernel: "nearest" })
        .png()
        .toBuffer();
      mime = "image/png";
    } catch {
      // Falls back to native 40px image + SVG pixelated rendering
    }

    return `data:${mime};base64,${buffer.toString("base64")}`;
  } catch {
    return "";
  }
}

function normalizeRepo(r, graphql = false) {
  if (graphql) {
    return {
      name: r.name || "repo",
      fullName: r.nameWithOwner || r.name || "repo",
      url: r.url || "",
      homepage: r.homepageUrl || "",
      description: r.description || "",
      stars: Number(r.stargazerCount || 0),
      forks: Number(r.forkCount || 0),
      language: r.primaryLanguage?.name || "Code",
    };
  }
  return {
    name: r.name || "repo",
    fullName: r.full_name || r.name || "repo",
    url: r.html_url || "",
    homepage: r.homepage || "",
    description: r.description || "",
    stars: Number(r.stargazers_count || 0),
    forks: Number(r.forks_count || 0),
    language: r.language || "Code",
  };
}

function createEmptyWeeks(count = 52) {
  return Array.from({ length: count }, () =>
    Array.from({ length: 7 }, () => ({ count: 0, level: 0 }))
  );
}

async function fetchPublicContributions(username) {
  try {
    const url = `https://github-contributions-api.jogruber.de/v4/${encodeURIComponent(username)}?y=last`;
    const data = await httpJson(url);
    const days = (data.contributions || []).slice(-364);
    const total = Number(
      data.total?.lastYear ??
        days.reduce((sum, d) => sum + Number(d.count || 0), 0)
    );

    const weeks = [];
    for (let i = 0; i < days.length; i += 7) {
      const chunk = days.slice(i, i + 7).map((d) => ({
        count: Number(d.count || 0),
        level: Number(d.level || 0),
      }));
      while (chunk.length < 7) chunk.push({ count: 0, level: 0 });
      weeks.push(chunk);
    }

    if (weeks.length) return { total, weeks: weeks.slice(-52) };
  } catch {
    // Fallback to empty grid if public proxy is unreachable
  }
  return { total: 0, weeks: createEmptyWeeks(52) };
}

async function fetchProfileData(username, token, customRepos = []) {
  let profile = null;
  let ownedRepos = [];
  let pinnedRepos = [];
  let totalContribs = 0;
  let weeks = [];

  if (token) {
    const query = `
      query($login: String!) {
        user(login: $login) {
          login
          name
          bio
          websiteUrl
          avatarUrl(size: 64)
          followers { totalCount }
          allRepos: repositories(privacy: PUBLIC, ownerAffiliations: OWNER) { totalCount }
          repositories(ownerAffiliations: OWNER, isFork: false, first: 100, orderBy: {field: STARGAZERS, direction: DESC}) {
            nodes {
              name
              nameWithOwner
              description
              url
              homepageUrl
              stargazerCount
              forkCount
              primaryLanguage { name }
            }
          }
          pinnedItems(first: 4, types: REPOSITORY) {
            nodes {
              ... on Repository {
                name
                nameWithOwner
                description
                url
                homepageUrl
                stargazerCount
                forkCount
                primaryLanguage { name }
              }
            }
          }
          contributionsCollection {
            contributionCalendar {
              totalContributions
              weeks {
                contributionDays {
                  contributionCount
                  contributionLevel
                }
              }
            }
          }
        }
      }
    `;

    try {
      const res = await httpJson("https://api.github.com/graphql", {
        token,
        method: "POST",
        payload: { query, variables: { login: username } },
      });

      const u = res?.data?.user;
      if (u) {
        profile = {
          login: u.login,
          name: u.name || u.login,
          bio: u.bio || "Software engineer & open-source builder on GitHub.",
          web: stripProto(u.websiteUrl || "") || `github.com/${u.login}`,
          avatarUrl: u.avatarUrl || "",
          followers: Number(u.followers?.totalCount || 0),
          publicRepos: Number(u.allRepos?.totalCount || 0),
        };

        ownedRepos = (u.repositories?.nodes || [])
          .filter(Boolean)
          .map((n) => normalizeRepo(n, true));
        pinnedRepos = (u.pinnedItems?.nodes || [])
          .filter(Boolean)
          .map((n) => normalizeRepo(n, true));

        const cal = u.contributionsCollection?.contributionCalendar || {};
        totalContribs = Number(cal.totalContributions || 0);
        weeks = (cal.weeks || []).slice(-52).map((w) => {
          const days = (w.contributionDays || []).map((d) => ({
            count: Number(d.contributionCount || 0),
            level: LEVEL_MAP[d.contributionLevel] ?? 0,
          }));
          while (days.length < 7) days.push({ count: 0, level: 0 });
          return days.slice(0, 7);
        });
      }
    } catch (err) {
      console.warn(`[warn] GraphQL lookup failed (${err.message}), falling back to REST API...`);
    }
  }

  if (!profile) {
    const encoded = encodeURIComponent(username);
    const [u, rawRepos, contribData] = await Promise.all([
      httpJson(`https://api.github.com/users/${encoded}`, { token }),
      httpJson(`https://api.github.com/users/${encoded}/repos?per_page=100&sort=pushed`, { token }),
      fetchPublicContributions(username),
    ]);

    profile = {
      login: u.login,
      name: u.name || u.login,
      bio: u.bio || "Software engineer & open-source builder on GitHub.",
      web: stripProto(u.blog || "") || `github.com/${u.login}`,
      avatarUrl: u.avatar_url || "",
      followers: Number(u.followers || 0),
      publicRepos: Number(u.public_repos || 0),
    };

    const nonForks = rawRepos.filter((r) => !r.fork);
    const sourceList = nonForks.length ? nonForks : rawRepos;
    sourceList.sort(
      (a, b) =>
        Number(b.stargazers_count || 0) - Number(a.stargazers_count || 0) ||
        String(b.pushed_at || "").localeCompare(String(a.pushed_at || ""))
    );

    ownedRepos = sourceList.map((r) => normalizeRepo(r, false));
    totalContribs = contribData.total;
    weeks = contribData.weeks;
  }

  // Optional --repos override (supports external org/collab repos)
  const explicitRepos = [];
  for (const rawSlug of customRepos.slice(0, 4)) {
    const slug = rawSlug.includes("/") ? rawSlug : `${profile.login}/${rawSlug}`;
    try {
      const r = await httpJson(`https://api.github.com/repos/${slug}`, { token });
      explicitRepos.push(normalizeRepo(r, false));
    } catch (err) {
      console.warn(`[warn] Could not fetch repo '${slug}': ${err.message}`);
    }
  }

  let selected = explicitRepos.length
    ? explicitRepos
    : pinnedRepos.length
      ? pinnedRepos
      : ownedRepos.slice(0, 4);

  if (selected.length < 4) {
    const seen = new Set(selected.map((r) => r.fullName.toLowerCase()));
    for (const r of ownedRepos) {
      if (!seen.has(r.fullName.toLowerCase())) {
        selected.push(r);
        seen.add(r.fullName.toLowerCase());
      }
      if (selected.length === 4) break;
    }
  }
  selected = selected.slice(0, 4);

  // Top 3 languages for stack summary
  const langCounts = new Map();
  for (const r of [...ownedRepos, ...selected]) {
    if (r.language && r.language !== "Code") {
      langCounts.set(r.language, (langCounts.get(r.language) || 0) + 1);
    }
  }
  const topLangs = [...langCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([lang]) => lang);

  const totalStars = ownedRepos.reduce((sum, r) => sum + r.stars, 0);
  const pool = [...selected, ...ownedRepos];
  const topRepo = pool.length
    ? pool.reduce((best, cur) => (cur.stars > best.stars ? cur : best), pool[0])
    : { name: profile.login, stars: 0, url: `https://github.com/${profile.login}` };

  if (weeks.length < 52) {
    weeks = [...createEmptyWeeks(52 - weeks.length), ...weeks];
  }

  const avatarUri = await fetchAvatarDataUri(profile.avatarUrl);

  return {
    ...profile,
    avatarUri,
    stack: (topLangs.length ? topLangs : ["Git", "Linux", "OSS"]).join(" · "),
    totalStars,
    selectedRepos: selected,
    topRepo,
    totalContribs,
    weeks: weeks.slice(-52),
  };
}

function renderHeroSvg(data) {
  const { login, name } = data;
  const whoamiText = truncate(`${login} (${name})`, 29);
  const cursorX = (32 + whoamiText.length * 7.85 + 6).toFixed(1);

  const avatarMarkup = data.avatarUri
    ? `<image x="84" y="86" width="140" height="144" preserveAspectRatio="xMidYMid slice" style="image-rendering: pixelated; image-rendering: crisp-edges;" href="${data.avatarUri}" />`
    : `<text x="154" y="164" text-anchor="middle" fill="#26d096" font-size="28" font-weight="700">[USR]</text>`;

  const paletteColors = [
    "#1e293b", "#f87171", "#34d399", "#fbbf24",
    "#60a5fa", "#e879f9", "#38bdf8", "#f1f5f9",
  ];
  const swatches = paletteColors
    .map((c, i) => `<rect x="${324 + i * 24}" y="264" width="18" height="14" rx="2" fill="${c}" />`)
    .join("\n    ");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 350" width="860" height="350">
  <defs>
    <style>
      .mono { font-family: ${FONT_STACK}; }
      @keyframes blink { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0; } }
      .cursor { animation: blink 1.1s step-end infinite; }
    </style>
    <clipPath id="topBarClip">
      <rect x="1" y="1" width="858" height="38" rx="12" />
    </clipPath>
    <clipPath id="avatarClip">
      <rect x="33" y="85" width="242" height="146" rx="3" />
    </clipPath>
    <pattern id="scanlines" width="4" height="4" patternUnits="userSpaceOnUse">
      <rect width="4" height="1.5" fill="#000000" fill-opacity="0.28" />
    </pattern>
  </defs>

  <rect x="1" y="1" width="858" height="348" rx="12" fill="#0b1016" stroke="#1e293b" stroke-width="1.5" />
  <rect x="1" y="1" width="858" height="38" fill="#101720" clip-path="url(#topBarClip)" />
  <line x1="1" y1="39" x2="859" y2="39" stroke="#1e293b" stroke-width="1" />

  <circle cx="22" cy="20" r="5" fill="#ff5f56" />
  <circle cx="38" cy="20" r="5" fill="#ffbd2e" />
  <circle cx="54" cy="20" r="5" fill="#27c93f" />
  <text x="430" y="24" text-anchor="middle" class="mono" fill="#94a3b8" font-size="12.5">${esc(login)}@github: ~/profile - zsh</text>
  <text x="838" y="24" text-anchor="end" class="mono" fill="#566578" font-size="12">tmux 3.4</text>

  <!-- Pane 0: Identity -->
  <rect x="16" y="52" width="276" height="248" rx="8" fill="#080c11" stroke="#1b2634" stroke-width="1" />
  <text x="32" y="73" class="mono" fill="#566578" font-size="11.5">[pane 0: identity]</text>

  <rect x="32" y="84" width="244" height="148" rx="4" fill="#05080b" stroke="#1f7a5c" stroke-width="1.5" />
  <g clip-path="url(#avatarClip)">
    ${avatarMarkup}
    <rect x="32" y="84" width="244" height="148" fill="url(#scanlines)" />
  </g>

  <text x="32" y="257" class="mono" fill="#26d096" font-size="12.5">$ whoami</text>
  <text x="32" y="279" class="mono" fill="#e6edf3" font-size="13" font-weight="600">${esc(whoamiText)}</text>
  <rect x="${cursorX}" y="266" width="7.5" height="15" fill="#26d096" class="cursor" />

  <!-- Pane 1: Neofetch -->
  <rect x="306" y="52" width="538" height="248" rx="8" fill="#080c11" stroke="#1b2634" stroke-width="1" />
  <text x="324" y="73" class="mono" fill="#566578" font-size="11.5">[pane 1: neofetch --github]</text>
  <text x="324" y="92" class="mono" fill="#58a6ff" font-size="13" font-weight="600">${esc(login)}@github.com</text>

  <text x="324" y="116" class="mono" fill="#26d096" font-size="12.5">user</text>
  <text x="386" y="116" class="mono" fill="#566578" font-size="12.5">:</text>
  <text x="400" y="116" class="mono" fill="#e6edf3" font-size="12.5" font-weight="600">${esc(truncate(`${name} (@${login})`, 48))}</text>

  <text x="324" y="140" class="mono" fill="#26d096" font-size="12.5">bio</text>
  <text x="386" y="140" class="mono" fill="#566578" font-size="12.5">:</text>
  <text x="400" y="140" class="mono" fill="#c9d1d9" font-size="12.5">${esc(truncate(data.bio, 49))}</text>

  <text x="324" y="164" class="mono" fill="#26d096" font-size="12.5">stack</text>
  <text x="386" y="164" class="mono" fill="#566578" font-size="12.5">:</text>
  <text x="400" y="164" class="mono" fill="#e6edf3" font-size="12.5">${esc(truncate(data.stack, 48))}</text>

  <text x="324" y="188" class="mono" fill="#26d096" font-size="12.5">repos</text>
  <text x="386" y="188" class="mono" fill="#566578" font-size="12.5">:</text>
  <text x="400" y="188" class="mono" fill="#e6edf3" font-size="12.5">${data.publicRepos} public · ★ ${data.totalStars} stars</text>

  <text x="324" y="212" class="mono" fill="#26d096" font-size="12.5">social</text>
  <text x="386" y="212" class="mono" fill="#566578" font-size="12.5">:</text>
  <text x="400" y="212" class="mono" fill="#e6edf3" font-size="12.5">${data.followers} followers · GitHub</text>

  <text x="324" y="236" class="mono" fill="#26d096" font-size="12.5">web</text>
  <text x="386" y="236" class="mono" fill="#566578" font-size="12.5">:</text>
  <text x="400" y="236" class="mono" fill="#e6edf3" font-size="12.5">${esc(truncate(data.web, 48))}</text>

  <g>
    ${swatches}
  </g>
  <text x="826" y="275" text-anchor="end" class="mono" fill="#566578" font-size="11">shell: zsh · live api</text>

  <!-- tmux Status Bar -->
  <line x1="1" y1="312" x2="859" y2="312" stroke="#1e293b" stroke-width="1" />
  <rect x="16" y="320" width="62" height="20" rx="3" fill="#19d38a" />
  <text x="47" y="334" text-anchor="middle" class="mono" fill="#04130d" font-size="11" font-weight="700">NORMAL</text>
  <text x="90" y="334" class="mono" fill="#e6edf3" font-size="12" font-weight="600">0:profile*</text>
  <text x="172" y="334" class="mono" fill="#94a3b8" font-size="12">1:repos  2:widgets</text>
  <text x="838" y="334" text-anchor="end" class="mono" fill="#566578" font-size="11.5">UTF-8 | LIVE | 100%</text>
</svg>
`;
}

function renderPillSvg(label, primary = false) {
  const width = Math.trunc(label.length * 8.4 + 44);
  const bg = primary ? "#19d38a" : "#0b1016";
  const border = primary ? "#19d38a" : "#1e293b";
  const fg = primary ? "#04130d" : "#e6edf3";
  const dot = primary ? "#04130d" : "#19d38a";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 38" width="${width}" height="38">
  <rect x="1" y="1" width="${width - 2}" height="36" rx="8" fill="${bg}" stroke="${border}" stroke-width="1.5" />
  <rect x="14" y="15.5" width="7" height="7" rx="1.5" fill="${dot}" />
  <text x="29" y="23.5" font-family="${FONT_STACK}" fill="${fg}" font-size="13.5" font-weight="700">${esc(label)}</text>
</svg>
`;
}

function renderSectionSvg(indexTag, title, rightLabel) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 42" width="860" height="42">
  <rect x="1" y="1" width="858" height="40" rx="8" fill="#0b1016" stroke="#1e293b" stroke-width="1.5" />
  <text x="20" y="25.5" font-family="${FONT_STACK}" fill="#26d096" font-size="12.5" font-weight="700">[${esc(indexTag)}]</text>
  <text x="78" y="25.5" font-family="${FONT_STACK}" fill="#e6edf3" font-size="13" font-weight="700" letter-spacing="0.5">${esc(title)}</text>
  <text x="840" y="25.5" text-anchor="end" font-family="${FONT_STACK}" fill="#566578" font-size="12">${esc(rightLabel)}</text>
</svg>
`;
}

function renderRepoSvg(repo, idx, username) {
  const accent = ACCENTS[(idx - 1) % ACCENTS.length];
  const lang = repo.language || "Code";
  const rawUrl = repo.homepage || repo.url || `github.com/${repo.fullName}`;
  const displayUrl = truncate(stripProto(rawUrl), 43);

  const desc = repo.description?.trim() || `Open-source ${lang} repository by @${username}.`;
  const lines = wrapText(desc, 45);
  const line1 = lines[0] || "";
  const line2 =
    lines.length > 2
      ? truncate(lines.slice(1).join(" "), 44)
      : lines[1] || "";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 422 194" width="422" height="194">
  <defs>
    <clipPath id="repoTop${idx}">
      <rect x="1" y="1" width="420" height="39" rx="10" />
    </clipPath>
  </defs>
  <rect x="1" y="1" width="420" height="192" rx="10" fill="#0b1016" stroke="#1e293b" stroke-width="1.5" />
  <rect x="1" y="1" width="420" height="39" fill="#0f161f" clip-path="url(#repoTop${idx})" />
  <line x1="1" y1="40" x2="421" y2="40" stroke="#1b2634" stroke-width="1" />

  <circle cx="19" cy="21" r="3.5" fill="${accent}" />
  <text x="31" y="25" font-family="${FONT_STACK}" fill="#e6edf3" font-size="13" font-weight="700">[${idx}] ${esc(truncate(repo.name, 24))}</text>
  <text x="404" y="25" text-anchor="end" font-family="${FONT_STACK}" fill="#566578" font-size="12">${esc(lang)}</text>

  <text x="18" y="67" font-family="${FONT_STACK}" fill="${accent}" font-size="12.5">&gt; ${esc(displayUrl)}</text>
  <text x="18" y="95" font-family="${FONT_STACK}" fill="#c9d1d9" font-size="12.5">${esc(line1)}</text>
  <text x="18" y="116" font-family="${FONT_STACK}" fill="#c9d1d9" font-size="12.5">${esc(line2)}</text>

  <line x1="14" y1="154" x2="408" y2="154" stroke="#141e29" stroke-width="1" />
  <text x="18" y="175" font-family="${FONT_STACK}" fill="#566578" font-size="12">${esc(lang)}  ·  ★ ${repo.stars}  ·  Forks ${repo.forks}  ·  OSS</text>
</svg>
`;
}

function renderShooterSvg(data) {
  const { login, weeks, totalContribs: score } = data;
  const cells = [];
  let targets = 0;

  const x0 = 72.0;
  const y0 = 56.0;
  const stepX = 14.6;
  const stepY = 14.0;

  weeks.slice(0, 52).forEach((week, colIdx) => {
    const cx = (x0 + colIdx * stepX).toFixed(1);
    week.slice(0, 7).forEach((day, rowIdx) => {
      const lvl = Math.max(0, Math.min(4, Number(day.level || 0)));
      if (lvl > 0) targets += 1;
      const cy = (y0 + rowIdx * stepY).toFixed(1);
      cells.push(
        `<rect x="${cx}" y="${cy}" width="10.8" height="10.8" rx="2" fill="${CONTRIB_COLORS[lvl]}" />`
      );
    });
  });

  const legend = CONTRIB_COLORS.map(
    (c, i) => `<rect x="${752 + i * 12}" y="225" width="9" height="9" rx="1.5" fill="${c}" />`
  ).join("\n    ");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 250" width="860" height="250">
  <defs>
    <style>
      .mono { font-family: ${FONT_STACK}; }
      @keyframes patrol {
        0%   { transform: translateX(140px); }
        50%  { transform: translateX(740px); }
        100% { transform: translateX(140px); }
      }
      @keyframes laser {
        0%, 1%    { opacity: 0; transform: translateY(0px); }
        2%        { opacity: 1; transform: translateY(0px); }
        11%       { opacity: 1; transform: translateY(-96px); }
        13%, 100% { opacity: 0; transform: translateY(-106px); }
      }
      .ship  { animation: patrol 12s linear infinite; }
      .shot1 { animation: laser 12s linear infinite 1.5s; opacity: 0; }
      .shot2 { animation: laser 12s linear infinite 3.0s; opacity: 0; }
      .shot3 { animation: laser 12s linear infinite 4.5s; opacity: 0; }
      .shot4 { animation: laser 12s linear infinite 9.0s; opacity: 0; }
    </style>
    <clipPath id="shooterTop">
      <rect x="1" y="1" width="858" height="38" rx="12" />
    </clipPath>
  </defs>

  <rect x="1" y="1" width="858" height="248" rx="12" fill="#0b1016" stroke="#1e293b" stroke-width="1.5" />
  <rect x="1" y="1" width="858" height="38" fill="#0f161f" clip-path="url(#shooterTop)" />
  <line x1="1" y1="39" x2="859" y2="39" stroke="#1b2634" stroke-width="1" />

  <circle cx="20" cy="20" r="4.2" fill="#ff5f56" />
  <circle cx="34" cy="20" r="4.2" fill="#ffbd2e" />
  <circle cx="48" cy="20" r="4.2" fill="#27c93f" />
  <text x="66" y="24" class="mono" fill="#e6edf3" font-size="12.5" font-weight="700">[space shooter]</text>
  <text x="840" y="24" text-anchor="end" class="mono" fill="#566578" font-size="11.5">@${esc(login)} · LIVE SVG</text>

  <text x="58" y="79" text-anchor="end" class="mono" fill="#566578" font-size="10">MON</text>
  <text x="58" y="107" text-anchor="end" class="mono" fill="#566578" font-size="10">WED</text>
  <text x="58" y="135" text-anchor="end" class="mono" fill="#566578" font-size="10">FRI</text>

  <g>
    ${cells.join("\n    ")}
  </g>

  <rect x="289" y="166" width="2.2" height="10" rx="1" fill="#a7f3d0" class="shot1" />
  <rect x="439" y="166" width="2.2" height="10" rx="1" fill="#26d096" class="shot2" />
  <rect x="589" y="166" width="2.2" height="10" rx="1" fill="#a7f3d0" class="shot3" />
  <rect x="439" y="166" width="2.2" height="10" rx="1" fill="#26d096" class="shot4" />

  <g class="ship">
    <text x="0" y="182" text-anchor="middle" class="mono" fill="#e6edf3" font-size="11" font-weight="700">/^\\</text>
    <text x="0" y="195" text-anchor="middle" class="mono" fill="#26d096" font-size="11" font-weight="700">&lt;[#]&gt;</text>
  </g>

  <line x1="1" y1="214" x2="859" y2="214" stroke="#1b2634" stroke-width="1" />
  <rect x="20" y="226" width="7" height="7" rx="1.5" fill="#19d38a" />
  <text x="34" y="233.5" class="mono" fill="#566578" font-size="11">GITSKINS GRAPHQL · TTY0 /\\ · ${targets} TARGETS</text>

  <text x="704" y="233.5" text-anchor="end" class="mono" fill="#e6edf3" font-size="11" font-weight="700">SCORE ${score}</text>
  <text x="745" y="233.5" text-anchor="end" class="mono" fill="#566578" font-size="10.5">LESS</text>
  ${legend}
  <text x="840" y="233.5" text-anchor="end" class="mono" fill="#566578" font-size="10.5">MORE</text>
</svg>
`;
}

function buildReadme(data, assetsRel = "./assets") {
  const { login, topRepo, selectedRepos } = data;
  const profileUrl = `https://github.com/${login}`;
  const reposTabUrl = `https://github.com/${login}?tab=repositories`;
  const topRepoUrl = topRepo.url || profileUrl;

  const repoRows = [];
  for (let i = 0; i < selectedRepos.length; i += 2) {
    const pair = selectedRepos.slice(i, i + 2);
    const links = pair
      .map(
        (r, j) =>
          `<a href="${r.url}"><img src="${assetsRel}/repo-${i + j + 1}.svg" width="49%" alt="${esc(r.name)}" /></a>`
      )
      .join("\n  ");
    repoRows.push(`<p align="center">\n  ${links}\n</p>`);
  }

  return `<p align="center">
  <a href="${profileUrl}">
    <img src="${assetsRel}/hero.svg" width="100%" alt="${login} terminal profile" />
  </a>
</p>

<p align="left">
  <a href="${profileUrl}"><img src="${assetsRel}/pill-user.svg" height="36" alt="@${login}" /></a>&nbsp;
  <a href="${topRepoUrl}"><img src="${assetsRel}/pill-top.svg" height="36" alt="${esc(topRepo.name)}" /></a>&nbsp;
  <a href="${reposTabUrl}"><img src="${assetsRel}/pill-repos.svg" height="36" alt="Repositories" /></a>
</p>

<p align="center">
  <img src="${assetsRel}/section-repos.svg" width="100%" alt="Selected Repositories" />
</p>

${repoRows.join("\n")}

<p align="center">
  <img src="${assetsRel}/section-contrib.svg" width="100%" alt="Contribution Activity" />
</p>

<p align="center">
  <a href="${profileUrl}">
    <img src="${assetsRel}/shooter.svg" width="100%" alt="Contribution Space Shooter" />
  </a>
</p>
`;
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      token: { type: "string" },
      repos: { type: "string" },
      out: { type: "string", default: "." },
    },
    allowPositionals: true,
  });

  let username = positionals[0];
  if (!username) {
    const rl = readline.createInterface({ input, output });
    username = await rl.question("Enter GitHub username: ");
    rl.close();
  }
  username = String(username || "").trim().replace(/^@/, "");
  if (!username) {
    console.error("Error: GitHub username is required.");
    process.exit(1);
  }

  const token = values.token || process.env.GITHUB_TOKEN;
  const customRepos = values.repos
    ? values.repos.split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  console.log(`[*] Fetching GitHub profile data for @${username}...`);
  const data = await fetchProfileData(username, token, customRepos);

  const assetsDir = path.join(values.out, "assets");
  await fs.mkdir(assetsDir, { recursive: true });

  const files = [
    [path.join(assetsDir, "hero.svg"), renderHeroSvg(data)],
    [path.join(assetsDir, "pill-user.svg"), renderPillSvg(`@${data.login}`, true)],
    [
      path.join(assetsDir, "pill-top.svg"),
      renderPillSvg(`${data.topRepo.name} ★ ${data.topRepo.stars}`),
    ],
    [
      path.join(assetsDir, "pill-repos.svg"),
      renderPillSvg(`${data.publicRepos} Repositories`),
    ],
    [
      path.join(assetsDir, "section-repos.svg"),
      renderSectionSvg(
        "01",
        "SELECTED REPOSITORIES",
        `${String(data.selectedRepos.length).padStart(2, "0")} VERIFIED REPOS`
      ),
    ],
    [
      path.join(assetsDir, "section-contrib.svg"),
      renderSectionSvg("02", "CONTRIBUTION ACTIVITY", `@${data.login}`),
    ],
    [path.join(assetsDir, "shooter.svg"), renderShooterSvg(data)],
    [path.join(values.out, "README.md"), buildReadme(data)],
  ];

  data.selectedRepos.forEach((repo, idx) => {
    files.push([
      path.join(assetsDir, `repo-${idx + 1}.svg`),
      renderRepoSvg(repo, idx + 1, data.login),
    ]);
  });

  await Promise.all(files.map(([filePath, content]) => fs.writeFile(filePath, content, "utf8")));
  console.log(`[+] Generated ${path.join(values.out, "README.md")} and SVG assets in ${assetsDir}/`);
}

main().catch((err) => {
  console.error(`[!] Failed: ${err.message}`);
  process.exit(1);
});