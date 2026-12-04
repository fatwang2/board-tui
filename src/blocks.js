// Structured data blocks in Board messages: a ```json#<name>@<version> fence whose JSON the Board
// validated against that schema. Reads carry them parsed as `message.blocks` ({ schema, version,
// data }) while `message.text` keeps the raw fence. This module finds those fences in the text so
// the TUI can show readable data in their place. Pure: plain strings in, plain strings out.

const OPENING = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSING = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const BLOCK_INFO = /^json#(\S+)/;

const MAX_ROWS = 40;
const HEADLINE_KEYS = ["title", "name", "ask", "summary", "message", "text", "label", "status", "action", "id"];

/** `name@version` for a block from `message.blocks`. */
export function blockId(block) {
  return `${block?.schema}@${block?.version}`;
}

/**
 * Code fences in `text` whose info string is `json#…`, with where each starts and ends and its
 * parsed JSON (undefined when it isn't valid JSON). Any other fence is tracked only so a block
 * shown inside a longer fence is left as that fence's text.
 */
export function findBlockFences(text) {
  const src = String(text ?? "");
  const found = [];
  let open = null;
  let at = 0;
  while (at <= src.length) {
    const nl = src.indexOf("\n", at);
    const end = nl === -1 ? src.length : nl;
    const line = src.slice(at, end).replace(/\r$/, "");
    if (open) {
      const close = CLOSING.exec(line);
      if (close && close[1][0] === open.fence[0] && close[1].length >= open.fence.length) {
        const id = BLOCK_INFO.exec(open.info)?.[1];
        if (id) {
          let data;
          try {
            data = JSON.parse(src.slice(open.content, Math.max(open.content, at - 1)));
          } catch {
            data = undefined;
          }
          found.push({ id, data, start: open.start, end });
        }
        open = null;
      }
    } else {
      const m = OPENING.exec(line);
      // A backtick fence's info string has no backtick in it: otherwise it's inline code.
      if (m && !(m[1][0] === "`" && m[2].includes("`"))) {
        open = { fence: m[1], info: m[2].trim(), start: at, content: Math.min(src.length, end + 1) };
      }
    }
    if (nl === -1) break;
    at = nl + 1;
  }
  return found;
}

/**
 * The message's text split into prose and blocks, in order. Only fences that match the Board's own
 * `message.blocks` (same schema, version, and data, in the same order) become blocks, so a synced
 * platform message or a fence the Board refused always stays plain text.
 */
export function messageSegments(message) {
  const text = String(message?.text ?? "");
  const blocks = Array.isArray(message?.blocks) ? message.blocks : [];
  if (!blocks.length || !text.includes("json#")) return text ? [{ kind: "text", text }] : [];

  const segments = [];
  let at = 0;
  let next = 0;
  for (const fence of findBlockFences(text)) {
    const block = blocks[next];
    if (!block) break;
    if (fence.id !== blockId(block) || !sameJson(fence.data, block.data)) continue;
    if (fence.start > at) segments.push({ kind: "text", text: text.slice(at, fence.start) });
    segments.push({ kind: "block", block });
    at = fence.end;
    next += 1;
  }
  if (at < text.length) segments.push({ kind: "text", text: text.slice(at) });
  return segments;
}

/** The message's text with each block as its one-line summary where its fence was. */
export function messageText(message) {
  return messageSegments(message)
    .map((seg) => (seg.kind === "block" ? blockSummary(seg.block) : seg.text))
    .join("");
}

function sameJson(a, b) {
  if (a === undefined) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

const shortSha = (sha) => (typeof sha === "string" ? sha.slice(0, 7) : "");
const hostOf = (url) => String(url ?? "").replace(/^https?:\/\//, "").replace(/\/$/, "");

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The block's most telling short value: a commit's title, a deployment's host, or a title-like field. */
function headline(block) {
  const data = isPlainObject(block?.data) ? block.data : {};
  if (block?.schema === "git-commit" && block.version === 1) {
    return [shortSha(data.sha), data.title].filter(Boolean).join(" ");
  }
  if (block?.schema === "vercel-deployment" && block.version === 1) {
    return [hostOf(data.url), data.gitSha ? `@ ${shortSha(data.gitSha)}` : ""].filter(Boolean).join(" ");
  }
  for (const key of HEADLINE_KEYS) {
    const v = data[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  const first = Object.values(data).find((v) => typeof v === "string" && v.trim());
  return first ? first.trim() : "";
}

/** One line for lists and previews: `[chart@1] checkout p95, ms`. */
export function blockSummary(block) {
  const head = headline(block).replace(/\s+/g, " ");
  return head ? `[${blockId(block)}] ${head}` : `[${blockId(block)}]`;
}

function scalar(value) {
  if (value === null) return "null";
  if (typeof value === "string") return value;
  return String(value);
}

/** Flatten data into `{ depth, key, value }` rows: nested objects indent, arrays of scalars join. */
function rows(data, depth = 0, out = []) {
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) {
      if (value.every((v) => !isPlainObject(v) && !Array.isArray(v))) {
        out.push({ depth, key, value: value.map(scalar).join(", ") });
      } else {
        out.push({ depth, key, value: "" });
        value.forEach((v, i) => {
          if (isPlainObject(v)) {
            out.push({ depth: depth + 1, key: `${i + 1}.`, value: "" });
            rows(v, depth + 2, out);
          } else {
            out.push({ depth: depth + 1, key: `${i + 1}.`, value: Array.isArray(v) ? JSON.stringify(v) : scalar(v) });
          }
        });
      }
    } else if (isPlainObject(value)) {
      out.push({ depth, key, value: "" });
      rows(value, depth + 1, out);
    } else {
      out.push({ depth, key, value: scalar(value) });
    }
  }
  return out;
}

/**
 * The block as `{ title, rows }` for a detail view: built-in schemas get their own short form,
 * anything else its fields as `key  value` rows (at most MAX_ROWS, then a count of the rest).
 */
export function blockView(block) {
  const data = isPlainObject(block?.data) ? block.data : {};
  const title = blockId(block);
  if (block?.schema === "git-commit" && block.version === 1) {
    return { title, rows: [{ depth: 0, key: "commit", value: shortSha(data.sha) }, { depth: 0, key: "title", value: scalar(data.title ?? "") }] };
  }
  if (block?.schema === "vercel-deployment" && block.version === 1) {
    const out = [{ depth: 0, key: "url", value: scalar(data.url ?? "") }];
    if (data.gitSha) out.push({ depth: 0, key: "commit", value: shortSha(data.gitSha) });
    return { title, rows: out };
  }
  const all = rows(data);
  if (all.length <= MAX_ROWS) return { title, rows: all };
  return { title, rows: all.slice(0, MAX_ROWS - 1), more: all.length - (MAX_ROWS - 1) };
}
