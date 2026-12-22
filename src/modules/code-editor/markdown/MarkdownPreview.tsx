import { useEffect, useMemo, useState } from 'react';
import type { Components } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { ImageOff } from 'lucide-react';

import { usePaletteOps } from '@/modules/command-palette';
import MarkdownCodeBlock from '@/modules/code-editor/markdown/MarkdownCodeBlock';
import { api } from '@/shared/api';
import {
  decodeFileHref,
  isExternalHref,
  looksLikeFilePath,
  markdownUrlTransform,
  parseLocalFileReference,
  resolveRelativeFilePath,
  toWorkspaceImagePath,
} from '@/shared/localFileLinks';

type MarkdownPreviewProps = {
  content: string;
  projectId?: string;
  baseFilePath?: string;
};

const isBrowserLoadableSrc = (src: string): boolean => /^(https?:|data:|blob:)/i.test(src);

type LoadedPreviewImage = { key: string; url: string | null; failed: boolean };

function PreviewMarkdownImage({
  src,
  alt,
  title,
  projectId,
  baseFilePath,
}: {
  src?: string;
  alt?: string;
  title?: string;
  projectId?: string;
  baseFilePath?: string;
}) {
  const source = src ?? '';
  const passthrough = !source || isBrowserLoadableSrc(source);
  const resolvedPath = useMemo(() => {
    if (passthrough) {
      return '';
    }
    return resolveRelativeFilePath(baseFilePath, toWorkspaceImagePath(source));
  }, [baseFilePath, passthrough, source]);

  const key = `${projectId ?? ''}:${resolvedPath}`;
  const [loaded, setLoaded] = useState<LoadedPreviewImage | null>(null);

  useEffect(() => {
    if (passthrough || !projectId || !resolvedPath) {
      return;
    }

    let objectUrl: string | null = null;
    const controller = new AbortController();

    const load = async () => {
      try {
        const response = await api.readFileBlob(projectId, resolvedPath, { signal: controller.signal });
        if (!response.ok) {
          setLoaded({ key, url: null, failed: true });
          return;
        }
        const blob = await response.blob();
        objectUrl = URL.createObjectURL(blob);
        setLoaded({ key, url: objectUrl, failed: false });
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          return;
        }
        setLoaded({ key, url: null, failed: true });
      }
    };

    void load();

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [key, passthrough, projectId, resolvedPath]);

  if (!source) {
    return null;
  }

  if (passthrough) {
    return <img src={source} alt={alt ?? ''} title={title} loading="lazy" />;
  }

  const current = loaded && loaded.key === key ? loaded : null;
  if (!projectId || current?.failed) {
    return (
      <span
        className="my-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-muted px-2 py-1 text-xs text-muted-foreground"
        title={source}
      >
        <ImageOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{alt || title || source}</span>
      </span>
    );
  }

  if (!current?.url) {
    return <span className="my-2 block h-40 max-w-md animate-pulse rounded-xl border border-border/50 bg-muted" />;
  }

  return <img src={current.url} alt={alt ?? ''} title={title} loading="lazy" />;
}

const baseMarkdownPreviewComponents: Components = {
  code: MarkdownCodeBlock,
  // MarkdownCodeBlock renders its own highlighted <pre>; passthrough prevents a
  // second Typography-styled <pre> shell from framing it.
  pre: ({ children }) => <>{children}</>,
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-4 border-gray-300 pl-4 italic text-gray-600 dark:border-gray-600 dark:text-gray-400">
      {children}
    </blockquote>
  ),
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="min-w-full border-collapse border border-gray-200 dark:border-gray-700">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-gray-50 dark:bg-gray-800">{children}</thead>,
  th: ({ children }) => (
    <th className="border border-gray-200 px-3 py-2 text-left text-sm font-semibold dark:border-gray-700">{children}</th>
  ),
  td: ({ children }) => (
    <td className="border border-gray-200 px-3 py-2 align-top text-sm dark:border-gray-700">{children}</td>
  ),
};

/** Used by the prd-editor module, and by CodeEditorSurface inside code-editor, to render markdown source as formatted preview output. */
export default function MarkdownPreview({ content, projectId, baseFilePath }: MarkdownPreviewProps) {
  const { openFileInEditor, openDirectory } = usePaletteOps();
  const remarkPlugins = useMemo(() => [remarkGfm, [remarkMath, { singleDollarTextMath: false }]] as any, []);
  const rehypePlugins = useMemo(() => [rehypeKatex], []);

  const components = useMemo<Components>(
    () => ({
      ...baseMarkdownPreviewComponents,
      img: ({ src, alt, title }) => (
        <PreviewMarkdownImage
          src={src}
          alt={alt}
          title={title}
          projectId={projectId}
          baseFilePath={baseFilePath}
        />
      ),
      a: ({ href, children }) => {
        if (href && !isExternalHref(href) && looksLikeFilePath(decodeFileHref(href))) {
          return (
            <a
              href={href}
              className="cursor-pointer text-blue-600 hover:underline dark:text-blue-400"
              onClick={(event) => {
                event.preventDefault();
                const parsed = parseLocalFileReference(href, { decode: true });
                const resolvedPath = resolveRelativeFilePath(baseFilePath, parsed.filePath);
                if (parsed.isDirectory) {
                  openDirectory(resolvedPath);
                  return;
                }
                openFileInEditor(resolvedPath, parsed.line);
              }}
            >
              {children}
            </a>
          );
        }

        return (
          <a href={href} className="text-blue-600 hover:underline dark:text-blue-400" target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        );
      },
    }),
    [baseFilePath, openDirectory, openFileInEditor, projectId],
  );

  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      urlTransform={markdownUrlTransform}
      components={components}
    >
      {content}
    </ReactMarkdown>
  );
}
