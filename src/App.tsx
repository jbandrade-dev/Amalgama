import { Suspense, lazy, useEffect, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { Theme } from '@astryxdesign/core/theme';
import { VStack } from '@astryxdesign/core/VStack';
import { themes, themeModes } from './astryx-themes';
import { InfiniteCanvas } from './components/Canvas/InfiniteCanvas';
import { TopBar } from './components/TopBar/TopBar';
import { BottomDock } from './components/Dock/BottomDock';
import { NewAgentModal } from './components/Modals/NewAgentModal';
import { FolderBrowserModal } from './components/Modals/FolderBrowserModal';
import { WorkspaceCommandPalette } from './components/Modals/WorkspaceCommandPalette';
import { ErrorBoundary } from './components/System/ErrorBoundary';
import { LazyFallback } from './components/System/LazyFallback';
import { useCanvasStore } from './store/canvasStore';
import { ptySocket } from './services/ptySocket';

import type { TerminalNodeData } from './types';

const MissionInspectorDrawer = lazy(() =>
  import('./components/Inspector/MissionInspectorDrawer').then((m) => ({
    default: m.MissionInspectorDrawer,
  }))
);
const LLMControlCenter = lazy(() =>
  import('./components/LLM/LLMControlCenter').then((m) => ({ default: m.LLMControlCenter }))
);

// Stays mounted after the first open so close animations and state survive.
function useEverOpened(isOpen: boolean): boolean {
  const [ever, setEver] = useState(isOpen);
  if (isOpen && !ever) setEver(true);
  return ever;
}

export function App() {
  const inspectorOpened = useEverOpened(useCanvasStore((s) => s.isInspectorOpen));
  const llmOpened = useEverOpened(useCanvasStore((s) => s.isLLMControlOpen));
  const themeSlug = useCanvasStore((s) => s.themeSlug);
  const colorMode = useCanvasStore((s) => s.colorMode);
  const hydrateFromBootstrap = useCanvasStore((s) => s.hydrateFromBootstrap);
  const applyExternalCanvasSync = useCanvasStore((s) => s.applyExternalCanvasSync);
  const setConnectionState = useCanvasStore((s) => s.setConnectionState);
  const setEngineHealth = useCanvasStore((s) => s.setEngineHealth);
  const updateTerminalState = useCanvasStore((s) => s.updateTerminalState);
  const updateTerminalLines = useCanvasStore((s) => s.updateTerminalLines);
  const setTerminalError = useCanvasStore((s) => s.setTerminalError);
  const updateTerminalUrls = useCanvasStore((s) => s.updateTerminalUrls);
  const setCommandPaletteOpen = useCanvasStore((s) => s.setCommandPaletteOpen);
  const focusNodeAcrossBoards = useCanvasStore((s) => s.focusNodeAcrossBoards);

  useEffect(() => {
    const unsubConnState = ptySocket.onConnectionStateChange((connState) => {
      setConnectionState(connState);
    });

    const unsubGlobal = ptySocket.onGlobalStatus((id, state, reason, lastLines, pid, meta) => {
      updateTerminalState(id, state, reason, lastLines, pid, meta);
    });

    const unsubGlobalLines = ptySocket.onGlobalLines((id, lastLines) => {
      updateTerminalLines(id, lastLines);
    });

    const unsubGlobalError = ptySocket.onGlobalError((id, message) => {
      setTerminalError(id, message);
    });

    const unsubGlobalUrls = ptySocket.onGlobalUrls((id, urls) => {
      updateTerminalUrls(id, urls);
    });

    const unsubCanvasSync = ptySocket.onCanvasSync((syncedState) => {
      applyExternalCanvasSync(syncedState);
    });

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const delays = [1500, 3000, 5000];
    let attempt = 0;

    const runBootstrap = async () => {
      if (cancelled || useCanvasStore.getState().bootstrapped) return;
      try {
        const initialCwd = window.electronAPI?.getInitialCwd
          ? await window.electronAPI.getInitialCwd()
          : undefined;
        const boot = await ptySocket.bootstrap(initialCwd);
        if (!cancelled) {
          hydrateFromBootstrap(
            boot.savedState,
            boot.system.defaultCwd,
            boot.system,
            boot.git
          );
          useCanvasStore.getState().refreshLLMConfig().catch(() => {});
        }
      } catch (err) {
        if (!cancelled && !useCanvasStore.getState().bootstrapped) {
          const waitMs = delays[Math.min(attempt, delays.length - 1)];
          attempt++;
          console.warn(`[Bootstrap] Waiting for Go ConPTY engine (retry in ${waitMs}ms)...`, err);
          retryTimer = setTimeout(runBootstrap, waitMs);
        }
      }
    };
    runBootstrap();

    const pollHealth = async () => {
      try {
        const h = await ptySocket.fetchHealth();
        if (!cancelled) setEngineHealth(h);
      } catch {
        // ignore offline tick
      }
    };
    pollHealth();
    const healthInterval = setInterval(pollHealth, 6000);

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(!useCanvasStore.getState().isCommandPaletteOpen);
        return;
      }
      if (e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        const st = useCanvasStore.getState();
        for (const board of st.boards) {
          const needy = (board.nodes || []).find(
            (n) =>
              n.type === 'terminalNode' &&
              (n.data as unknown as TerminalNodeData).state === 'NEEDS_YOU'
          );
          if (needy) {
            focusNodeAcrossBoards(board.id, needy.id);
            break;
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      unsubConnState();
      unsubGlobal();
      unsubGlobalLines();
      unsubGlobalError();
      unsubGlobalUrls();
      unsubCanvasSync();
      clearInterval(healthInterval);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [
    applyExternalCanvasSync,
    focusNodeAcrossBoards,
    hydrateFromBootstrap,
    setCommandPaletteOpen,
    setConnectionState,
    setEngineHealth,
    setTerminalError,
    updateTerminalLines,
    updateTerminalState,
    updateTerminalUrls,
  ]);

  const effectiveMode = themeModes[themeSlug] ?? colorMode;

  return (
    <Theme theme={themes[themeSlug]} mode={effectiveMode}>
      <ReactFlowProvider>
        <VStack
          gap={0}
          width="100vw"
          height="100vh"
          className="relative overflow-hidden bg-background text-primary"
        >
          <TopBar />
          <InfiniteCanvas />
          <BottomDock />

          <NewAgentModal />
          <FolderBrowserModal />
          {inspectorOpened && (
            <ErrorBoundary name="Inspector">
              <Suspense fallback={<LazyFallback />}>
                <MissionInspectorDrawer />
              </Suspense>
            </ErrorBoundary>
          )}
          <WorkspaceCommandPalette />
          {llmOpened && (
            <ErrorBoundary name="LLM Control Center">
              <Suspense fallback={<LazyFallback />}>
                <LLMControlCenter />
              </Suspense>
            </ErrorBoundary>
          )}
        </VStack>
      </ReactFlowProvider>
    </Theme>
  );
}

export default App;
