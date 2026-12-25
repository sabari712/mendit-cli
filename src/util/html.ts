// Copyright (c) 2026 Sabarinathan. SPDX-License-Identifier: MIT
/**
 * Small, dependency-free HTML → Markdown converter for web_fetch. Optimized
 * for documentation pages: keeps headings, paragraphs, lists, links, code
 * blocks and tables; drops scripts, styles, navigation and boilerplate.
 */
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", copy: "©", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function htmlTitle(html: string): string | undefined {
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  return t ? decodeEntities(t.replace(/\s+/g, " ").trim()) : undefined;
}

export function htmlToMarkdown(html: string, baseUrl?: string): string {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<(script|style|noscript|svg|template|iframe|canvas|head)[\s\S]*?<\/\1>/gi, "");
  // Focus on the main content when the page marks it.
  const main = s.match(/<main[\s\S]*?<\/main>/i)?.[0] ?? s.match(/<article[\s\S]*?<\/article>/i)?.[0];
  if (main) s = main;
  s = s.replace(/<(nav|footer|aside|form|button)[\s\S]*?<\/\1>/gi, "");

  const abs = (href: string) => {
    try {
      return baseUrl ? new URL(href, baseUrl).href : href;
    } catch {
      return href;
    }
  };
  // Code blocks first so their contents are not reformatted.
  const blocks: string[] = [];
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner: string) => {
    const lang = inner.match(/class="[^"]*language-([\w+-]+)/)?.[1] ?? "";
    const code = decodeEntities(inner.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""));
    blocks.push(`\n\`\`\`${lang}\n${code.replace(/\n+$/, "")}\n\`\`\`\n`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n: string, t: string) => `\n\n${"#".repeat(Number(n))} ${t.replace(/<[^>]+>/g, "").trim()}\n\n`);
  s = s.replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, t: string) => {
    const text = t.replace(/<[^>]+>/g, "").trim();
    if (!text) return "";
    if (href.startsWith("#") || href.startsWith("javascript:")) return text;
    return `[${text}](${abs(decodeEntities(href))})`;
  });
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, "**$2**");
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, "_$2_");
  s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, c: string) => `\`${c.replace(/<[^>]+>/g, "")}\``);
  s = s.replace(/<li[^>]*>/gi, "\n- ");
  s = s.replace(/<\/(ul|ol)>/gi, "\n");
  s = s.replace(/<tr[^>]*>/gi, "\n|");
  s = s.replace(/<\/t[dh]>/gi, " |");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|section|header|table|blockquote|dl|dd|dt|figure)>/gi, "\n\n");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  s = s.replace(/[ \t\f\v]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n");
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => blocks[Number(i)]);
  return s.trim();
}
