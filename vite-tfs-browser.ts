import type { Plugin } from 'vite';

// @terbiumos/tfs 1.2.0-dev.2 maps its `./browser` export to a Node-flavoured
// build that calls `createRequire(import.meta.url)` from `node:module` when it
// loads. Browsers have no `node:module`, so bundling fails. Redirect that one
// import to a shim that serves the only module TFS requires at runtime: `buffer`.
const SHIM_ID = '\0dusk-tfs-node-module';

const SHIM_CODE = `
import { Buffer } from 'buffer';
export const createRequire = () => (id) => {
  if (id === 'buffer') return { Buffer };
  throw new Error('require(' + JSON.stringify(id) + ') is not available in the browser build of TFS');
};
`;

export const isTfsNodeModuleImport = (source: string, importer?: string): boolean =>
  source === 'node:module' && !!importer && importer.replace(/\\/g, '/').includes('/node_modules/@terbiumos/tfs/');

export const tfsBrowserShim = (): Plugin => ({
  name: 'dusk-tfs-browser-node-module-shim',
  enforce: 'pre',
  resolveId(source, importer) {
    return isTfsNodeModuleImport(source, importer) ? SHIM_ID : null;
  },
  load(id) {
    return id === SHIM_ID ? SHIM_CODE : null;
  },
});
