import React, { useEffect, useRef, useState } from 'react';
import { NodeResizer } from '@xyflow/react';
import { EditorView, basicSetup } from 'codemirror';
import { Compartment, EditorState } from '@codemirror/state';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { oneDark } from '@codemirror/theme-one-dark';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Text } from '@astryxdesign/core/Text';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Selector } from '@astryxdesign/core/Selector';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { Banner } from '@astryxdesign/core/Banner';
import { useToast } from '@astryxdesign/core/Toast';
import { Code2, Copy, FolderOpen, Save, X } from 'lucide-react';
import { useCanvasStore } from '../../store/canvasStore';
import { ptySocket } from '../../services/ptySocket';
import type { CodeLanguage, CodeNodeData } from '../../types';

const LANGUAGE_OPTIONS: { value: CodeLanguage; label: string }[] = [
  { value: 'typescript', label: 'TypeScript' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'json', label: 'JSON' },
  { value: 'markdown', label: 'Markdown' },
  { value: 'python', label: 'Python' },
  { value: 'text', label: 'Plain Text' },
];

function inferLanguageFromPath(filePath: string): CodeLanguage | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return 'javascript';
  }
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'markdown';
  if (lower.endsWith('.py')) return 'python';
  return null;
}

function getLanguageExtension(lang: CodeLanguage) {
  switch (lang) {
    case 'typescript':
      return javascript({ typescript: true, jsx: true });
    case 'javascript':
      return javascript({ jsx: true });
    case 'json':
      return json();
    case 'markdown':
      return markdown();
    case 'python':
      return python();
    default:
      return [];
  }
}

