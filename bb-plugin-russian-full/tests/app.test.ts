import test from 'node:test';
import assert from 'node:assert/strict';
import definition from '../plugin-app';
import { languageStore } from '../language';

test('the app registers the RU/EN footer button, its icon, the content script and settings', () => {
  const seen: Record<string, any[]> = { icons: [], footer: [], scripts: [], overlays: [], sections: [], legacy: [] };
  const app = {
    experimental_icons: { register: (r: unknown) => seen.icons!.push(r) },
    experimental_sidebarFooter: { register: (r: unknown) => seen.footer!.push(r) },
    contentScripts: { register: (r: unknown) => seen.scripts!.push(r) },
    slots: {
      experimental_appOverlay: (r: unknown) => seen.overlays!.push(r),
      settingsSection: (r: unknown) => seen.sections!.push(r),
      sidebarFooterAction: (r: unknown) => seen.legacy!.push(r),
    },
  };
  (definition as unknown as { setup(app: unknown): void }).setup(app);
  assert.equal(seen.footer!.length, 1); assert.equal(seen.legacy!.length, 0);
  const item = seen.footer![0];
  assert.equal(item.kind, 'action'); assert.equal(item.id, 'language');
  assert.equal(item.label, 'Interface language (RU/EN)'); assert.equal(item.icon, 'russian-full-language');
  assert.equal(seen.icons![0].name, 'russian-full-language');
  assert.equal(seen.scripts![0].id, 'russian-full-interface');
  assert.equal(seen.overlays![0].id, 'russian-full-bridge');
  const before = languageStore.get();
  item.onActivate({}); assert.notEqual(languageStore.get(), before);
  item.onActivate({}); assert.equal(languageStore.get(), before);
});

test('hosts without the managed footer get the legacy footer action', () => {
  const legacy: any[] = [];
  const app = {
    contentScripts: { register() {} },
    slots: { experimental_appOverlay() {}, settingsSection() {}, sidebarFooterAction: (r: unknown) => legacy.push(r) },
  };
  (definition as unknown as { setup(app: unknown): void }).setup(app);
  assert.equal(legacy.length, 1); assert.equal(legacy[0].title, 'Interface language (RU/EN)'); assert.equal(legacy[0].icon, 'russian-full-language');
});
