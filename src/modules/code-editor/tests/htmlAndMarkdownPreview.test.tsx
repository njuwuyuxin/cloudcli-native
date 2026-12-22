import assert from 'node:assert/strict';

import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import CodeEditor from '@/modules/code-editor/CodeEditor';
import MarkdownPreview from '@/modules/code-editor/markdown/MarkdownPreview';

const { readFile, readFileBlob, filePreviewUrl, filePreviewBaseUrl, openFileInEditor, openDirectory } = vi.hoisted(() => ({
  readFile: vi.fn(),
  readFileBlob: vi.fn(),
  filePreviewUrl: vi.fn((projectId: string, filePath: string) => `/api/file-tree/projects/${projectId}/preview/${filePath}`),
  filePreviewBaseUrl: vi.fn((projectId: string, filePath: string) => `/api/file-tree/projects/${projectId}/preview/${filePath}/`),
  openFileInEditor: vi.fn(),
  openDirectory: vi.fn(),
}));

vi.mock('@/shared/api', () => ({
  api: {
    readFile: (...args: unknown[]) => readFile(...args),
    readFileBlob: (...args: unknown[]) => readFileBlob(...args),
    filePreviewUrl: (projectId: string, filePath: string) => filePreviewUrl(projectId, filePath),
    filePreviewBaseUrl: (projectId: string, filePath: string) => filePreviewBaseUrl(projectId, filePath),
    saveFile: vi.fn(),
  },
  readApiJson: async (response: { json: () => Promise<unknown> }) => response.json(),
}));

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => ({
    openFileInEditor,
    openDirectory,
    openSettings: vi.fn(),
  }),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false }),
}));

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value }: { value: string }) => <pre data-testid="codemirror-mock">{value}</pre>,
}));

const OBJECT_URL = 'blob:mock-preview-img';
URL.createObjectURL = vi.fn(() => OBJECT_URL);
URL.revokeObjectURL = vi.fn();

beforeEach(() => {
  readFile.mockReset();
  readFileBlob.mockReset();
  filePreviewUrl.mockClear();
  filePreviewBaseUrl.mockClear();
  openFileInEditor.mockClear();
  openDirectory.mockClear();
});

test('CodeEditor opens HTML files directly in live preview mode and supports toggling source and opening in a new tab', async () => {
  readFile.mockResolvedValue({
    ok: true,
    json: async () => ({ content: '<!doctype html><h1>Dashboard</h1><script src="./app.js"></script>' }),
  });

  const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);

  try {
    const { findByTitle, getByLabelText, findByTestId } = render(
      <CodeEditor
        file={{ name: 'index.html', path: 'reports/index.html', projectId: 'project-1' }}
        onClose={() => undefined}
        isSidebar
      />,
    );

    const iframe = (await findByTitle('index.html')) as HTMLIFrameElement;
    assert.equal(iframe.tagName, 'IFRAME');
    assert.equal(iframe.getAttribute('src'), '/api/file-tree/projects/project-1/preview/reports/index.html');

    fireEvent.click(getByLabelText('Open HTML preview in new tab'));
    assert.deepEqual(openSpy.mock.calls, [
      ['/api/file-tree/projects/project-1/preview/reports/index.html', '_blank', 'noopener,noreferrer'],
    ]);

    fireEvent.click(getByLabelText('View HTML source'));
    const editor = await findByTestId('codemirror-mock');
    assert.match(editor.textContent ?? '', /Dashboard/);
  } finally {
    openSpy.mockRestore();
  }
});

test('MarkdownPreview resolves relative local images and links against the open markdown file directory', async () => {
  readFileBlob.mockResolvedValue({ ok: true, blob: async () => new Blob(['png']) });

  const { findByRole, getByRole } = render(
    <MarkdownPreview
      projectId="project-1"
      baseFilePath="docs/reports/summary.md"
      content={'![Chart](./chart.png)\n\n[Open Interactive Page](../dashboard/index.html)'}
    />,
  );

  const img = (await findByRole('img')) as HTMLImageElement;
  assert.equal(img.getAttribute('src'), OBJECT_URL);
  await waitFor(() => {
    assert.deepEqual(readFileBlob.mock.calls[0]?.slice(0, 2), ['project-1', 'docs/reports/chart.png']);
  });

  fireEvent.click(getByRole('link', { name: 'Open Interactive Page' }));
  assert.deepEqual(openFileInEditor.mock.calls, [['docs/dashboard/index.html', null]]);
});
