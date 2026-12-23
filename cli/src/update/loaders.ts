let execModulePromise: Promise<typeof import("../runtime/exec")> | undefined;
export const loadExecModule = () => {
  execModulePromise ??= import("../runtime/exec");
  return execModulePromise;
};

let whichModulePromise: Promise<typeof import("../runtime/which")> | undefined;
export const loadWhichModule = () => {
  whichModulePromise ??= import("../runtime/which");
  return whichModulePromise;
};

let osModulePromise: Promise<typeof import("../runtime/os")> | undefined;
export const loadOsModule = () => {
  osModulePromise ??= import("../runtime/os");
  return osModulePromise;
};

let depsModulePromise: Promise<typeof import("../toolchain/deps")> | undefined;
export const loadDepsModule = () => {
  depsModulePromise ??= import("../toolchain/deps");
  return depsModulePromise;
};

type PostUpdateModules = readonly [
  typeof import("../runtime/home"),
  typeof import("../omp/ompFullSync"),
  typeof import("../omp/ompPaths"),
  typeof import("../omp/ompKitPlugin"),
];

let postUpdateModulesPromise: Promise<PostUpdateModules> | undefined;
export const loadPostUpdateModules = (): Promise<PostUpdateModules> => {
  postUpdateModulesPromise ??= Promise.all([
    import("../runtime/home"),
    import("../omp/ompFullSync"),
    import("../omp/ompPaths"),
    import("../omp/ompKitPlugin"),
  ]);
  return postUpdateModulesPromise;
};
