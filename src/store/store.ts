import { create } from 'zustand';
import type { CanvasState } from './types';
import { createBoardsSlice } from './slices/boardsSlice';
import { createPreferencesSlice } from './slices/preferencesSlice';
import { createRuntimeSlice } from './slices/runtimeSlice';
import { createPlansSlice } from './slices/plansSlice';
import { createNodesSlice } from './slices/nodesSlice';
import { createSessionsSlice } from './slices/sessionsSlice';
import { createPersistenceSlice } from './slices/persistenceSlice';

export const useCanvasStore = create<CanvasState>()((...a) => ({
  ...createBoardsSlice(...a),
  ...createPreferencesSlice(...a),
  ...createRuntimeSlice(...a),
  ...createPlansSlice(...a),
  ...createNodesSlice(...a),
  ...createSessionsSlice(...a),
  ...createPersistenceSlice(...a),
}));
