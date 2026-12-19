<script setup lang="ts">
import { ref, onMounted, onUnmounted, watch } from "vue";
import {
  Activity,
  HardDrive,
  History,
  FolderOpen,
  Search,
  ShieldCheck,
  Files,
  ChevronLeft,
  ChevronRight,
  Square,
  FolderSearch,
  Clock3,
  TriangleAlert,
} from "@lucide/vue";
import { useInventory } from "./inventory";
import LocalMonitor from "./LocalMonitor.vue";
const monitoring = ref(false);
const store = useInventory();
const historyView = ref(false);
const hash = ref(false);
const search = ref<HTMLInputElement>();
const size = (n: number | null) => {
  if (n === null) return "未知";
  const index =
    n > 0 ? Math.min(4, Math.floor(Math.log(n) / Math.log(1024))) : 0;
  return (
    (n / 1024 ** index).toLocaleString("zh-CN", { maximumFractionDigits: 1 }) +
    " " +
    ["B", "KiB", "MiB", "GiB", "TiB"][index]
  );
};
const date = (n: number) =>
  new Date(n * 1000).toLocaleString("zh-CN", { hour12: false });
const labels: Record<string, string> = {
  complete: "已完成",
  pending: "准备中",
  running: "扫描中",
  interrupted: "已中断",
  cancelled: "已取消",
  other: "普通文件",
  model: "模型",
  temporary: "临时文件",
  protected: "受保护",
};
let timer = 0,
  debounce = 0,
  active = true;
