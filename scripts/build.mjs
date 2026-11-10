import { build } from "esbuild";
import {
  browserOptions,
  cleanOutputs,
  serverOptions,
  writeHtml,
} from "./build-config.mjs";

await cleanOutputs();
await Promise.all([build(browserOptions(true)), build(serverOptions)]);
await writeHtml();
