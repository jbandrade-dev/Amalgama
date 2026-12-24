import type { PlanArtifact } from '../../types';
import { persistSoon } from '../persistence';
import type { Slice, PlansSlice } from '../types';

export const createPlansSlice: Slice<PlansSlice> = (set, get) => {
  const schedulePersist = () => persistSoon(get);

  return {
    plans: [],
    createPlan: (title, nodeId) => {
      const s = get();
      const id = `plan_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const plan: PlanArtifact = {
        id,
        title: title.trim() || 'Plano de Execução',
        boardId: s.activeBoardId,
        nodeId,
        revision: 1,
        sections: [
          { id: 'sec_goal', title: 'Objetivo & Escopo', content: '' },
          { id: 'sec_steps', title: 'Passos & Verificação', content: '' },
        ],
        comments: [],
        approval: null,
        supersededApproval: null,
        updatedAt: Date.now(),
      };
      set({ plans: [plan, ...s.plans] });
      schedulePersist();
      return id;
    },

    updatePlanSection: (planId, sectionId, title, content) => {
      const s = get();
      const nextPlans = s.plans.map((p) => {
        if (p.id !== planId) return p;
        const nextSections = p.sections.map((sec) =>
          sec.id === sectionId ? { ...sec, title, content } : sec
        );
        return {
          ...p,
          revision: p.revision + 1,
          sections: nextSections,
          supersededApproval: p.approval ?? p.supersededApproval ?? null,
          approval: null,
          updatedAt: Date.now(),
        };
      });
      set({ plans: nextPlans });
      schedulePersist();
    },

    addPlanSection: (planId, title, content = '') => {
      const s = get();
      const nextPlans = s.plans.map((p) => {
        if (p.id !== planId) return p;
        return {
          ...p,
          revision: p.revision + 1,
          sections: [
            ...p.sections,
            {
              id: `sec_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
              title: title.trim() || 'Nova Seção',
              content,
            },
          ],
          supersededApproval: p.approval ?? p.supersededApproval ?? null,
          approval: null,
          updatedAt: Date.now(),
        };
      });
      set({ plans: nextPlans });
      schedulePersist();
    },

    addPlanComment: (planId, sectionId, body) => {
      const clean = body.trim();
      if (!clean) return;
      const s = get();
      const nextPlans = s.plans.map((p) => {
        if (p.id !== planId) return p;
        return {
          ...p,
          comments: [
            ...p.comments,
            {
              id: `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
              sectionId,
              author: 'operator' as const,
              body: clean,
              createdAt: Date.now(),
            },
          ],
          updatedAt: Date.now(),
        };
      });
      set({ plans: nextPlans });
      schedulePersist();
    },

    approvePlanRevision: (planId) => {
      const s = get();
      const nextPlans = s.plans.map((p) => {
        if (p.id !== planId) return p;
        return {
          ...p,
          approval: { revision: p.revision, approvedAt: Date.now() },
          supersededApproval: null,
          updatedAt: Date.now(),
        };
      });
      set({ plans: nextPlans });
      schedulePersist();
    },

    deletePlan: (planId) => {
      const s = get();
      set({ plans: s.plans.filter((p) => p.id !== planId) });
      schedulePersist();
    },

    createHandoffNoteFromPlan: (planId) => {
      const s = get();
      const plan = s.plans.find((p) => p.id === planId);
      if (!plan) return null;
      const statusText = plan.approval
        ? `Aprovado na revisão v${plan.approval.revision}`
        : `Pendente de revisão (v${plan.revision})`;
      const summaryLines = plan.sections
        .map((sec) => `• ${sec.title}: ${sec.content.trim() || '(sem conteúdo)'}`)
        .join('\n');
      const commentsText =
        plan.comments.length > 0
          ? `\nComentários:\n${plan.comments.map((c) => `- ${c.body}`).join('\n')}`
          : '';
      return get().addNoteNode({
        title: `Handoff · ${plan.title} (v${plan.revision})`,
        content: `Decisão: ${statusText}\n${summaryLines}${commentsText}`,
        tone: plan.approval ? 'green' : 'orange',
      });
    },
  };
};
