<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { Activity, Square } from "@lucide/vue";
type Reading = {
  device: string;
  source: string;
  at_ms: number;
  ttl_ms: number;
  cpu_percent: number | null;
  total_bytes: number | null;
  available_bytes: number | null;
  process_count: number | null;
};
const rows = ref<Reading[]>([]);
const latest = computed(() => rows.value[0]);
const enabled = ref(false),
  message = ref(""),
  stale = ref(false);
let version = 0,
  generation: number | undefined,
  timer = 0,
  expiry = 0;
function release(g: number) {
  void invoke("stop_local", { generation: g }).catch(() => {
    message.value = "无法确认停止，请关闭窗口。";
  });
}
function stop() {
  ++version;
  enabled.value = false;
  rows.value = [];
  stale.value = false;
  clearTimeout(timer);
  clearTimeout(expiry);
  if (generation !== undefined) release(generation);
  generation = undefined;
}
async function read(token: number, g: number) {
  try {
    const sample = await invoke<Reading | null>("read_local", {
      generation: g,
    });
    if (token !== version) return;
    if (!sample || sample.device !== "local" || sample.source !== "Win32") {
      stop();
      return;
    }
    const left = sample.at_ms + sample.ttl_ms - Date.now();
    if (
      left > 0 &&
      left <= sample.ttl_ms + 1000 &&
      (!latest.value || sample.at_ms > latest.value.at_ms)
    ) {
      clearTimeout(expiry);
      stale.value = false;
      rows.value = [sample, ...rows.value].slice(0, 30);
      expiry = window.setTimeout(() => {
        if (token === version) stale.value = true;
      }, left);
    }
    timer = window.setTimeout(() => read(token, g), 2000);
  } catch {
    if (token === version) {
      stop();
      message.value = "采样中断，请重新开启。";
    }
  }
}
async function start() {
  if (enabled.value) return;
  message.value = "";
  enabled.value = true;
  const token = ++version;
  try {
    const g = await invoke<number | null>("start_local");
    if (token !== version) {
      if (g != null) release(g);
      return;
    }
    if (g == null) {
      stop();
      message.value = "窗口不可见，未开始采样。";
      return;
    }
    generation = g;
    await read(token, g);
  } catch {
    if (token === version) {
      stop();
      message.value = "本机计数器暂不可用。";
    }
  }
}
function visibility() {
  if (document.hidden) stop();
}
onMounted(() => document.addEventListener("visibilitychange", visibility));
onUnmounted(() => {
  document.removeEventListener("visibilitychange", visibility);
  stop();
});
const percent = (n: number | null) =>
  n === null ? "未知" : n.toFixed(1) + "%";
const memory = (r: Reading) =>
  r.total_bytes === null || r.available_bytes === null
    ? "未知"
    : ((r.total_bytes - r.available_bytes) / 1073741824).toFixed(1) + " GiB";
const time = (n: number) =>
  new Date(n).toLocaleTimeString("zh-CN", { hour12: false });
</script>
<template>
  <main>
    <header>
      <div>
        <h1>本机监控</h1>
        <span>Windows · 只读系统计数 · 每 2 秒更新</span>
      </div>
      <button class="outline" v-if="enabled" @click="stop">
        <Square />停止并清空
      </button>
      <button class="primary" v-else @click="start">
        <Activity />开启本次监控
      </button>
    </header>
    <div role="alert" v-if="message" class="alert">{{ message }}</div>
    <template v-if="latest">
      <div class="stats">
        <div>
          <span>CPU 使用率</span
          ><strong>{{ stale ? "已过期" : percent(latest.cpu_percent) }}</strong>
        </div>
        <div>
          <span>已用物理内存</span
          ><strong>{{ stale ? "已过期" : memory(latest) }}</strong>
        </div>
        <div>
          <span>系统进程数</span
          ><strong>{{
            stale ? "已过期" : (latest.process_count ?? "未知")
          }}</strong>
        </div>
      </div>
      <p class="meta">
        来源 {{ latest.source }} · 最近采样 {{ time(latest.at_ms) }} ·
        任务活动未知
      </p>
      <section>
        <div class="tools">
          <h2>本次采样</h2>
          <span>最多保留 30 条</span>
        </div>
        <table>
          <thead>
            <tr>
              <th>本机时间</th>
              <th>CPU</th>
              <th>已用内存</th>
              <th>进程数</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r of rows" :key="r.at_ms">
              <td>{{ time(r.at_ms) }}</td>
              <td>{{ percent(r.cpu_percent) }}</td>
              <td>{{ memory(r) }}</td>
              <td>{{ r.process_count ?? "未知" }}</td>
            </tr>
          </tbody>
        </table>
      </section>
    </template>
    <section v-else class="empty">
      <Activity />
      <h2>{{ enabled ? "正在读取本机计数" : "尚未开启监控" }}</h2>
      <span>仅采集 CPU、物理内存与进程总数，不读取会话。</span>
      <span>离开此页或隐藏窗口时停止采样并清空记录。</span>
    </section>
  </main>
</template>
