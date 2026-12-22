// Links to the wider web (or in-page anchors) keep normal browser navigation;
// everything else is treated as a workspace/local file reference.
export const isExternalHref = (href?: string): boolean =>
  !!href && (/^(https?:|mailto:|tel:|data:)/i.test(href) || href.startsWith('#'));

const SAFE_MARKDOWN_PROTOCOL = /^(?:https?|ircs?|mailto|xmpp|tel)$/i;
const FILE_URL_SCHEME = /^file:/i;
// Match Windows drive paths whether separators/colons are raw or percent-encoded
// by micromark (e.g. `E:\foo\bar.png` arrives as `E:%5Cfoo%5Cbar.png`).
const WINDOWS_DRIVE_PATH = /^[A-Za-z](?:%3A|:)(?:[\\/]|%5C|%2F)/i;
const FILE_LINE_REFERENCE = /^[^:/?#\s][^/?#]*\.[^:/?#\s]+:\d+(?::\d+)?$/;
const LINE_HASH_SUFFIX = /#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;
const LINE_COLON_SUFFIX = /:(\d+)(?::\d+)?$/;

/**
 * Custom `urlTransform` for `react-markdown`.
 *
 * `react-markdown`'s `defaultUrlTransform` blanks out any URL whose prefix
 * before `:` is not in `http|https|mailto|irc|ircs|xmpp`, which silently wipes
 * `file:///...` URLs, Windows drive paths (`E:/...`, `E:\...`), and bare
 * `file.ext:line` references before our `a`/`img` renderers ever see them.
 * Dangerous schemes such as `javascript:` and `vbscript:` remain blocked.
 */
export function markdownUrlTransform(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }

  if (
    FILE_URL_SCHEME.test(trimmed)
    || WINDOWS_DRIVE_PATH.test(trimmed)
    || FILE_LINE_REFERENCE.test(trimmed)
  ) {
    return value;
  }

  const colon = value.indexOf(':');
  const questionMark = value.indexOf('?');
  const numberSign = value.indexOf('#');
  const slash = value.indexOf('/');

  if (
    colon === -1
    || (slash !== -1 && colon > slash)
    || (questionMark !== -1 && colon > questionMark)
    || (numberSign !== -1 && colon > numberSign)
    || SAFE_MARKDOWN_PROTOCOL.test(value.slice(0, colon))
  ) {
    return value;
  }

  return '';
}

/**
 * Decodes percent-encoded UTF-8 sequences in a Markdown href once, preserving
 * literal `%` characters and malformed byte sequences intact.
 */
export function decodeFileHref(value: string): string {
  return value.replace(
    /%(?:[0-7][\da-f]|[cd][\da-f]%[89ab][\da-f]|e[\da-f](?:%[89ab][\da-f]){2}|f[0-4](?:%[89ab][\da-f]){3})/gi,
    (encodedCharacter) => {
      try {
        return decodeURIComponent(encodedCharacter);
      } catch {
        // Preserve invalid UTF-8 (including overlong or surrogate encodings).
        return encodedCharacter;
      }
    },
  );
}

function stripFileScheme(value: string): { path: string; hadFileScheme: boolean } {
  if (!FILE_URL_SCHEME.test(value)) {
    return { path: value, hadFileScheme: false };
  }

  let remainder = value.replace(FILE_URL_SCHEME, '');
  if (remainder.startsWith('//')) {
    remainder = remainder.slice(2);
    if (/^localhost(?:[\\/]|%2F|%5C|$)/i.test(remainder)) {
      remainder = remainder.slice('localhost'.length);
    } else if (!remainder.startsWith('/') && !WINDOWS_DRIVE_PATH.test(remainder)) {
      // UNC network path (`file://server/share/file`).
      remainder = `//${remainder}`;
    }
  }

  // Strip the URL-form leading slash before a Windows drive letter (`/E:/...`).
  remainder = remainder.replace(/^\/([A-Za-z](?:%3A|:)(?:[\\/]|%2F|%5C|$))/i, '$1');
  return { path: remainder, hadFileScheme: true };
}

function extractLineReference(value: string): { pathWithoutLine: string; line: number | null } {
  const hashMatch = value.match(LINE_HASH_SUFFIX);
  if (hashMatch && hashMatch.index !== undefined) {
    return {
      pathWithoutLine: value.slice(0, hashMatch.index),
      line: Number(hashMatch[1]),
    };
  }

  const colonMatch = value.match(LINE_COLON_SUFFIX);
  if (colonMatch && colonMatch.index !== undefined) {
    return {
      pathWithoutLine: value.slice(0, colonMatch.index),
      line: Number(colonMatch[1]),
    };
  }

  return { pathWithoutLine: value, line: null };
}

