import React, { useEffect, useState } from 'react';
import { VStack } from '@astryxdesign/core/VStack';
import { HStack } from '@astryxdesign/core/HStack';
import { Button } from '@astryxdesign/core/Button';
import { IconButton } from '@astryxdesign/core/IconButton';
import { TextInput } from '@astryxdesign/core/TextInput';
import { TextArea } from '@astryxdesign/core/TextArea';
import { Selector } from '@astryxdesign/core/Selector';
import { Token } from '@astryxdesign/core/Token';
import { Banner } from '@astryxdesign/core/Banner';
import { Divider } from '@astryxdesign/core/Divider';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { List, ListItem } from '@astryxdesign/core/List';
import { useToast } from '@astryxdesign/core/Toast';
import {
  CheckCircle2,
  FileText,
  MessageSquarePlus,
  Plus,
  StickyNote,
  Trash2,
} from 'lucide-react';
import { useCanvasStore } from '../../store/canvasStore';
import type { PlanSection } from '../../types';

interface SectionDraftMap {
  [sectionId: string]: { title: string; content: string };
}

export const PlanReviewPanel: React.FC = () => {
  const plans = useCanvasStore((s) => s.plans);
  const createPlan = useCanvasStore((s) => s.createPlan);
  const updatePlanSection = useCanvasStore((s) => s.updatePlanSection);
  const addPlanSection = useCanvasStore((s) => s.addPlanSection);
  const addPlanComment = useCanvasStore((s) => s.addPlanComment);
  const approvePlanRevision = useCanvasStore((s) => s.approvePlanRevision);
  const deletePlan = useCanvasStore((s) => s.deletePlan);
  const createHandoffNoteFromPlan = useCanvasStore((s) => s.createHandoffNoteFromPlan);
  const showToast = useToast();

  const [selectedPlanId, setSelectedPlanId] = useState<string>('');
  const [newPlanTitle, setNewPlanTitle] = useState('');
  const [newSectionTitle, setNewSectionTitle] = useState('');
  const [drafts, setDrafts] = useState<SectionDraftMap>({});
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (plans.length > 0 && !plans.some((p) => p.id === selectedPlanId)) {
      setSelectedPlanId(plans[0].id);
    } else if (plans.length === 0) {
      setSelectedPlanId('');
    }
  }, [plans, selectedPlanId]);

  const activePlan = plans.find((p) => p.id === selectedPlanId) || null;

  useEffect(() => {
    if (!activePlan) {
      setDrafts({});
      return;
    }
    const initial: SectionDraftMap = {};
    for (const sec of activePlan.sections) {
      initial[sec.id] = { title: sec.title, content: sec.content };
    }
    setDrafts(initial);
  }, [activePlan?.id, activePlan?.revision]);

  const handleCreatePlan = () => {
    const id = createPlan(newPlanTitle.trim() || `Plano ${plans.length + 1}`);
    setSelectedPlanId(id);
    setNewPlanTitle('');
    showToast({ body: 'Plano criado na revisão v1', uniqueID: 'plan-created' });
  };

  const handleSaveSection = (sec: PlanSection) => {
    if (!activePlan) return;
    const d = drafts[sec.id] || { title: sec.title, content: sec.content };
    if (d.title === sec.title && d.content === sec.content) return;
    updatePlanSection(activePlan.id, sec.id, d.title, d.content);
    showToast({
      body: `Revisão v${activePlan.revision + 1} salva (aprovações anteriores invalidadas)`,
      uniqueID: 'plan-rev-bumped',
    });
  };

  return (
    <VStack gap={3}>
      <HStack gap={2} vAlign="end">
        <VStack gap={0} className="flex-1 min-w-0">
          <TextInput
            label="Novo Plano de Revisão (ECC Plan Canvas)"
            size="sm"
            placeholder="ex: Refatoração Auth + Sessão Idempotente"
            value={newPlanTitle}
            onChange={setNewPlanTitle}
            onEnter={handleCreatePlan}
          />
        </VStack>
        <Button
          size="sm"
          variant="primary"
          label="Novo Plano"
          icon={<Plus className="w-3.5 h-3.5" />}
          onClick={handleCreatePlan}
        />
      </HStack>

      {plans.length > 0 && activePlan ? (
        <VStack gap={3}>
          <HStack gap={2} vAlign="end">
            <VStack gap={0} className="flex-1 min-w-0">
              <Selector
                label="Plano ativo"
                size="sm"
                value={activePlan.id}
                onChange={(v) => v && setSelectedPlanId(v)}
                options={plans.map((p) => ({
                  value: p.id,
                  label: `${p.title} (v${p.revision})`,
                  description: p.approval
                    ? `Aprovado em v${p.approval.revision}`
                    : 'Pendente de aprovação',
                }))}
              />
            </VStack>
            <IconButton
              size="sm"
              variant="ghost"
              label="Excluir plano"
              icon={<Trash2 className="w-4 h-4" />}
              onClick={() => deletePlan(activePlan.id)}
            />
          </HStack>

          <Banner
            status={
              activePlan.approval?.revision === activePlan.revision
                ? 'success'
                : activePlan.supersededApproval
                  ? 'warning'
                  : 'info'
            }
            title={
              activePlan.approval?.revision === activePlan.revision
                ? `Revisão v${activePlan.revision} aprovada`
                : activePlan.supersededApproval
                  ? `Aprovação anterior (v${activePlan.supersededApproval.revision}) invalidada`
                  : `Revisão v${activePlan.revision} aguardando revisão`
            }
            description="Aprovar uma revisão registra consentimento do plano exato e nunca executa comandos no terminal automaticamente."
          />

          <VStack gap={2}>
            {activePlan.sections.map((sec) => {
              const draft = drafts[sec.id] || { title: sec.title, content: sec.content };
              const isDirty = draft.title !== sec.title || draft.content !== sec.content;
              const secComments = activePlan.comments.filter((c) => c.sectionId === sec.id);

              return (
                <VStack
                  key={sec.id}
                  gap={2}
                  padding={3}
                  className="rounded-xl border border-border bg-surface"
                >
                  <HStack hAlign="between" vAlign="center" gap={2}>
                    <VStack gap={0} className="flex-1 min-w-0">
                      <TextInput
                        label="Título da seção"
                        isLabelHidden
                        size="sm"
                        value={draft.title}
                        onChange={(val) =>
                          setDrafts((prev) => ({
                            ...prev,
                            [sec.id]: { ...draft, title: val },
                          }))
                        }
                      />
                    </VStack>
                    {isDirty && (
                      <Button
                        size="sm"
                        variant="primary"
                        label="Salvar edição (+v)"
                        onClick={() => handleSaveSection(sec)}
                      />
                    )}
                  </HStack>

                  <TextArea
                    label={`Conteúdo · ${sec.title}`}
                    isLabelHidden
                    rows={3}
                    placeholder="Descreva passos, escopo ou critérios de aceite desta seção..."
                    value={draft.content}
                    onChange={(val) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [sec.id]: { ...draft, content: val },
                      }))
                    }
                  />

                  {secComments.length > 0 && (
                    <List density="compact" hasDividers>
                      {secComments.map((c) => (
                        <ListItem
                          key={c.id}
                          label={c.body}
                          startContent={<Token size="sm" color="blue" label={c.author} />}
                          description={new Date(c.createdAt).toLocaleTimeString()}
                        />
                      ))}
                    </List>
                  )}

                  <HStack gap={1.5} vAlign="center">
                    <VStack gap={0} className="flex-1 min-w-0">
                      <TextInput
                        label="Comentário na seção"
                        isLabelHidden
                        size="sm"
                        placeholder="Comentar trecho para revisão..."
                        value={commentDrafts[sec.id] || ''}
                        onChange={(val) =>
                          setCommentDrafts((prev) => ({ ...prev, [sec.id]: val }))
                        }
                        onEnter={() => {
                          addPlanComment(activePlan.id, sec.id, commentDrafts[sec.id] || '');
                          setCommentDrafts((prev) => ({ ...prev, [sec.id]: '' }));
                        }}
                      />
                    </VStack>
                    <IconButton
                      size="sm"
                      variant="secondary"
                      label="Adicionar comentário"
                      icon={<MessageSquarePlus className="w-3.5 h-3.5" />}
                      onClick={() => {
                        addPlanComment(activePlan.id, sec.id, commentDrafts[sec.id] || '');
                        setCommentDrafts((prev) => ({ ...prev, [sec.id]: '' }));
                      }}
                    />
                  </HStack>
                </VStack>
              );
            })}
          </VStack>

          <HStack gap={2} vAlign="center">
            <VStack gap={0} className="flex-1 min-w-0">
              <TextInput
                label="Nova seção"
                isLabelHidden
                size="sm"
                placeholder="Título de nova seção opcional..."
                value={newSectionTitle}
                onChange={setNewSectionTitle}
              />
            </VStack>
            <Button
              size="sm"
              variant="secondary"
              label="Adicionar Seção"
              onClick={() => {
                if (!newSectionTitle.trim()) return;
                addPlanSection(activePlan.id, newSectionTitle.trim());
                setNewSectionTitle('');
              }}
            />
          </HStack>

          <Divider />

          <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
            <Button
              size="sm"
              variant="secondary"
              label="Gerar Handoff Curto (Nota)"
              icon={<StickyNote className="w-3.5 h-3.5" />}
              onClick={() => {
                const nid = createHandoffNoteFromPlan(activePlan.id);
                if (nid) {
                  showToast({
                    body: 'Card de Handoff curto criado no board ativo',
                    uniqueID: 'handoff-created',
                  });
                }
              }}
            />
            <Button
              size="sm"
              variant="primary"
              label={
                activePlan.approval?.revision === activePlan.revision
                  ? `Revisão v${activePlan.revision} Aprovada`
                  : `Aprovar Revisão v${activePlan.revision}`
              }
              icon={<CheckCircle2 className="w-3.5 h-3.5" />}
              isDisabled={activePlan.approval?.revision === activePlan.revision}
              onClick={() => {
                approvePlanRevision(activePlan.id);
                showToast({
                  body: `Plano aprovado exatamente na revisão v${activePlan.revision}`,
                  uniqueID: 'plan-approved',
                });
              }}
            />
          </HStack>
        </VStack>
      ) : (
        <EmptyState
          isCompact
          icon={<FileText className="w-5 h-5" />}
          title="Nenhum plano em revisão"
          description="Crie um plano para revisar trechos por versão exata e gerar handoffs curtos sem disparar execução automática."
        />
      )}
    </VStack>
  );
};
