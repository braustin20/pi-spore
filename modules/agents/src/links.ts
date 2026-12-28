import { artifactPathError, type QuestionArtifact } from "@pi-spore/shared";

/**
 * What a URL in the agent's Markdown points at:
 * - `remote`: an `http:` or `https:` address; its image loads only when the user asks;
 * - `local`: a file path, absolute, relative to the workspace folder, or a `file:` URL;
 * - `other`: anything else (`mailto:`, `#anchor`, `data:`), left as a plain link.
 */
export type LinkTarget =
  | { kind: "remote"; url: string; host: string }
  | { kind: "local"; path: string }
  | { kind: "other" };

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Markdown links write spaces and other characters escaped; a bad escape keeps the text as written. */
function decodePath(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function isArtifactPrefix(prefix: string): boolean {
  const scheme = "artifact:";
  let matched = 0;
  let brokenEscape = false;
  for (const char of decodePath(prefix).toLowerCase()) {
    // After a broken escape, its extent is ambiguous. Reserve the scheme if
    // its remaining letters still occur in order before the colon.
    if (char === "%") brokenEscape = true;
    if (char === scheme[matched]) matched++;
    else if (!brokenEscape && !/[\s\p{Cc}\uFFFD]/u.test(char)) return false;
  }
  return matched === scheme.length;
}

// Recognize disguised schemes for rejection only. Fold nested ASCII escapes as they
// complete rather than decoding the whole URL once per layer.
export function hasArtifactScheme(url: string): boolean {
  if (!/^[a%\s\p{Cc}\uFFFD]/iu.test(url)) return false;
  const prefix: string[] = [];
  for (const char of url) {
    if (char === "/") break;
    prefix.push(char);
    while (prefix.at(-3) === "%") {
      const hex = prefix.slice(-2).join("");
      if (!/^[0-7][0-9a-f]$/i.test(hex)) break;
      prefix.length -= 3;
      prefix.push(String.fromCharCode(Number.parseInt(hex, 16)));
    }
    if (prefix.at(-1) === ":") return isArtifactPrefix(prefix.join(""));
  }
  return false;
}

export function artifactReference(url: string): QuestionArtifact | undefined {
  const [, scope, encoded] = /^artifact:(project|workspace)\/(.+)$/.exec(url) ?? [];
  if ((scope !== "workspace" && scope !== "project") || !encoded) return;
  // Markdown encodes spaces and non-ASCII characters. Don't decode syntax or nested escapes.
  if (/%(?!20|[89a-f][0-9a-f])/i.test(encoded)) return;
  const path = decodePath(encoded);
  if (/[%:?#\uFFFD]/.test(path) || artifactPathError(path)) return;
  return { scope, path };
}

export function linkTarget(url: string): LinkTarget {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return { kind: "remote", url: trimmed, host: new URL(trimmed).host };
    } catch {
      return { kind: "other" };
    }
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const { host, pathname } = new URL(trimmed);
      return host === "" ? { kind: "local", path: decodePath(pathname) } : { kind: "other" };
    } catch {
      return { kind: "other" };
    }
  }
  if (trimmed === "" || SCHEME.test(trimmed) || /^[#?]/.test(trimmed) || trimmed.startsWith("//"))
    return { kind: "other" };
  return { kind: "local", path: decodePath(trimmed) };
}

/** A path the chat can show as an image: the server checks the bytes too. */
export const isImagePath = (path: string) => /\.(png|jpe?g|webp|gif)$/i.test(path);

/**
 * react-markdown drops `file:` URLs by default. Keep them, so `linkTarget` sees them; every other URL gets the default
 * treatment.
 */
export function keepFileUrls(url: string, fallback: (url: string) => string): string {
  return /^file:\/\//i.test(url.trim()) ? url : fallback(url);
}
