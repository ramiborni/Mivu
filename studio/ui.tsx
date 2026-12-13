import type { ReactNode, SVGProps } from "react";

/** 16px line icons drawn on a 24-unit grid, stroked in currentColor. */
const paths = {
  plus: "M12 5v14M5 12h14",
  arrowUp: "M12 19V5M5 12l7-7 7 7",
  runs: "M4 6h16M4 12h10M4 18h7",
  skills: "M12 3l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.4 6.8 19.1l1-5.8L3.5 9.2l5.9-.9z",
  clock: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
  tool: "M14.7 6.3a4 4 0 0 0-5.2 5.2L4 17v3h3l5.5-5.5a4 4 0 0 0 5.2-5.2l-2.4 2.4-2.2-.6-.6-2.2z",
  check: "M5 12.5l4.5 4.5L19 7.5",
  x: "M6 6l12 12M18 6L6 18",
  chevron: "M9 6l6 6-6 6",
  menu: "M4 7h16M4 12h16M4 17h16",
  panel: "M4 5h16v14H4zM15 5v14",
  plug: "M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0zM12 16v5",
  signOut: "M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10",
  copy: "M8 8h11v11H8zM5 16V5h11",
  shield: "M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z",
  alert: "M12 8v5M12 16.5v.5M10.3 3.9L2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
  inbox: "M4 13h4l2 3h4l2-3h4M4 13l2.5-8h11L20 13v6H4z",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-3.5-3.5",
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 16, ...rest }: { name: IconName; size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...rest}>
      <path d={paths[name]} />
    </svg>
  );
}

export function Mark() {
  return (
    <svg className="mark" width="22" height="22" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="var(--accent)" />
      <path d="M8 22V10l8 7 8-7v12" fill="none" stroke="var(--accent-ink)" strokeWidth="3" strokeLinejoin="round" />
    </svg>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

const tones: Record<string, "ok" | "bad" | "warn" | "muted" | "info"> = {
  completed: "ok", passed: "ok", done: "ok", executing: "info", expired: "muted", approved: "ok", delivered: "ok", active: "ok",
  failed: "bad", rejected: "bad", regressed: "bad", denied: "bad",
  pending: "warn", waiting_approval: "warn", uncertain: "warn", running: "info", draft: "muted",
};

export function Pill({ value, label }: { value: string; label?: string }) {
  return <span className={"pill tone-" + (tones[value] ?? "muted")}>{label ?? value.replace(/_/g, " ")}</span>;
}

export function Dot({ value }: { value: string }) {
  return <span className={"dot tone-" + (tones[value] ?? "muted")} aria-hidden="true" />;
}

/** A short relative time such as "now", "4m", "3h" or "2d". */
export function ago(value: string | number | undefined, now = Date.now()) {
  if (value === undefined) return "";
  const seconds = Math.max(0, Math.round((now - new Date(value).getTime()) / 1000));
  if (seconds < 45) return "now";
  if (seconds < 3600) return Math.round(seconds / 60) + "m";
  if (seconds < 86400) return Math.round(seconds / 3600) + "h";
  return Math.round(seconds / 86400) + "d";
}

/** "just now" or "4m ago", for sentences. */
export function since(value: string | number | undefined) {
  const short = ago(value);
  return short === "now" ? "just now" : short + " ago";
}

export function duration(start?: string, end?: string) {
  if (!start || !end) return "";
  const ms = new Date(end).getTime() - new Date(start).getTime();
  return ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";
}

/** Renders model text: paragraphs, "- " lists, **bold** and `code`. Never injects HTML. */
export function Prose({ text }: { text: string }) {
  const inline = (line: string) => line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, index) =>
    part.startsWith("**") && part.endsWith("**") ? <strong key={index}>{part.slice(2, -2)}</strong>
      : part.startsWith("`") && part.endsWith("`") ? <code key={index}>{part.slice(1, -1)}</code>
      : part);
  const blocks: ReactNode[] = [];
  for (const [index, block] of text.trim().split(/\n{2,}/).entries()) {
    // Group consecutive "- " lines into a list and other lines into paragraphs, so a lead-in line can precede a list.
    let lines: string[] = [];
    let items: string[] = [];
    const flush = (key: string) => {
      if (lines.length) blocks.push(<p key={key + "p"}>{lines.map((line, i) => <span key={i}>{i > 0 && <br />}{inline(line)}</span>)}</p>);
      if (items.length) blocks.push(<ul key={key + "u"}>{items.map((item, i) => <li key={i}>{inline(item)}</li>)}</ul>);
      lines = [];
      items = [];
    };
    block.split("\n").forEach((line, i) => {
      const item = line.match(/^\s*[-*] (.*)$/);
      if (item) { if (lines.length) flush(index + "-" + i); items.push(item[1]); }
      else { if (items.length) flush(index + "-" + i); lines.push(line); }
    });
    flush(index + "-end");
  }
  return <div className="prose">{blocks}</div>;
}

export function Json({ value, limit = 6000 }: { value: unknown; limit?: number }) {
  const text = JSON.stringify(value, null, 2) ?? "undefined";
  return <pre className="json">{text.length > limit ? text.slice(0, limit) + "\n… " + (text.length - limit) + " more characters" : text}</pre>;
}

export function initials(name: string) {
  return name.slice(0, 1).toUpperCase();
}

/** A stable hue for a workspace avatar, kept away from violet. */
export function hue(name: string) {
  const palette = [168, 200, 32, 12, 142, 48, 188];
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return palette[hash % palette.length];
}