export const CodeEditorNode: React.FC<any> = ({ id, data, selected }) => {
  const nodeData = data as CodeNodeData;
  const removeNode = useCanvasStore((s) => s.removeNode);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const colorMode = useCanvasStore((s) => s.colorMode);
  const showToast = useToast();

  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompartmentRef = useRef(new Compartment());
  const themeCompartmentRef = useRef(new Compartment());
  const isInternalChangeRef = useRef(false);

  const [showFileBar, setShowFileBar] = useState(Boolean(nodeData.filePath));
  const [pathDraft, setPathDraft] = useState(nodeData.filePath || '');
  const [fileBusy, setFileBusy] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  const language: CodeLanguage = nodeData.language || 'typescript';
  const isDirty = Boolean(nodeData.filePath && nodeData.code !== (nodeData.savedCode ?? nodeData.code));

  useEffect(() => {
    setPathDraft(nodeData.filePath || '');
  }, [nodeData.filePath]);

  useEffect(() => {
    const host = editorHostRef.current;
    if (!host) return;

    const state = EditorState.create({
      doc: nodeData.code || '',
      extensions: [
        basicSetup,
        langCompartmentRef.current.of(getLanguageExtension(language)),
        themeCompartmentRef.current.of(colorMode === 'dark' ? oneDark : []),
        EditorView.theme({
          '&': { height: '100%', fontSize: '12px' },
          '.cm-scroller': { overflow: 'auto', fontFamily: 'var(--font-mono, monospace)' },
        }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          isInternalChangeRef.current = true;
          updateNodeData(id, { code: update.state.doc.toString() });
          queueMicrotask(() => {
            isInternalChangeRef.current = false;
          });
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: host,
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [id]);

  // Reconfigure language & theme without recreating editor state
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: langCompartmentRef.current.reconfigure(getLanguageExtension(language)),
    });
  }, [language]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(colorMode === 'dark' ? oneDark : []),
    });
  }, [colorMode]);

  // Apply external updates (e.g., Canvas MCP canvas_update_card or file load)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || isInternalChangeRef.current) return;
    const currentDoc = view.state.doc.toString();
    const nextDoc = nodeData.code || '';
    if (currentDoc !== nextDoc) {
      view.dispatch({
        changes: { from: 0, to: currentDoc.length, insert: nextDoc },
      });
    }
  }, [nodeData.code]);

  const handleLoadFile = async () => {
    const target = pathDraft.trim();
    if (!target) return;
    setFileBusy(true);
    setFileError(null);
    try {
      const payload = await ptySocket.readWorkspaceFile(target);
      const inferred = inferLanguageFromPath(payload.relativePath);
      updateNodeData(id, {
        title: payload.relativePath.split('/').pop() || nodeData.title,
        filePath: payload.relativePath,
        code: payload.content,
        savedCode: payload.content,
        lastSavedAt: payload.updatedAt,
        ...(inferred ? { language: inferred } : {}),
      });
      setPathDraft(payload.relativePath);
      showToast({ body: `Arquivo carregado: ${payload.relativePath}`, uniqueID: `code-load-${id}` });
    } catch (err: any) {
      setFileError(err?.message || 'Erro ao carregar arquivo do workspace.');
    } finally {
      setFileBusy(false);
    }
  };

  const handleSaveFile = async () => {
    const target = (pathDraft.trim() || nodeData.filePath || '').trim();
    if (!target) {
      setShowFileBar(true);
      setFileError('Informe o caminho relativo no workspace antes de salvar.');
      return;
    }
    setFileBusy(true);
    setFileError(null);
    try {
      const content = viewRef.current ? viewRef.current.state.doc.toString() : nodeData.code || '';
      const payload = await ptySocket.writeWorkspaceFile(target, content);
      updateNodeData(id, {
        title: payload.relativePath.split('/').pop() || nodeData.title,
        filePath: payload.relativePath,
        code: payload.content,
        savedCode: payload.content,
        lastSavedAt: payload.updatedAt,
      });
      setPathDraft(payload.relativePath);
      showToast({ body: `Salvo com segurança em ${payload.relativePath}`, uniqueID: `code-save-${id}` });
    } catch (err: any) {
      setFileError(err?.message || 'Erro ao salvar arquivo.');
    } finally {
      setFileBusy(false);
    }
  };

  const handleCopyCode = async () => {
    try {
      const text = viewRef.current ? viewRef.current.state.doc.toString() : nodeData.code || '';
      await navigator.clipboard.writeText(text);
      showToast({ body: 'Código copiado.', uniqueID: `code-copy-${id}` });
    } catch {
      showToast({ body: 'Falha ao copiar código.', type: 'error', uniqueID: `code-copy-err-${id}` });
    }
  };

  return (
    <Card
      variant="default"
      elevation={selected ? 'high' : 'med'}
      padding={0}
      width="100%"
      height="100%"
    >
      <NodeResizer isVisible={selected} minWidth={380} minHeight={260} />
      <VStack gap={0} width="100%" height="100%">
        <HStack
          gap={1.5}
          paddingInline={3}
          paddingBlock={1.5}
          hAlign="between"
          vAlign="center"
          className="node-drag-handle cursor-grab active:cursor-grabbing border-b border-border select-none"
        >
          <HStack gap={1.5} vAlign="center" className="min-w-0">
            <Code2 className="w-4 h-4 text-accent shrink-0" />
            <Text weight="semibold" size="sm" maxLines={1}>
              {nodeData.title || 'Code Editor'}
            </Text>
            {nodeData.filePath && (
              <Token
                size="sm"
                color={isDirty ? 'orange' : 'green'}
                label={isDirty ? `${nodeData.filePath} · Unsaved` : nodeData.filePath}
              />
            )}
          </HStack>

          <HStack gap={1} vAlign="center" className="nodrag shrink-0">
            <VStack gap={0} className="w-32">
              <Selector
                label="Language"
                isLabelHidden
                size="sm"
                value={language}
                onChange={(val) => {
                  if (val) updateNodeData(id, { language: val as CodeLanguage });
                }}
                options={LANGUAGE_OPTIONS}
              />
            </VStack>

            <IconButton
              size="sm"
              variant={showFileBar ? 'primary' : 'ghost'}
              label="Abrir ou vincular arquivo"
              tooltip="Vincular arquivo do workspace"
              icon={<FolderOpen className="w-3.5 h-3.5" />}
              onClick={() => setShowFileBar((prev) => !prev)}
            />

            <IconButton
              size="sm"
              variant={isDirty ? 'primary' : 'secondary'}
              label="Salvar arquivo"
              tooltip="Salvar no workspace"
              isLoading={fileBusy}
              icon={<Save className="w-3.5 h-3.5" />}
              onClick={handleSaveFile}
            />

            <IconButton
              size="sm"
              variant="ghost"
              label="Copiar código"
              tooltip="Copiar código"
              icon={<Copy className="w-3.5 h-3.5" />}
              onClick={handleCopyCode}
            />

            <IconButton
              size="sm"
              variant="ghost"
              label="Fechar editor"
              icon={<X className="w-3.5 h-3.5" />}
              onClick={() => removeNode(id)}
            />
          </HStack>
        </HStack>

        {showFileBar && (
          <HStack
            gap={1.5}
            paddingInline={2}
            paddingBlock={1.5}
            vAlign="center"
            className="nodrag border-b border-border bg-surface"
          >
            <VStack gap={0} className="flex-1 min-w-0">
              <TextInput
                label="Caminho no workspace"
                isLabelHidden
                size="sm"
                placeholder="ex: src/App.tsx ou backend/main.go"
                value={pathDraft}
                onChange={setPathDraft}
                onEnter={handleLoadFile}
              />
            </VStack>
            <Button
              size="sm"
              variant="secondary"
              label="Load"
              isLoading={fileBusy}
              onClick={handleLoadFile}
            />
            <Button
              size="sm"
              variant="primary"
              label="Save"
              isLoading={fileBusy}
              onClick={handleSaveFile}
            />
          </HStack>
        )}

        {fileError && (
          <Banner
            status="error"
            container="section"
            title="Erro de arquivo"
            description={fileError}
          />
        )}

        <VStack
          ref={editorHostRef}
          gap={0}
          width="100%"
          height="100%"
          className="flex-1 min-h-0 overflow-hidden nodrag nowheel"
        />
      </VStack>
    </Card>
  );
};
