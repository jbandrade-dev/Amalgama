import React, { useEffect, useRef, useState } from 'react';
import { NodeResizer, useReactFlow } from '@xyflow/react';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Text } from '@astryxdesign/core/Text';
import { Badge } from '@astryxdesign/core/Badge';
import { Token } from '@astryxdesign/core/Token';
import { Banner } from '@astryxdesign/core/Banner';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { useToast } from '@astryxdesign/core/Toast';
import {
  Globe,
  RotateCw,
  ExternalLink,
  X,
  ArrowLeft,
  ArrowRight,
  BookmarkPlus,
  Maximize2,
  MessageSquare,
  ScanEye,
  Copy,
  StickyNote,
} from 'lucide-react';
import type { BrowserActionResult, BrowserSnapshotElement, WebChatPreset, WebPreviewNodeData } from '../../types';
import { useCanvasStore } from '../../store/canvasStore';
import { ptySocket } from '../../services/ptySocket';
import { previewSandboxFor } from './previewSandbox';

const IFRAME_BLOCKED_HOSTS = [
  'claude.ai',
  'chatgpt.com',
  'chat.openai.com',
  'gemini.google.com',
  'grok.com',
  'x.com',
  'perplexity.ai',
  'www.perplexity.ai',
];

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  if (
    trimmed.startsWith('localhost') ||
    trimmed.startsWith('127.0.0.1') ||
    trimmed.startsWith('0.0.0.0')
  ) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

function getHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isLoopbackPreviewUrl(rawUrl: string): boolean {
  const host = getHostname(rawUrl);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

// Loopback hosts that get the isolated preview partition in Electron.
function isLoopbackHost(rawUrl: string): boolean {
  const host = getHostname(rawUrl);
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host === '0.0.0.0'
  );
}

type WebviewClass = 'preview' | 'web';

// A webview partition is fixed at creation, so the card remounts when the URL
// moves between these two classes (the main process picks the partition).
function webviewClassOf(rawUrl: string): WebviewClass {
  return isLoopbackHost(rawUrl) ? 'preview' : 'web';
}

// Never embed Canvas itself (engine, gateway, this page, the Vite dev port):
// with allow-same-origin the embedded page would get full access to the app.
const CANVAS_PORTS = ['4578', '4579'];

function isCanvasOrigin(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (typeof window !== 'undefined' && u.origin === window.location.origin) return true;
    if (!isLoopbackHost(rawUrl)) return false;
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    const ownPort = typeof window !== 'undefined' ? window.location.port : '';
    return CANVAS_PORTS.includes(port) || (ownPort !== '' && port === ownPort);
  } catch {
    return false;
  }
}

const ELECTRON_A11Y_EXTRACTOR_SCRIPT = `
(() => {
  const sel = 'a[href], button, input, select, textarea, [role="button"], [role="link"]';
  const els = Array.from(document.querySelectorAll(sel));
  const out = [];
  let idx = 1;
  for (const el of els) {
    if (idx > 40) break;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag);
    const rawName = el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('value') || '';
    const name = String(rawName).replace(/\\s+/g, ' ').trim().slice(0, 80);
    const ref = '@e' + idx;
    el.setAttribute('data-canvas-agent-ref', ref);
    out.push({
      ref,
      role,
      name: name || tag,
      href: tag === 'a' ? (el.getAttribute('href') || '') : '',
      inputType: tag === 'input' ? (el.getAttribute('type') || 'text') : '',
    });
    idx++;
  }
  return { url: window.location.href, title: document.title || '', elements: out };
})()
`;

interface ElectronWebViewHostProps {
  initialUrl: string;
  partition: string;
  viewportMode: WebPreviewNodeData['viewportMode'];
  onReady: (el: any) => void;
  onUrlChange: (url: string) => void;
}

