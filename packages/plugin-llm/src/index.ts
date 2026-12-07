// @obzerver/plugin-llm: LLM calls for @obzerver/node. Installed next to it, it loads on its own; pass it options with
// `init({ plugins: [llm({ captureContent: false })] })`.
import { llm } from './plugin';

export { llm, PLUGIN_VERSION, type LlmPluginOptions } from './plugin';
export { obzerverExporter } from './integrations';
export default llm;
