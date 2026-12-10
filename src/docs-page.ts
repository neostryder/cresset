const escapeHtml = (value: string): string => value.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);

/** Inline code, bold, and http links. The input is escaped first, so nothing in the source can inject markup. */
function inline(raw: string): string {
  const parts = raw.split(/(`[^`]+`)/);
  return parts
    .map((part) => {
      if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      return escapeHtml(part)
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" rel="noreferrer">$1</a>');
    })
    .join("");
}

/** Renders the small Markdown subset INTEGRATION.md uses: headings, paragraphs, lists, fenced code, and pipe tables. */
export function renderMarkdown(source: string): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.startsWith("```")) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").startsWith("```")) code.push(lines[index++] ?? "");
      index += 1;
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,4}) (.+)$/.exec(line);
    if (heading?.[1] !== undefined && heading[2] !== undefined) {
      const level = heading[1].length;
      const slug = heading[2].toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      out.push(`<h${level} id="${slug}">${inline(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }
    if (line.startsWith("|") && /^\|[\s:|-]+\|$/.test(lines[index + 1] ?? "")) {
      const cells = (row: string): string[] => row.replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
      const head = cells(line);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && (lines[index] ?? "").startsWith("|")) rows.push(cells(lines[index++] ?? ""));
      out.push(`<div class="tablewrap"><table><thead><tr>${head.map((cell) => `<th>${inline(cell)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^([-*]|\d+\.) /.test(line)) {
      const ordered = /^\d+\./.test(line);
      const items: string[] = [];
      while (index < lines.length && /^([-*]|\d+\.) /.test(lines[index] ?? "")) items.push((lines[index++] ?? "").replace(/^([-*]|\d+\.) /, ""));
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((item) => `<li>${inline(item)}</li>`).join("")}</${tag}>`);
      continue;
    }
    if (line.trim() === "") {
      index += 1;
      continue;
    }
    const paragraph: string[] = [];
    while (index < lines.length && (lines[index] ?? "").trim() !== "" && !/^(#{1,4} |```|\||([-*]|\d+\.) )/.test(lines[index] ?? "")) paragraph.push(lines[index++] ?? "");
    out.push(`<p>${inline(paragraph.join(" "))}</p>`);
  }
  return out.join("\n");
}

const STYLE = `
:root{color-scheme:dark;--bg:#120e0b;--card:#1b140e;--text:#e8dcc8;--strong:#f3e8d2;--muted:#9a8868;--gold:#d9a441;--line:#3a2c20}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f5ecd9;--card:#fbf5e6;--text:#3a2c18;--strong:#22180b;--muted:#7a6845;--gold:#8a5d0c;--line:#d8c8a4}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:17px/1.55 "Alegreya Sans",system-ui,sans-serif}
main{max-width:820px;margin:0 auto;padding:24px 16px 64px}
nav{margin-bottom:16px}
a{color:var(--gold)}
h1,h2,h3,h4{font-family:"Cormorant Garamond",Georgia,serif;color:var(--strong);line-height:1.2}
h1{font-size:40px;font-style:italic;color:var(--gold);margin:8px 0 16px}
h2{font-size:30px;margin:36px 0 8px;border-bottom:1px solid var(--line);padding-bottom:4px}
h3{font-size:23px;margin:24px 0 6px}
code{font:14px ui-monospace,Consolas,monospace;background:var(--card);border:1px solid var(--line);border-radius:4px;padding:1px 5px}
pre{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:12px 14px;overflow-x:auto}
pre code{border:0;padding:0;background:none}
.tablewrap{overflow-x:auto}
table{border-collapse:collapse;min-width:100%}
th,td{border:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}
th{color:var(--strong)}
`;

export function docsPage(nonce: string, markdown: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Cresset integration guide</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Alegreya+Sans:wght@400;500&family=Cormorant+Garamond:ital,wght@0,500;0,600;1,500;1,600&display=swap">
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
<nav><a href="/console">Back to the console</a></nav>
${renderMarkdown(markdown)}
</main>
</body>
</html>`;
}
