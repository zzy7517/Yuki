// Full argv contract shared by the fake-executable launch tests.
export const pluginWorkerArgs = [
  "--plugin-cmd",
  process.execPath,
  "--plugin-arg",
  "--experimental-strip-types",
  "--plugin-arg",
  new URL("../../src/plugins/blood-plugin-host.ts", import.meta.url).pathname,
  "--plugin-arg",
  "--worker",
];
