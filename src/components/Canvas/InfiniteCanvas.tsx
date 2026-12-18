import React, { Suspense, lazy, useCallback } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  BackgroundVariant,
  useOnViewportChange,
  type Viewport,
} from '@xyflow/react';
import { VStack } from '@astryxdesign/core/VStack';
import { TerminalNode } from '../Nodes/TerminalNode';
import { WebPreviewNode } from '../Nodes/WebPreviewNode';
import { NoteNode } from '../Nodes/NoteNode';
import { WindowMirrorNode } from '../Nodes/WindowMirrorNode';
import { withErrorBoundary } from '../System/ErrorBoundary';
import { LazyFallback } from '../System/LazyFallback';
import { useCanvasStore } from '../../store/canvasStore';
import type { TerminalNodeData } from '../../types';

const LazyCodeEditorNode = lazy(() =>
  import('../Nodes/CodeEditorNode').then((m) => ({ default: m.CodeEditorNode }))
);
const LazyDiagramNode = lazy(() =>
  import('../Nodes/DiagramNode').then((m) => ({ default: m.DiagramNode }))
);

function suspended<P extends object>(Component: React.ComponentType<P>): React.FC<P> {
  const S: React.FC<P> = (props) => (
    <Suspense fallback={<LazyFallback />}>
      <Component {...props} />
    </Suspense>
  );
  return S;
}

// Created once, outside render, so React Flow never remounts nodes.
const nodeTypes = {
  terminalNode: withErrorBoundary(TerminalNode, 'Terminal'),
  webPreviewNode: withErrorBoundary(WebPreviewNode, 'Web Preview'),
  noteNode: withErrorBoundary(NoteNode, 'Note'),
  codeNode: withErrorBoundary(suspended(LazyCodeEditorNode), 'Code Editor'),
  diagramNode: withErrorBoundary(suspended(LazyDiagramNode), 'Diagram'),
  windowMirrorNode: withErrorBoundary(WindowMirrorNode, 'Window Mirror'),
};

export const InfiniteCanvas: React.FC = () => {
  const nodes = useCanvasStore((s) => s.nodes);
  const edges = useCanvasStore((s) => s.edges);
  const onNodesChange = useCanvasStore((s) => s.onNodesChange);
  const onEdgesChange = useCanvasStore((s) => s.onEdgesChange);
  const setSelectedNodeId = useCanvasStore((s) => s.setSelectedNodeId);
  const updateViewportZoom = useCanvasStore((s) => s.updateViewportZoom);

  const onViewportChange = useCallback(
    (viewport: Viewport) => {
      updateViewportZoom(viewport.zoom);
    },
    [updateViewportZoom]
  );

  useOnViewportChange({
    onChange: onViewportChange,
  });

  const nodeColor = useCallback((node: any) => {
    if (node.type === 'webPreviewNode') return '#06b6d4';
    if (node.type === 'windowMirrorNode') return '#3b82f6';
    if (node.type === 'noteNode') return '#8b5cf6';
    if (node.type === 'codeNode') return '#14b8a6';
    if (node.type === 'diagramNode') return '#ec4899';
    const data = node.data as TerminalNodeData;
    if (data.state === 'NEEDS_YOU') return '#f59e0b';
    if (data.state === 'WORKING') return '#10b981';
    if (data.state === 'EXITED') return '#ef4444';
    return '#64748b';
  }, []);

  return (
    <VStack gap={0} width="100%" height="100%" className="relative flex-1 min-h-0">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={nodeTypes as any}
        onNodeClick={(_, node) => setSelectedNodeId(node.id)}
        onPaneClick={() => setSelectedNodeId(null)}
        minZoom={0.18}
        maxZoom={2.2}
        defaultViewport={{ x: 40, y: 30, zoom: 0.9 }}
        snapToGrid
        snapGrid={[20, 20]}
        panOnDrag
        zoomOnScroll
        zoomOnDoubleClick={false}
        deleteKeyCode={null}
        fitViewOptions={{ padding: 0.18 }}
        proOptions={{ hideAttribution: true }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={24}
          size={1.4}
          color="var(--color-border)"
        />

        <Controls
          showInteractive={false}
          position="bottom-left"
          className="!bg-surface !border !border-border !rounded-xl !overflow-hidden [&>button]:!bg-surface [&>button]:!border-b [&>button]:!border-border [&>button]:!fill-current"
        />

        <MiniMap
          position="top-right"
          nodeColor={nodeColor}
          nodeStrokeWidth={2}
          maskColor="rgba(10, 12, 18, 0.72)"
          className="!bg-surface !border !border-border !rounded-xl !overflow-hidden"
          zoomable
          pannable
        />
      </ReactFlow>
    </VStack>
  );
};
