import React, { useEffect, useRef, useState } from 'react';
import { NodeResizer } from '@xyflow/react';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { IconButton } from '@astryxdesign/core/IconButton';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { DropdownMenu, DropdownMenuItem } from '@astryxdesign/core/DropdownMenu';
import { Banner } from '@astryxdesign/core/Banner';
import { useToast } from '@astryxdesign/core/Toast';
import { Copy, Sparkles, Workflow, X } from 'lucide-react';
import { useCanvasStore } from '../../store/canvasStore';
import type { DiagramNodeData } from '../../types';

const DIAGRAM_TEMPLATES: { id: string; label: string; code: string }[] = [
  {
    id: 'arch',
    label: 'Architecture Flow',
    code: `flowchart LR
  O[Operator] --> C[Canvas Infinity]
  C -->|MCP Tools| M[Visual Workspace]
  C -->|ACP JSON-RPC| A[CLI Agents]
  A -->|Snapshot @eN| B[Loopback Browser]`,
  },
  {
    id: 'seq',
    label: 'Sequence Diagram',
    code: `sequenceDiagram
  participant Op as Operator
  participant ACP as ACP Agent
  participant MCP as Canvas MCP
  Op->>ACP: Prompt task
  ACP->>MCP: canvas_propose_plan (v1)
  ACP->>Op: session/request_permission
  Op-->>ACP: allow_once (exact permissionId)`,
  },
  {
    id: 'state',
    label: 'State Machine',
    code: `stateDiagram-v2
  [*] --> RESTING
  RESTING --> WORKING: Prompt / Command
  WORKING --> NEEDS_YOU: Hook or Permission Request
  NEEDS_YOU --> WORKING: Targeted Approve
  WORKING --> RESTING: Turn Complete`,
  },
  {
    id: 'er',
    label: 'ER Schema',
    code: `erDiagram
  BOARD ||--o{ CARD : contains
  BOARD ||--o{ PLAN_ARTIFACT : tracks
  PLAN_ARTIFACT ||--o{ SECTION : defines
  ACP_SESSION ||--o{ PERMISSION_REQUEST : awaits`,
  },
];

let mermaidInitTheme: string | null = null;

export const DiagramNode: React.FC<any> = ({ id, data, selected }) => {
  const nodeData = data as DiagramNodeData;
  const removeNode = useCanvasStore((s) => s.removeNode);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const colorMode = useCanvasStore((s) => s.colorMode);
  const showToast = useToast();

  const viewMode = nodeData.viewMode || 'split';
  const code = nodeData.code || DIAGRAM_TEMPLATES[0].code;
  const svgHostRef = useRef<HTMLDivElement | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);

  useEffect(() => {
    if (viewMode === 'code') return;
    let cancelled = false;

    const timer = setTimeout(async () => {
      const host = svgHostRef.current;
      if (!host) return;
      try {
        const mod = await import('mermaid');
        const mermaid = mod.default;
        const themeKey = colorMode === 'dark' ? 'dark' : 'default';
        if (mermaidInitTheme !== themeKey) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: themeKey,
          });
          mermaidInitTheme = themeKey;
        }
        const safeId = `mmd_${id.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}`;
        const { svg } = await mermaid.render(safeId, code);
        if (!cancelled && svgHostRef.current) {
          svgHostRef.current.innerHTML = svg;
          setRenderError(null);
        }
      } catch (err: any) {
        if (!cancelled) {
          setRenderError(err?.message || 'Sintaxe Mermaid inválida.');
        }
      }
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [code, colorMode, id, viewMode]);

  const handleCopyMermaid = async () => {
    try {
      await navigator.clipboard.writeText(code);
      showToast({ body: 'Diagrama Mermaid copiado.', uniqueID: `mmd-copy-${id}` });
    } catch {
      showToast({ body: 'Erro ao copiar diagrama.', type: 'error', uniqueID: `mmd-err-${id}` });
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
      <NodeResizer isVisible={selected} minWidth={420} minHeight={300} />
      <VStack gap={0} width="100%" height="100%">
        <HStack
          gap={1.5}
          paddingInline={3}
          paddingBlock={1.5}
          hAlign="between"
          vAlign="center"
          className="node-drag-handle cursor-grab active:cursor-grabbing border-b border-border select-none"
        >
          <HStack gap={1.5} vAlign="center">
            <Workflow className="w-4 h-4 text-accent shrink-0" />
            <Text weight="semibold" size="sm" maxLines={1}>
              {nodeData.title || 'Mermaid Diagram'}
            </Text>
          </HStack>

          <HStack gap={1} vAlign="center" className="nodrag shrink-0">
            <SegmentedControl
              size="sm"
              label="Diagram view mode"
              value={viewMode}
              onChange={(val) =>
                updateNodeData(id, { viewMode: val as DiagramNodeData['viewMode'] })
              }
            >
              <SegmentedControlItem value="preview" label="Preview" />
              <SegmentedControlItem value="split" label="Split" />
              <SegmentedControlItem value="code" label="Code" />
            </SegmentedControl>

            <DropdownMenu
              alignment="end"
              button={{
                label: 'Templates',
                variant: 'ghost',
                size: 'sm',
                isIconOnly: true,
                icon: <Sparkles className="w-3.5 h-3.5" />,
              }}
            >
              {DIAGRAM_TEMPLATES.map((tpl) => (
                <DropdownMenuItem
                  key={tpl.id}
                  label={tpl.label}
                  onClick={() => updateNodeData(id, { title: tpl.label, code: tpl.code })}
                />
              ))}
            </DropdownMenu>

            <IconButton
              size="sm"
              variant="ghost"
              label="Copiar Mermaid"
              tooltip="Copiar sintaxe Mermaid"
              icon={<Copy className="w-3.5 h-3.5" />}
              onClick={handleCopyMermaid}
            />

            <IconButton
              size="sm"
              variant="ghost"
              label="Remover diagrama"
              icon={<X className="w-3.5 h-3.5" />}
              onClick={() => removeNode(id)}
            />
          </HStack>
        </HStack>

        {renderError && viewMode !== 'code' && (
          <Banner
            status="warning"
            container="section"
            title="Mermaid syntax warning"
            description={renderError}
          />
        )}

        <HStack gap={2} padding={2} width="100%" height="100%" className="flex-1 min-h-0 overflow-hidden nodrag nowheel">
          {viewMode !== 'preview' && (
            <VStack
              gap={0}
              height="100%"
              className={viewMode === 'split' ? 'w-1/2 min-w-0' : 'w-full min-w-0'}
            >
              <TextArea
                label="Mermaid source"
                isLabelHidden
                size="sm"
                width="100%"
                rows={12}
                value={code}
                onChange={(val) => updateNodeData(id, { code: val })}
              />
            </VStack>
          )}

          {viewMode !== 'code' && (
            <VStack
              ref={svgHostRef}
              gap={0}
              padding={2}
              height="100%"
              hAlign="center"
              vAlign="center"
              isScrollable
              className={
                viewMode === 'split'
                  ? 'w-1/2 min-w-0 rounded-lg border border-border bg-surface'
                  : 'w-full min-w-0 rounded-lg border border-border bg-surface'
              }
            />
          )}
        </HStack>
      </VStack>
    </Card>
  );
};
