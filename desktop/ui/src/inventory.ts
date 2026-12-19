import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";

export interface Scan {
  id: number;
  started: number;
  change?: { added: number; removed: number; resized: number; delta: number };
  status: string;
  files: number;
  bytes: number;
  allocated: number | null;
  excluded: number;
  links: number;
  offline: number;
  errors: number;
}
interface FileItem {
  path: string;
  bytes: number;
  allocated: number | null;
  category: string;
  duplicate: boolean;
}
interface Snapshot {
  sequence: number;
  paused: boolean;
  busy: boolean;
  ready: boolean;
  progress: Scan | null;
  failure: boolean;
}
export const useInventory = defineStore("inventory", () => {
  const state = ref<Snapshot>({
    sequence: -1,
    busy: false,
    ready: false,
    paused: false,
    progress: null,
    failure: false,
  });
  const history = ref<Scan[]>([]);
  const last = computed(() =>
    history.value.find((s) => s.status === "complete"),
  );
  const files = ref<FileItem[]>([]);
  const more = ref(false);
  const error = ref("");
  const offset = ref(0);
  const filter = ref("");
  const pending = ref(false);
  const busy = computed(() => pending.value || state.value.busy);
  let generation = 0;
  async function load(start = 0) {
    const current = ++generation,
      query = filter.value;
    const id = last.value?.id;
    files.value = [];
    more.value = false;
    offset.value = start;
    if (!id) return;
    try {
      const result = await invoke<FileItem[]>("results", {
        id,
        filter: query,
        offset: start,
      });
      if (
        current === generation &&
        filter.value === query &&
        last.value?.id === id
      ) {
        files.value = result.slice(0, 50);
        more.value = result.length > 50;
        error.value = "";
      }
    } catch (e) {
      if (current === generation && filter.value === query)
        error.value = String(e);
    }
  }
  async function refresh() {
    try {
      const next = await invoke<Snapshot>("snapshot");
      const previous = state.value;
      if (next.sequence <= previous.sequence) return;
      state.value = next;
      if (previous.sequence < 0 || !next.busy) {
        const id = last.value?.id;
        const rows = await invoke<Scan[]>("scans");
        if (state.value.sequence !== next.sequence) return;
        history.value = rows;
        if (id !== last.value?.id) await load();
      }
    } catch (e) {
      error.value = String(e);
    }
  }
  async function start(hash: boolean) {
    if (busy.value || state.value.paused || !state.value.ready) return;
    pending.value = true;
    error.value = "";
    try {
      if (await invoke<boolean>("pick_scan", { hash })) await refresh();
    } catch (e) {
      error.value = String(e);
    } finally {
      pending.value = false;
    }
  }
  async function cancel() {
    try {
      await invoke("cancel");
      await refresh();
    } catch (e) {
      error.value = String(e);
    }
  }
  return {
    state,
    history,
    last,
    files,
    more,
    error,
    offset,
    filter,
    busy,
    pending,
    load,
    start,
    cancel,
    refresh,
  };
});