async function tick() {
  await store.refresh();
  if (active)
    timer = window.setTimeout(
      tick,
      document.hidden ? 4000 : store.busy ? 300 : 1500,
    );
}
watch(
  () => store.filter,
  () => {
    clearTimeout(debounce);
    debounce = window.setTimeout(() => store.load(), 180);
  },
);
function keys(e: KeyboardEvent) {
  if (e.ctrlKey && e.key === "f" && !historyView.value && !monitoring.value) {
    e.preventDefault();
    search.value?.focus();
  }
  if (e.altKey && e.key === "Home") {
    historyView.value = false;
    monitoring.value = false;
  }
  if (e.key === "Escape" && !monitoring.value) {
    store.filter = "";
    search.value?.blur();
  }
}
onMounted(() => {
  void tick();
  window.addEventListener("keydown", keys);
});
onUnmounted(() => {
  active = false;
  clearTimeout(timer);
  clearTimeout(debounce);
  window.removeEventListener("keydown", keys);
});
</script>
<template>
  <aside>
    <div class="brand">
      <svg
        width="32"
        height="32"
        viewBox="0 0 64 64"
        fill="none"
        stroke="currentColor"
        stroke-width="6"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M10 17 21 47 32 26 43 47 54 17" />
        <circle cx="32" cy="12" r="1" /></svg
      >Witchup
    </div>
    <p>本机存储</p>
    <button
      :class="{ selected: !historyView && !monitoring }"
      @click="
        historyView = false;
        monitoring = false;
      "
    >
      <HardDrive />文件盘点
    </button>
    <button
      :class="{ selected: historyView && !monitoring }"
      @click="
        historyView = true;
        monitoring = false;
      "
    >
      <History />扫描历史
    </button>
    <button :class="{ selected: monitoring }" @click="monitoring = true">
      <Activity />本机监控
    </button>
    <small><ShieldCheck />本机只读模式</small>
  </aside>
  <LocalMonitor v-if="monitoring" />
  <main v-else>
    <header>
      <div>
        <h1>{{ historyView ? "扫描历史" : "文件盘点" }}</h1>
        <span>{{
          historyView
            ? "最近 50 次扫描记录"
            : store.last
              ? "上次完成于 " + date(store.last.started)
              : "选择一个本地文件夹，查看空间占用。"
        }}</span>
      </div>
      <button v-if="store.state.busy" class="outline" @click="store.cancel">
        <Square />取消扫描
      </button>
      <button
        v-else
        class="primary"
        :disabled="store.busy || store.state.paused || !store.state.ready"
        @click="store.start(hash)"
      >
        <FolderOpen />{{ store.pending ? "等待选择…" : "选择文件夹" }}
      </button>
    </header>
    <div
      class="alert"
      v-if="
        store.error ||
        store.state.failure ||
        store.state.paused ||
        (!store.state.ready && store.state.sequence >= 0)
      "
      role="alert"
    >
      <TriangleAlert />{{
        store.error ||
        (store.state.paused
          ? "已暂停新扫描，可从托盘恢复。"
          : store.state.failure
            ? "扫描中断，请检查目录权限和文件组件。上次完成的结果已保留。"
            : "文件组件未验证，扫描暂不可用。")
      }}
    </div>
    <div class="notice" v-if="store.state.busy" role="status">
      <progress />正在扫描 · {{ store.state.progress?.files || 0 }} 个文件 ·
      {{ size(store.state.progress?.bytes || 0) }}
    </div>
    <label v-if="!historyView"
      ><input
        type="checkbox"
        v-model="hash"
        :disabled="store.busy"
      />读取文件内容以识别重复项<span
        >仅限本次所选目录，跳过受保护文件和硬链接</span
      ></label
    >
    <template v-if="historyView">
      <section v-if="store.history.length">
        <table>
          <thead>
            <tr>
              <th>开始时间</th>
              <th>状态</th>
              <th>文件数</th>
              <th>逻辑大小</th>
              <th>跳过 / 错误</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in store.history" :key="row.id">
              <td>{{ date(row.started) }}</td>
              <td>{{ labels[row.status] }}</td>
              <template v-if="row.status === 'complete'"
                ><td>{{ row.files }}</td>
                <td>{{ size(row.bytes) }}</td>
                <td>
                  {{ row.excluded + row.offline + row.links }} /
                  {{ row.errors }}
                </td></template
              >
              <td v-else colspan="3">—</td>
            </tr>
          </tbody>
        </table>
      </section>
      <section v-else class="empty">
        <Clock3 />
        <h2>暂无扫描记录</h2>
        <span>完成或取消一次扫描后，记录会显示在这里。</span>
      </section>
    </template>
    <template v-else-if="store.last">
      <div class="stats">
        <div>
          <span>文件数</span
          ><strong>{{ store.last.files.toLocaleString() }}</strong>
        </div>
        <div>
          <span>逻辑大小</span><strong>{{ size(store.last.bytes) }}</strong>
        </div>
        <div title="按路径统计，硬链接可能重复计入">
          <span>分配空间</span><strong>{{ size(store.last.allocated) }}</strong>
        </div>
      </div>
      <p class="meta" v-if="store.last.change">
        相比同一目录上次扫描，新增 {{ store.last.change.added }} 项，减少
        {{ store.last.change.removed }} 项，大小变化
        {{ store.last.change.resized }} 项，净变化
        {{ store.last.change.delta >= 0 ? "+" : "−"
        }}{{ size(Math.abs(store.last.change.delta)) }}。
      </p>
      <p class="meta">
        排除 {{ store.last.excluded }} · 链接 {{ store.last.links }} · 离线
        {{ store.last.offline }} · 无法读取
        {{ store.last.errors }}。分配空间按路径累计，硬链接可能重复计入。
      </p>
      <section>
        <div class="tools">
          <h2>文件明细</h2>
          <div class="search">
            <Search /><input
              ref="search"
              v-model="store.filter"
              type="search"
              placeholder="搜索相对路径"
              aria-label="搜索文件"
            />
          </div>
        </div>
        <table>
          <thead>
            <tr>
              <th>相对路径</th>
              <th>分类</th>
              <th>逻辑大小</th>
              <th>分配空间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="file in store.files" :key="file.path">
              <td :title="file.path">
                <div class="name">
                  <Files /><span>{{ file.path }}</span>
                </div>
              </td>
              <td>{{ file.duplicate ? "内容重复" : labels[file.category] }}</td>
              <td>{{ size(file.bytes) }}</td>
              <td>{{ size(file.allocated) }}</td>
            </tr>
          </tbody>
        </table>
        <p class="meta" v-if="!store.files.length">当前页没有匹配文件。</p>
        <footer>
          <button
            aria-label="上一页"
            :disabled="!store.offset"
            @click="store.load(store.offset - 50)"
          >
            <ChevronLeft /></button
          >第 {{ 1 + store.offset / 50 }} 页<button
            aria-label="下一页"
            :disabled="!store.more"
            @click="store.load(store.offset + 50)"
          >
            <ChevronRight />
          </button>
        </footer>
      </section>
    </template>
    <section class="empty" v-else>
      <FolderSearch />
      <h2>{{ store.state.busy ? "等待扫描完成" : "还没有盘点结果" }}</h2>
      <span>文件保留在原位置。关闭窗口后，扫描会在托盘中继续。</span>
    </section>
  </main>
</template>