export type ParsedLocalFileReference = {
  filePath: string;
  line: number | null;
  isDirectory: boolean;
};

/**
 * Normalizes a local file link or fallback label (including `file:///...`,
 * Windows drive paths, `:line[:col]`, and `#L<line>[-L<end>]` anchors) into an
 * exact filesystem path and optional line number.
 */
export function parseLocalFileReference(
  reference: string,
  options?: { decode?: boolean },
): ParsedLocalFileReference {
  const trimmed = reference.trim();
  const { path: withoutScheme, hadFileScheme } = stripFileScheme(trimmed);
  const { pathWithoutLine, line } = extractLineReference(withoutScheme);
  const cleaned = hadFileScheme ? pathWithoutLine.replace(/[?#].*$/, '') : pathWithoutLine;

  let filePath = options?.decode ? decodeFileHref(cleaned) : cleaned;
  if (hadFileScheme) {
    filePath = filePath.replace(/^\/([A-Za-z]:(?:[\\/]|$))/, '$1');
  }

  const isDirectory = filePath.endsWith('/') || filePath.endsWith('\\');
  return { filePath, line, isDirectory };
}

/**
 * Reports whether a link target or fallback text looks like a local file or
 * directory path (relative, POSIX absolute, Windows drive, or `file://` URL).
 */
export function looksLikeFilePath(value?: string): value is string {
  if (!value || isExternalHref(value)) {
    return false;
  }

  const trimmed = value.trim();
  if (!trimmed || trimmed === '#') {
    return false;
  }

  if (FILE_URL_SCHEME.test(trimmed)) {
    return Boolean(parseLocalFileReference(trimmed, { decode: true }).filePath);
  }

  const { pathWithoutLine } = extractLineReference(trimmed);
  if (!pathWithoutLine || pathWithoutLine === '#') {
    return false;
  }

  return /[\\/]/.test(pathWithoutLine) || /\.[a-z0-9]+$/i.test(pathWithoutLine);
}

/**
 * Converts a Markdown image `src` into the filesystem path expected by the
 * authenticated file-tree API.
 */
export function toWorkspaceImagePath(src: string): string {
  let { filePath } = parseLocalFileReference(src, { decode: true });
  if (filePath.startsWith('./') || filePath.startsWith('.\\')) {
    filePath = filePath.slice(2);
  }
  return filePath;
}

/**
 * Returns whether a filesystem path is absolute (POSIX, Windows drive, or UNC).
 */
export function isAbsoluteFilePath(filePath: string): boolean {
  return (
    filePath.startsWith('/')
    || /^[A-Za-z]:[\\/]/.test(filePath)
    || filePath.startsWith('\\\\')
  );
}

/**
 * Resolves a potentially relative `targetPath` (such as `./chart.png` or
 * `../report.html` inside a previewed Markdown file) against `baseFilePath`.
 */
export function resolveRelativeFilePath(baseFilePath: string | undefined, targetPath: string): string {
  if (!baseFilePath || isAbsoluteFilePath(targetPath)) {
    return targetPath;
  }

  const normalizedBase = baseFilePath.replace(/\\/g, '/');
  const lastSlash = normalizedBase.lastIndexOf('/');
  const baseDir = lastSlash === -1 ? '' : normalizedBase.slice(0, lastSlash);
  const normalizedTarget = targetPath.replace(/\\/g, '/');
  const combined = baseDir ? `${baseDir}/${normalizedTarget}` : normalizedTarget;

  const windowsDriveMatch = combined.match(/^([A-Za-z]:)\/(.*)$/);
  const prefix = windowsDriveMatch ? `${windowsDriveMatch[1]}/` : combined.startsWith('/') ? '/' : '';
  const body = windowsDriveMatch
    ? windowsDriveMatch[2]
    : combined.startsWith('/')
      ? combined.slice(1)
      : combined;

  const resolvedSegments: string[] = [];
  for (const segment of body.split('/')) {
    if (!segment || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (resolvedSegments.length > 0 && resolvedSegments[resolvedSegments.length - 1] !== '..') {
        resolvedSegments.pop();
      } else if (!prefix) {
        resolvedSegments.push('..');
      }
      continue;
    }
    resolvedSegments.push(segment);
  }

  const suffix = targetPath.endsWith('/') || targetPath.endsWith('\\') ? '/' : '';
  return `${prefix}${resolvedSegments.join('/')}${suffix}`;
}
