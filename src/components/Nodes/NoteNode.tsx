import React from 'react';
import { NodeResizer } from '@xyflow/react';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { VStack } from '@astryxdesign/core/VStack';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { IconButton } from '@astryxdesign/core/IconButton';
import { DropdownMenu, DropdownMenuItem } from '@astryxdesign/core/DropdownMenu';
import { StickyNote, Palette, X } from 'lucide-react';
import type { NoteNodeData } from '../../types';
import { useCanvasStore } from '../../store/canvasStore';

export const NoteNode: React.FC<any> = ({ id, data, selected }) => {
  const nodeData = data as NoteNodeData;
  const removeNode = useCanvasStore((s) => s.removeNode);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);

  const cardVariant = nodeData.tone || 'default';

  return (
    <Card
      variant={cardVariant}
      elevation={selected ? 'high' : 'med'}
      padding={0}
      width="100%"
      height="100%"
    >
      <NodeResizer isVisible={selected} minWidth={300} minHeight={180} />
      <VStack gap={0} width="100%" height="100%">
        <HStack
          gap={2}
          paddingInline={3}
          paddingBlock={1.5}
          hAlign="between"
          vAlign="center"
          className="node-drag-handle cursor-grab active:cursor-grabbing border-b border-border select-none"
        >
          <HStack gap={1.5} vAlign="center">
            <StickyNote className="w-4 h-4 text-secondary" />
            <Text weight="semibold" size="sm" maxLines={1}>
              {nodeData.title || 'Mission Note'}
            </Text>
          </HStack>

          <HStack gap={1} vAlign="center" className="nodrag">
            <DropdownMenu
              hasChevron={false}
              button={{
                label: 'Note color',
                isIconOnly: true,
                variant: 'ghost',
                size: 'sm',
                icon: <Palette className="w-3.5 h-3.5" />,
              }}
            >
              <DropdownMenuItem label="Surface Default" onClick={() => updateNodeData(id, { tone: 'default' })} />
              <DropdownMenuItem label="Blueprint Blue" onClick={() => updateNodeData(id, { tone: 'blue' })} />
              <DropdownMenuItem label="Amber Alert" onClick={() => updateNodeData(id, { tone: 'orange' })} />
              <DropdownMenuItem label="Emerald Green" onClick={() => updateNodeData(id, { tone: 'green' })} />
              <DropdownMenuItem label="Deep Purple" onClick={() => updateNodeData(id, { tone: 'purple' })} />
            </DropdownMenu>

            <IconButton
              size="sm"
              variant="ghost"
              label="Remove note"
              icon={<X className="w-3.5 h-3.5" />}
              onClick={() => removeNode(id)}
            />
          </HStack>
        </HStack>

        <VStack padding={2} width="100%" className="flex-1 min-h-0 overflow-hidden nodrag nowheel">
          <TextArea
            label="Note content"
            isLabelHidden
            rows={4}
            size="sm"
            width="100%"
            value={nodeData.content}
            onChange={(val) => updateNodeData(id, { content: val })}
          />
        </VStack>
      </VStack>
    </Card>
  );
};
