/**
 * verify:ui fixture entry (dispatch 82-B1): mounts the REAL
 * CrossHostOrchestratorSettings inside the faithful 0.22.1 PageLayout shell.
 * Bundled by verify-ui.mjs with react-native / @getpaseo/plugin* aliased to
 * ./browser-host.jsx (imported through the SAME aliased module the plugin uses,
 * so fixture and plugin share one host-double instance).
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { PageLayout, ThemeContext, CompactContext, lightTheme, darkTheme, controls } from 'browser-test-host';
import { CrossHostOrchestratorSettings } from '../../client/settings.tsx';

const host = { id: 'srv_local', label: '本机主控' };
let root = null;
controls.lightTheme = lightTheme;
controls.darkTheme = darkTheme;

controls.mount = ({ compact = false, theme = lightTheme } = {}) => {
  // Unmount the previous root FIRST so its effects never leak into the next
  // scenario.
  controls.unmount();
  // A FRESH container per mount: React 19 warns when createRoot() sees a node
  // that was already passed to createRoot() before, even after unmount().
  const container = document.createElement('div');
  container.style.height = '100%';
  document.getElementById('root').replaceChildren(container);
  root = createRoot(container);
  root.render(
    <ThemeContext.Provider value={theme}>
      <CompactContext.Provider value={compact}>
        <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
          <PageLayout title="跨主机主控" testID="settings-detail-scroll-body">
            <CrossHostOrchestratorSettings theme={theme} host={host} layout={{ compact, platform: 'web' }} />
          </PageLayout>
        </div>
      </CompactContext.Provider>
    </ThemeContext.Provider>,
  );
};
controls.unmount = () => {
  if (root) { root.unmount(); root = null; }
};
controls.remount = (options) => { controls.unmount(); controls.mount(options); };
