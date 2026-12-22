import type { SourceType } from '../collector.types';
import type { CollectorPlugin } from './plugin';

export type PluginRegistry = ReadonlyMap<SourceType, CollectorPlugin>;

/** One plugin per source type. A new type needs one new plugin passed here. */
export function createPluginRegistry(plugins: CollectorPlugin[]): PluginRegistry {
  const registry = new Map<SourceType, CollectorPlugin>();
  for (const plugin of plugins) {
    if (registry.has(plugin.type)) throw new Error(`two plugins for source type ${plugin.type}`);
    registry.set(plugin.type, plugin);
  }
  return registry;
}
