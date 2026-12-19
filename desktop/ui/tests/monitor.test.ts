// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import LocalMonitor from "../src/LocalMonitor.vue";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const call = vi.mocked(invoke);
const sample = {
  device: "local",
  source: "Win32",
  at_ms: Date.now(),
  ttl_ms: 6000,
  cpu_percent: null,
  available_bytes: 1024 ** 3,
  total_bytes: 3 * 1024 ** 3,
  process_count: 123,
};
beforeEach(() => {
  call.mockReset();
  call.mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());
it("collects only after opt-in and clears the local view", async () => {
  const v = mount(LocalMonitor);
  expect(call).not.toHaveBeenCalled();
  call
    .mockResolvedValueOnce(1)
    .mockResolvedValueOnce({ ...sample, at_ms: Date.now() });
  await v.get("button").trigger("click");
  await flushPromises();
  expect(v.text()).toContain("未知");
  expect(v.text()).toContain("2.0 GiB");
  expect(v.text()).toContain("123");
  expect(v.text()).toContain("任务活动未知");
  await v.get("button").trigger("click");
  expect(v.find("table").exists()).toBe(false);
  expect(call).toHaveBeenLastCalledWith("stop_local", { generation: 1 });
  v.unmount();
});
it("discards a late reply after revocation", async () => {
  const v = mount(LocalMonitor);
  let done!: (data: unknown) => void;
  call
    .mockResolvedValueOnce(2)
    .mockImplementationOnce(() => new Promise((r) => (done = r)));
  await v.get("button").trigger("click");
  await flushPromises();
  await v.get("button").trigger("click");
  done(sample);
  await flushPromises();
  expect(v.find("table").exists()).toBe(false);
  v.unmount();
});
it("rejects other devices and retains no rows", async () => {
  const v = mount(LocalMonitor);
  call
    .mockResolvedValueOnce(3)
    .mockResolvedValueOnce({ ...sample, device: "pi" });
  await v.get("button").trigger("click");
  await flushPromises();
  expect(v.find("table").exists()).toBe(false);
  expect(call).toHaveBeenLastCalledWith("stop_local", { generation: 3 });
  v.unmount();
});
it("expires a sample when its successor is stalled", async () => {
  vi.useFakeTimers();
  const v = mount(LocalMonitor);
  call
    .mockResolvedValueOnce(4)
    .mockResolvedValueOnce({ ...sample, at_ms: Date.now() })
    .mockImplementationOnce(() => new Promise(() => {}));
  await v.get("button").trigger("click");
  await vi.advanceTimersByTimeAsync(6100);
  expect(v.text()).toContain("已过期");
  v.unmount();
  expect(call).toHaveBeenLastCalledWith("stop_local", { generation: 4 });
});
