/**
 * The workspace this phone's person belongs to, as the Mentra App last heard it from Core. The Fleet sheets
 * fill it at startup and on foreground; Settings reads it for the Workspace row and refreshes it on focus.
 * Null means "in no workspace", or "not heard yet" (`loaded` tells them apart). While the person is in none,
 * `removedFrom` names the workspace an Owner or Admin removed them from, so Settings can say why.
 */
import {create} from "zustand"

import {getWorkspaceApi, type MyWorkspace, type RemovedFrom} from "./workspaceApi"

interface MyWorkspaceState {
  workspace: MyWorkspace | null
  removedFrom: RemovedFrom | null
  loaded: boolean
  set: (workspace: MyWorkspace | null, removedFrom?: RemovedFrom | null) => void
  reset: () => void
}

export const useMyWorkspaceStore = create<MyWorkspaceState>((set) => ({
  workspace: null,
  removedFrom: null,
  loaded: false,
  set: (workspace, removedFrom = null) => set({workspace, removedFrom: workspace ? null : removedFrom, loaded: true}),
  reset: () => set({workspace: null, removedFrom: null, loaded: false}),
}))

/**
 * Asks Core for the person's workspace and stores the answer. A failed call keeps what was last heard: not
 * hearing from Core is never "no workspace". Resolves to the stored workspace.
 */
export async function refreshMyWorkspace(): Promise<MyWorkspace | null> {
  try {
    const {workspace, removedFrom} = await getWorkspaceApi().mine()
    useMyWorkspaceStore.getState().set(workspace, removedFrom)
    return workspace
  } catch (error) {
    console.warn("Fleet: could not read the workspace", error)
    return useMyWorkspaceStore.getState().workspace
  }
}
