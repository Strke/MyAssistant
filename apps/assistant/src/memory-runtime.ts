import type { AppConfig } from "@myassistant/config";
import { MemoryStore } from "@myassistant/memory";

export async function openMemoryStore(config: AppConfig): Promise<MemoryStore> {
  const store = new MemoryStore({ root: config.memory.path });
  await store.init();
  return store;
}
