// 让 Node.js 能直接运行插件：补上 .ts 扩展名，并用替身代替平台提供的 SDK。
import { registerHooks } from 'node:module';

const SDK = `data:text/javascript,${encodeURIComponent(
  'export const defineClawPlugin = (p) => p; export const toolFailureDetails = (r) => ({ failure: r });',
)}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@claw-company/plugin-sdk') return { url: SDK, shortCircuit: true };
    if (/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context);
    return next(specifier, context);
  },
});
// 轮询和重试的等待缩短 200 倍，测试不用真的等。
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms / 200, ...rest);