// Isolated memoized Electron <webview> host: keeps initial `src` uncontrolled so React
// re-renders never fight internal site redirects (e.g. chatgpt.com -> chatgpt.com/ or OAuth).
const ElectronWebViewHost = React.memo<ElectronWebViewHostProps>(
  ({ initialUrl, partition, viewportMode, onReady, onUrlChange }) => {
    const elRef = useRef<any>(null);
    const mountSrcRef = useRef<string>(initialUrl);

    useEffect(() => {
      const wv = elRef.current;
      if (!wv) return;
      onReady(wv);

      const handleNavigate = (ev: any) => {
        if (ev?.url && typeof ev.url === 'string') {
          onUrlChange(ev.url);
        }
      };
      wv.addEventListener('did-navigate', handleNavigate);
      wv.addEventListener('did-navigate-in-page', handleNavigate);
      return () => {
        wv.removeEventListener('did-navigate', handleNavigate);
        wv.removeEventListener('did-navigate-in-page', handleNavigate);
        onReady(null);
      };
    }, [onReady, onUrlChange]);

    return React.createElement('webview', {
      ref: elRef,
      src: mountSrcRef.current,
      // Informative only: the main process decides the partition from the src host.
      partition,
      allowpopups: 'true',
      className:
        viewportMode === 'mobile'
          ? 'w-96 h-full border-x border-border bg-white shadow-md flex-none'
          : 'w-full h-full border-0 bg-white flex-1',
    });
  }
);

