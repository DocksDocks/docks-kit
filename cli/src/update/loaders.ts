let execModulePromise: Promise<typeof import("../engine-native/exec")> | undefined;
export const loadExecModule = () => {
  execModulePromise ??= import("../engine-native/exec");
  return execModulePromise;
};

let whichModulePromise: Promise<typeof import("../engine-native/which")> | undefined;
export const loadWhichModule = () => {
  whichModulePromise ??= import("../engine-native/which");
  return whichModulePromise;
};

let osModulePromise: Promise<typeof import("../engine-native/os")> | undefined;
export const loadOsModule = () => {
  osModulePromise ??= import("../engine-native/os");
  return osModulePromise;
};

let depsModulePromise: Promise<typeof import("../engine-native/deps")> | undefined;
export const loadDepsModule = () => {
  depsModulePromise ??= import("../engine-native/deps");
  return depsModulePromise;
};

type PostUpdateModules = readonly [
  typeof import("../engine-native/home"),
  typeof import("../engine-native/ompFullSync"),
  typeof import("../engine-native/ompPaths"),
  typeof import("../engine-native/ompKitPlugin"),
];

let postUpdateModulesPromise: Promise<PostUpdateModules> | undefined;
export const loadPostUpdateModules = (): Promise<PostUpdateModules> => {
  postUpdateModulesPromise ??= Promise.all([
    import("../engine-native/home"),
    import("../engine-native/ompFullSync"),
    import("../engine-native/ompPaths"),
    import("../engine-native/ompKitPlugin"),
  ]);
  return postUpdateModulesPromise;
};
