// Copyright (c) 2023-2024 FlyByWire Simulations
// SPDX-License-Identifier: GPL-3.0

import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import { ChecklistJsonDefinition } from '@flybywiresim/fbw-sdk';
import { RootState, store } from '../store';

interface ChecklistTrackingItem {
  completed: boolean;
  hasCondition: boolean;
}

export interface TrackingChecklist {
  name: string;
  items: ChecklistTrackingItem[];
  markedCompleted: boolean;
}

interface ChecklistState {
  aircraftChecklists: ChecklistJsonDefinition[];
  checklists: TrackingChecklist[];
  selectedChecklistIndex: number;
}

const initialState: ChecklistState = {
  aircraftChecklists: [],
  selectedChecklistIndex: 0,
  checklists: [],
};

export const checklistsSlice = createSlice({
  name: 'checklists',
  initialState,
  reducers: {
    setAircraftChecklists: (state, action: PayloadAction<ChecklistJsonDefinition[]>) => {
      state.aircraftChecklists = action.payload;
      if (state.selectedChecklistIndex >= action.payload.length) {
        state.selectedChecklistIndex = 0;
      }
    },
    resetTrackingChecklists: (state) => {
      state.checklists = [];
      state.selectedChecklistIndex = 0;
    },
    addTrackingChecklists: (
      state,
      action: PayloadAction<{ checklistName: string; checklistIndex: number; itemArr: ChecklistTrackingItem[] }>,
    ) => {
      state.checklists.push({
        name: action.payload.checklistName,
        items: action.payload.itemArr,
        markedCompleted: false,
      });
    },
    setChecklistItemCompletion: (
      state,
      action: PayloadAction<{ checklistIndex: number; itemIndex: number; completionValue: boolean }>,
    ) => {
      const checklist = state.checklists[action.payload.checklistIndex];
      const checklistItem = checklist?.items[action.payload.itemIndex];

      if (checklistItem) {
        checklistItem.completed = action.payload.completionValue;
      }
    },
    setSelectedChecklistIndex: (state, action: PayloadAction<number>) => {
      state.selectedChecklistIndex = Math.max(action.payload, 0);
    },
    setChecklistCompletion: (state, action: PayloadAction<{ checklistIndex: number; completion: boolean }>) => {
      const checklist = state.checklists[action.payload.checklistIndex];

      if (checklist) {
        checklist.markedCompleted = action.payload.completion;
      }
    },
  },
});

/**
 * @returns The percentage of the checklist that is complete (0-1)
 */
export const getChecklistCompletion = (checklistIndex: number): number => {
  const checklist = (store.getState() as RootState).trackingChecklists.checklists[checklistIndex];

  if (!checklist || checklist.items.length === 0) {
    return 0;
  }

  const numCompletedItems = checklist.items.filter((item) => item.completed).length;
  return numCompletedItems / checklist.items.length;
};

/**
 * @returns If the specified checklist has all of its items completed
 */
export const areAllChecklistItemsCompleted = (checklistIndex: number): boolean =>
  getChecklistCompletion(checklistIndex) === 1;

export const {
  setAircraftChecklists,
  resetTrackingChecklists,
  addTrackingChecklists,
  setChecklistItemCompletion,
  setSelectedChecklistIndex,
  setChecklistCompletion,
} = checklistsSlice.actions;
export default checklistsSlice.reducer;