export const WebPreviewNode: React.FC<any> = ({ id, data, selected }) => {
  const nodeData = data as WebPreviewNodeData;
  const initialUrl = nodeData.url || 'http://localhost:3000';
  const [urlInput, setUrlInput] = useState(initialUrl);
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [reloadKey, setReloadKey] = useState(0);
  const [forceIframe, setForceIframe] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [snapshotElements, setSnapshotElements] = useState<BrowserSnapshotElement[]>([]);
  const [snapshotSummary, setSnapshotSummary] = useState<string>('');
  const [snapshotError, setSnapshotError] = useState<string | null>(null);

  const webviewRef = useRef<any>(null);
  const lastNavigatedRef = useRef<string>(initialUrl);

  const isElectron = Boolean(typeof window !== 'undefined' && window.electronAPI?.isElectron);
  const isCompactZoom = useCanvasStore((s) => s.isCompactZoom);
  const webChatPresets = useCanvasStore((s) => s.webChatPresets);
  const addWebChatPreset = useCanvasStore((s) => s.addWebChatPreset);
  const addNoteNode = useCanvasStore((s) => s.addNoteNode);
  const removeNode = useCanvasStore((s) => s.removeNode);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const { fitView } = useReactFlow();
  const showToast = useToast();

  const viewportMode = nodeData.viewportMode || 'responsive';

  const canLoadInPlace = (from: string, to: string) =>
    isElectron &&
    !isCanvasOrigin(from) &&
    !isCanvasOrigin(to) &&
    webviewClassOf(from) === webviewClassOf(to);

  const handleWebViewReady = React.useCallback((el: any) => {
    webviewRef.current = el;
  }, []);

  const handleWebViewUrlChange = React.useCallback((nextUrl: string) => {
    setUrlInput(nextUrl);
  }, []);

  // Bridge backend Agent Browser requests to attached Electron <webview> on loopback origins
  useEffect(() => {
    const unsub = ptySocket.onBrowserBridgeRequest(async (req) => {
      if (req.nodeId && req.nodeId !== id) return;
      const targetUrl = String(req.url || currentUrl);
      if (!isLoopbackPreviewUrl(targetUrl)) {
        if (req.nodeId === id) {
          ptySocket.sendBrowserBridgeResponse(
            req.requestId,
            undefined,
            'Non-loopback preview blocked by Agent Browser policy'
          );
        }
        return;
      }
      if (!isElectron || !webviewRef.current?.executeJavaScript) {
        return;
      }
      // The URL in the request is only what the agent claims. Check the page the
      // webview really shows, so a signed-in external site is never read.
      const liveUrlIsLoopback = () => {
        const live = String(webviewRef.current?.getURL?.() || '');
        return live !== '' && isLoopbackPreviewUrl(live);
      };
      if (!liveUrlIsLoopback()) {
        if (req.nodeId === id) {
          ptySocket.sendBrowserBridgeResponse(
            req.requestId,
            undefined,
            'Non-loopback preview blocked by Agent Browser policy'
          );
        }
        return;
      }
      try {
        const action = String(req.action || 'snapshot').toLowerCase();
        if (action === 'click' && req.ref) {
          const refLiteral = JSON.stringify(String(req.ref));
          await webviewRef.current.executeJavaScript(
            `(() => { const el = document.querySelector('[data-canvas-agent-ref=' + ${refLiteral} + ']'); if (!el) throw new Error('Ref not found'); el.click(); return true; })()`
          );
        } else if (action === 'fill' && req.ref) {
          const refLiteral = JSON.stringify(String(req.ref));
          const valLiteral = JSON.stringify(String(req.value || ''));
          await webviewRef.current.executeJavaScript(
            `(() => { const el = document.querySelector('[data-canvas-agent-ref=' + ${refLiteral} + ']'); if (!el) throw new Error('Ref not found'); el.value = ${valLiteral}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`
          );
        }
        // A click may have navigated away from the loopback page.
        if (!liveUrlIsLoopback()) {
          throw new Error('Non-loopback preview blocked by Agent Browser policy');
        }
        const extracted = await webviewRef.current.executeJavaScript(ELECTRON_A11Y_EXTRACTOR_SCRIPT);
        const elements: BrowserSnapshotElement[] = Array.isArray(extracted?.elements)
          ? extracted.elements
          : [];
        const rawText = elements.map((el) => `${el.ref} [${el.role}] ${el.name}`).join('\n');
        setSnapshotElements(elements);
        setSnapshotSummary(`WebView bridge · ${elements.length} refs`);
        setSnapshotError(null);
        const result: BrowserActionResult = {
          ok: true,
          source: 'electron-webview-bridge',
          url: String(extracted?.url || targetUrl),
          title: String(extracted?.title || ''),
          elements,
          rawText,
          message: `Captured ${elements.length} interactive refs`,
        };
        ptySocket.sendBrowserBridgeResponse(req.requestId, result);
      } catch (err: any) {
        ptySocket.sendBrowserBridgeResponse(
          req.requestId,
          undefined,
          err?.message || 'Electron webview script execution failed'
        );
      }
    });
    return () => {
      unsub();
    };
  }, [currentUrl, id, isElectron]);

  const handleRunAgentSnapshot = async () => {
    setSnapshotLoading(true);
    setSnapshotError(null);
    try {
      if (!isLoopbackPreviewUrl(currentUrl)) {
        setSnapshotError('Por segurança, snapshots a11y só executam em URLs localhost / 127.0.0.1.');
        return;
      }
      if (isElectron && webviewRef.current?.executeJavaScript) {
        const extracted = await webviewRef.current.executeJavaScript(ELECTRON_A11Y_EXTRACTOR_SCRIPT);
        const elements: BrowserSnapshotElement[] = Array.isArray(extracted?.elements)
          ? extracted.elements
          : [];
        setSnapshotElements(elements);
        setSnapshotSummary(`WebView · ${elements.length} elementos interativos`);
        return;
      }
      const res = await ptySocket.runAgentBrowserAction({
        action: 'snapshot',
        nodeId: id,
        url: currentUrl,
      });
      setSnapshotElements(res.elements || []);
      setSnapshotSummary(res.message || `${res.source} · ${(res.elements || []).length} refs`);
    } catch (err: any) {
      setSnapshotError(err?.message || 'Falha ao capturar snapshot do navegador.');
    } finally {
      setSnapshotLoading(false);
    }
  };

  const handleCopyRefs = async () => {
    if (snapshotElements.length === 0) return;
    const text = snapshotElements
      .map((el) => `${el.ref} [${el.role}] ${el.name}${el.href ? ` (${el.href})` : ''}`)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      showToast({ body: 'Refs @eN copiados para colar no agente.', uniqueID: `br-copy-${id}` });
    } catch {
      showToast({ body: 'Erro ao copiar refs.', type: 'error', uniqueID: `br-copy-err-${id}` });
    }
  };

  const handleCreateNoteFromSnapshot = () => {
    if (snapshotElements.length === 0) return;
    const text = snapshotElements
      .slice(0, 20)
      .map((el) => `${el.ref} [${el.role}] ${el.name}`)
      .join('\n');
    addNoteNode({
      title: `Browser Refs · ${getHostname(currentUrl)}`,
      content: `URL: ${currentUrl}\n${text}`,
      tone: 'blue',
    });
  };

  // Keep synced when external controls (e.g. BottomDock quick switcher) update nodeData.url
  useEffect(() => {
    if (nodeData.url && nodeData.url !== lastNavigatedRef.current) {
      const prevUrl = lastNavigatedRef.current;
      lastNavigatedRef.current = nodeData.url;
      setCurrentUrl(nodeData.url);
      setUrlInput(nodeData.url);
      setForceIframe(false);
      // A class change or a blocked URL remounts the webview instead.
      if (canLoadInPlace(prevUrl, nodeData.url) && webviewRef.current?.loadURL) {
        try {
          webviewRef.current.loadURL(nodeData.url);
        } catch {
          // webview may still be attaching
        }
      }
    }
  }, [nodeData.url, isElectron]);  // eslint-disable-line react-hooks/exhaustive-deps

  const navigateTo = (rawTarget: string, labelOverride?: string) => {
    const target = normalizeUrl(rawTarget);
    if (!target) return;
    const prevUrl = lastNavigatedRef.current;
    lastNavigatedRef.current = target;
    setCurrentUrl(target);
    setUrlInput(target);
    setForceIframe(false);
    if (canLoadInPlace(prevUrl, target) && webviewRef.current?.loadURL) {
      try {
        webviewRef.current.loadURL(target);
      } catch {
        // fallback if not yet attached
      }
    }
    updateNodeData(id, {
      url: target,
      ...(labelOverride ? { title: `${labelOverride} · Web` } : {}),
    });
  };

  const handleBack = () => {
    if (isElectron && webviewRef.current?.canGoBack?.()) {
      webviewRef.current.goBack();
    }
  };

  const handleForward = () => {
    if (isElectron && webviewRef.current?.canGoForward?.()) {
      webviewRef.current.goForward();
    }
  };

  const handleReload = () => {
    if (isElectron && webviewRef.current?.reload) {
      webviewRef.current.reload();
    } else {
      setReloadKey((k) => k + 1);
    }
  };

  const handlePinCurrent = () => {
    const host = getHostname(currentUrl);
    if (!host) return;
    const shortLabel = host.replace(/^www\./, '').split('.')[0] || host;
    const titleLabel = shortLabel.charAt(0).toUpperCase() + shortLabel.slice(1);
    addWebChatPreset(titleLabel, currentUrl);
  };

  const handleSelectPreset = (preset: WebChatPreset) => {
    navigateTo(preset.url, preset.label);
  };

  const currentHost = getHostname(currentUrl);
  const isIframeLikelyBlocked =
    !isElectron &&
    !forceIframe &&
    IFRAME_BLOCKED_HOSTS.some((h) => currentHost === h || currentHost.endsWith(`.${h}`));

  const canvasBlocked = isCanvasOrigin(currentUrl);
  const viewClass = webviewClassOf(currentUrl);

  const activePresetId = webChatPresets.find(
    (p) => getHostname(p.url) === currentHost && currentHost !== ''
  )?.id;

  const outerClasses = [
    'canvas-node-shell w-full h-full overflow-hidden',
    selected ? 'canvas-node-selected' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <VStack gap={0} width="100%" height="100%" className={outerClasses}>
      <NodeResizer isVisible={selected} minWidth={500} minHeight={340} />

      {/* Main Browser Toolbar (Drag Handle) */}
      <HStack
        gap={1.5}
        paddingInline={3}
        paddingBlock={1.5}
        hAlign="between"
        vAlign="center"
        className="node-drag-handle cursor-grab active:cursor-grabbing border-b border-border bg-surface select-none"
      >
        <HStack gap={1} vAlign="center" className="nodrag shrink-0">
          <Globe className="w-4 h-4 text-accent shrink-0" />
          {isElectron && (
            <>
              <IconButton
                size="sm"
                variant="ghost"
                label="Back"
                tooltip="Voltar"
                icon={<ArrowLeft className="w-3.5 h-3.5" />}
                onClick={handleBack}
              />
              <IconButton
                size="sm"
                variant="ghost"
                label="Forward"
                tooltip="Avançar"
                icon={<ArrowRight className="w-3.5 h-3.5" />}
                onClick={handleForward}
              />
            </>
          )}
          <IconButton
            size="sm"
            variant="ghost"
            label="Reload preview"
            tooltip="Recarregar página"
            icon={<RotateCw className="w-3.5 h-3.5" />}
            onClick={handleReload}
          />
        </HStack>

        <HStack className="nodrag flex-1 min-w-0 max-w-md" vAlign="center">
          <TextInput
            label="Preview URL"
            isLabelHidden
            size="sm"
            type="url"
            width="100%"
            value={urlInput}
            onChange={(val) => setUrlInput(val)}
            onEnter={() => navigateTo(urlInput)}
            placeholder="https://claude.ai ou http://localhost:3000"
          />
        </HStack>

        <HStack gap={1} vAlign="center" className="nodrag shrink-0">
          <SegmentedControl
            size="sm"
            label="Viewport size"
            value={viewportMode}
            onChange={(val) =>
              updateNodeData(id, { viewportMode: val as WebPreviewNodeData['viewportMode'] })
            }
          >
            <SegmentedControlItem value="responsive" label="Auto" />
            <SegmentedControlItem value="mobile" label="Mobile" />
          </SegmentedControl>

          <IconButton
            size="sm"
            variant={inspectorOpen ? 'primary' : 'ghost'}
            label="Agent Browser Snapshot (@eN refs)"
            tooltip="Inspecionar elementos @eN (localhost)"
            icon={<ScanEye className="w-3.5 h-3.5" />}
            onClick={() => setInspectorOpen((prev) => !prev)}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Pin current site to quick switcher"
            tooltip="Fixar URL atual na barra de chats"
            icon={<BookmarkPlus className="w-3.5 h-3.5" />}
            onClick={handlePinCurrent}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Open in browser"
            tooltip="Abrir no navegador do sistema"
            icon={<ExternalLink className="w-3.5 h-3.5" />}
            onClick={() => window.open(currentUrl, '_blank', 'noopener,noreferrer')}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Focus browser card"
            tooltip="Centralizar card"
            icon={<Maximize2 className="w-3.5 h-3.5" />}
            onClick={() => fitView({ nodes: [{ id }], duration: 380, padding: 0.16 })}
          />
          <IconButton
            size="sm"
            variant="ghost"
            label="Close preview"
            tooltip="Fechar navegador"
            icon={<X className="w-3.5 h-3.5" />}
            onClick={() => removeNode(id)}
          />
        </HStack>
      </HStack>

      {/* Quick Web Chat Switcher Bar */}
      <HStack
        gap={1}
        paddingInline={2}
        paddingBlock={1}
        vAlign="center"
        hAlign="between"
        className="nodrag border-b border-border bg-surface select-none overflow-x-auto"
      >
        <HStack gap={1} vAlign="center" wrap="nowrap">
          <MessageSquare className="w-3.5 h-3.5 text-secondary shrink-0" />
          {webChatPresets.map((preset) => (
            <Button
              key={preset.id}
              size="sm"
              variant={activePresetId === preset.id ? 'primary' : 'ghost'}
              label={preset.label}
              onClick={() => handleSelectPreset(preset)}
            />
          ))}
        </HStack>

        <Token
          size="sm"
          color={isElectron ? 'green' : 'gray'}
          label={isElectron ? 'WebView' : 'Browser'}
        />
      </HStack>

      {inspectorOpen && (
        <VStack
          gap={2}
          padding={2}
          className="nodrag border-b border-border bg-surface"
        >
          <HStack hAlign="between" vAlign="center" gap={2}>
            <HStack gap={1.5} vAlign="center">
              <ScanEye className="w-3.5 h-3.5 text-accent" />
              <Text size="xsm" weight="semibold">
                Agent Browser Inspector
              </Text>
              {snapshotElements.length > 0 && (
                <Badge variant="neutral" label={`${snapshotElements.length}`} />
              )}
              <Token
                size="sm"
                color={isLoopbackPreviewUrl(currentUrl) ? 'green' : 'orange'}
                label={isLoopbackPreviewUrl(currentUrl) ? 'Loopback Safe' : 'Non-Loopback Blocked'}
              />
            </HStack>

            <HStack gap={1} vAlign="center">
              <Button
                size="sm"
                variant="primary"
                label="Snapshot a11y"
                isLoading={snapshotLoading}
                onClick={handleRunAgentSnapshot}
              />
              {snapshotElements.length > 0 && (
                <>
                  <IconButton
                    size="sm"
                    variant="secondary"
                    label="Copiar p/ Agente"
                    tooltip="Copiar lista @eN"
                    icon={<Copy className="w-3.5 h-3.5" />}
                    onClick={handleCopyRefs}
                  />
                  <IconButton
                    size="sm"
                    variant="secondary"
                    label="Criar Nota"
                    tooltip="Criar card de nota com refs"
                    icon={<StickyNote className="w-3.5 h-3.5" />}
                    onClick={handleCreateNoteFromSnapshot}
                  />
                </>
              )}
            </HStack>
          </HStack>

          {snapshotError && (
            <Banner
              status="warning"
              container="section"
              title="Snapshot bloqueado ou indisponível"
              description={snapshotError}
            />
          )}

          {snapshotElements.length > 0 && (
            <HStack gap={1} wrap="wrap" className="max-h-24 overflow-y-auto">
              {snapshotElements.slice(0, 18).map((el) => (
                <Token
                  key={el.ref}
                  size="sm"
                  color="blue"
                  label={`${el.ref} ${el.role}: ${el.name}`}
                />
              ))}
            </HStack>
          )}

          {snapshotSummary && (
            <Text size="xsm" color="secondary">
              {snapshotSummary}
            </Text>
          )}
        </VStack>
      )}

      {/* Compact LOD Overlay when zoomed far out (mirrors TerminalNode behavior) */}
      {isCompactZoom ? (
        <VStack
          gap={2}
          padding={4}
          hAlign="center"
          vAlign="center"
          width="100%"
          height="100%"
          className="bg-surface select-none"
        >
          <Globe className="w-7 h-7 text-accent" />
          <Text weight="semibold" maxLines={1}>
            {nodeData.title || currentHost || 'Browser'}
          </Text>
          <Text type="code" size="xsm" color="secondary" maxLines={1}>
            {currentUrl}
          </Text>
        </VStack>
      ) : canvasBlocked ? (
        <VStack
          gap={3}
          padding={6}
          hAlign="center"
          vAlign="center"
          width="100%"
          height="100%"
          className="flex-1 min-h-0 bg-surface nodrag"
        >
          <EmptyState
            isCompact
            title="Este endereço é o próprio Canvas"
            description="Por segurança, o Canvas não abre a si mesmo (motor, gateway ou esta página) dentro de um card. Digite a URL do app que você está desenvolvendo."
          />
        </VStack>
      ) : isIframeLikelyBlocked ? (
        <VStack
          gap={3}
          padding={6}
          hAlign="center"
          vAlign="center"
          width="100%"
          height="100%"
          className="flex-1 min-h-0 bg-surface nodrag"
        >
          <EmptyState
            isCompact
            title={`${currentHost} bloqueia embed em iframe`}
            description="No modo navegador, sites como Claude, ChatGPT e Gemini enviam X-Frame-Options. Rode o app desktop via `npm run dev:electron` para abrir com login salvo via WebView nativo, ou abra direto em uma aba."
          />
          <HStack gap={2} vAlign="center">
            <Button
              size="sm"
              variant="primary"
              label="Abrir em Nova Aba"
              icon={<ExternalLink className="w-3.5 h-3.5" />}
              onClick={() => window.open(currentUrl, '_blank', 'noopener,noreferrer')}
            />
            <Button
              size="sm"
              variant="secondary"
              label="Tentar iframe mesmo assim"
              onClick={() => setForceIframe(true)}
            />
          </HStack>
        </VStack>
      ) : (
        <HStack
          hAlign="center"
          vAlign="stretch"
          width="100%"
          height="100%"
          className="flex-1 min-h-0 bg-surface nodrag nowheel overflow-hidden"
        >
          {isElectron ? (
            <ElectronWebViewHost
              key={`${reloadKey}-${viewClass}`}
              initialUrl={currentUrl}
              partition={viewClass === 'preview' ? 'persist:canvas-preview' : 'persist:canvas-web'}
              viewportMode={viewportMode}
              onReady={handleWebViewReady}
              onUrlChange={handleWebViewUrlChange}
            />
          ) : (
            <iframe
              key={reloadKey}
              src={currentUrl}
              title={nodeData.title || 'Live Web Preview'}
              className={
                viewportMode === 'mobile'
                  ? 'w-96 h-full border-x border-border bg-white shadow-md'
                  : 'w-full h-full border-0 bg-white'
              }
              // Same-origin-as-app previews drop allow-same-origin (see previewSandbox.ts).
              sandbox={previewSandboxFor(currentUrl, window.location.origin)}
            />
          )}
        </HStack>
      )}
    </VStack>
  );
};
