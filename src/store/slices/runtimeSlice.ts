
import type { Slice, RuntimeSlice } from '../types';

export const createRuntimeSlice: Slice<RuntimeSlice> = (set, get) => {
  return {
    isPTYConnected: false,
    connectionState: 'connecting',
    bootstrapped: false,
    systemInfo: null,
    gitStatus: null,
    engineHealth: null,
    isCompactZoom: false,
    zoomPercent: 95,
    setPTYConnected: (isPTYConnected) => set({ isPTYConnected }),
    setConnectionState: (connectionState) =>
      set({ connectionState, isPTYConnected: connectionState === 'connected' }),
    setGitStatus: (gitStatus) => set({ gitStatus }),
    setEngineHealth: (engineHealth) => set({ engineHealth }),

    updateViewportZoom: (zoom) => {
      const compact = zoom < 0.5;
      const pct = Math.round(zoom * 100);
      const cur = get();
      if (cur.isCompactZoom !== compact || Math.abs(cur.zoomPercent - pct) >= 2) {
        set({ isCompactZoom: compact, zoomPercent: pct });
      }
    },
  };
};
